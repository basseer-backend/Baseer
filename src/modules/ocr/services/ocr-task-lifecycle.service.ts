import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { LessThan } from 'typeorm';
import { AppErrorCode } from '../../../common/constants/error-codes';
import { AppException } from '../../../common/exceptions/app.exception';
import { TaskExecutionRepository } from '../../../database/repositories/task-execution.repository';
import { TaskStatus } from '../../tasks/enums/task-status.enum';
import { TasksService } from '../../tasks/tasks.service';
import { OCR_QUEUE_NAME, OcrJobData } from '../ocr.constants';
import {
  DEFAULT_TEMP_FILE_MAX_AGE_MS,
  OcrTempStorageService,
} from './ocr-temp-storage.service';

export const DEFAULT_ORPHAN_PENDING_AGE_MS = 2 * 60 * 1000; // 2 minutes grace period
export const DEFAULT_ORPHAN_PROCESSING_AGE_MS = 15 * 60 * 1000; // 15 minutes grace period
export const DEFAULT_RECONCILIATION_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

const LIVE_JOB_STATES = new Set<string>([
  'waiting',
  'delayed',
  'active',
  'prioritized',
  'waiting-children',
]);

@Injectable()
export class OcrTaskLifecycleService
  implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(OcrTaskLifecycleService.name);
  private reconciliationTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly tasksService: TasksService,
    private readonly ocrTempStorage: OcrTempStorageService,
    @InjectQueue(OCR_QUEUE_NAME)
    private readonly ocrQueue: Queue<OcrJobData>,
    @Optional()
    private readonly taskExecutionRepo?: TaskExecutionRepository,
    @Optional()
    private readonly configService?: ConfigService,
  ) {}

  onModuleInit(): void {
    this.tasksService.registerCancelHook('OCR_DOCUMENT', (taskId: string) =>
      this.handleTaskCancellation(taskId),
    );
  }

  onApplicationBootstrap(): void {
    const enabledRaw =
      this.configService?.get<string>('OCR_RECONCILIATION_ENABLED') ??
      process.env.OCR_RECONCILIATION_ENABLED;
    if (enabledRaw === 'false') {
      return;
    }

    this.runMaintenanceCycle().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Initial OCR maintenance cycle skipped/failed: ${msg}`);
    });

    this.reconciliationTimer = setInterval(() => {
      this.runMaintenanceCycle().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Periodic OCR maintenance cycle failed: ${msg}`);
      });
    }, DEFAULT_RECONCILIATION_INTERVAL_MS);

    if (this.reconciliationTimer.unref) {
      this.reconciliationTimer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.reconciliationTimer) {
      clearInterval(this.reconciliationTimer);
      this.reconciliationTimer = null;
    }
  }

  async runMaintenanceCycle(): Promise<void> {
    await this.reconcileOrphanedPendingTasks();
    await this.reconcileOrphanedProcessingTasks();
    await this.cleanupAbandonedTempFiles();
  }

  /**
   * Integrates Redis task cancellation with BullMQ and ephemeral file cleanup:
   * - If a job is waiting/delayed/prioritized, removes it from BullMQ and cleans up its temp file.
   * - If a job is currently active, leaves file cleanup to the active worker (which checks CANCELLED cooperatively).
   * - If no job exists in BullMQ, cleans up any leftover temp files for the task.
   */
  async handleTaskCancellation(taskId: string): Promise<void> {
    let job: Awaited<ReturnType<Queue<OcrJobData>['getJob']>>;
    try {
      job = await this.ocrQueue.getJob(taskId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Could not inspect BullMQ job for cancelled task "${taskId}": ${msg}`,
      );
      return;
    }

    if (!job) {
      await this.ocrTempStorage.deleteTempFilesForTask(taskId);
      return;
    }

    const tempFilePath = job.data?.tempFilePath;
    let state: string;
    try {
      state = await job.getState();
    } catch {
      state = 'unknown';
    }

    if (state === 'active') {
      // Active worker will observe CANCELLED state in Redis before commit and clean up the file safely.
      this.logger.debug(
        `BullMQ job for task "${taskId}" is currently active; worker will enforce cancellation and cleanup.`,
      );
      return;
    }

    if (
      state === 'waiting' ||
      state === 'delayed' ||
      state === 'prioritized' ||
      state === 'waiting-children'
    ) {
      try {
        await job.remove();
        this.logger.debug(
          `Removed ${state} BullMQ job for cancelled task "${taskId}".`,
        );
      } catch (removeErr: unknown) {
        const msg =
          removeErr instanceof Error ? removeErr.message : String(removeErr);
        // Job may have transitioned to active concurrently; worker checks CANCELLED in Redis
        this.logger.warn(
          `Unable to remove BullMQ job for cancelled task "${taskId}" (state=${state}): ${msg}`,
        );
        return;
      }
    }

    if (tempFilePath) {
      await this.ocrTempStorage.deleteTempImage(tempFilePath);
    }
    await this.ocrTempStorage.deleteTempFilesForTask(taskId);
  }

  /**
   * Reconciles OCR_DOCUMENT tasks stuck in PENDING past the grace period without a BullMQ job
   * (e.g., process crash between TasksService.createOrGet and ocrQueue.add).
   */
  async reconcileOrphanedPendingTasks(
    maxAgeMs: number = DEFAULT_ORPHAN_PENDING_AGE_MS,
  ): Promise<number> {
    if (!this.taskExecutionRepo) {
      return 0;
    }

    const cutoff = new Date(Date.now() - maxAgeMs);
    const stalePendingTasks = await this.taskExecutionRepo.find({
      where: {
        taskType: 'OCR_DOCUMENT',
        status: TaskStatus.PENDING,
        createdAt: LessThan(cutoff),
      },
      take: 50,
    });

    let reconciledCount = 0;

    for (const task of stalePendingTasks) {
      try {
        const job = await this.ocrQueue.getJob(task.id);
        if (job) {
          continue;
        }

        await this.failOrphanedTask(task.id, TaskStatus.PENDING);
        reconciledCount++;
        this.logger.warn(
          `Reconciled orphaned PENDING OCR task "${task.id}" to FAILED (no BullMQ job found).`,
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `Failed reconciling orphaned PENDING task "${task.id}": ${msg}`,
        );
      }
    }

    return reconciledCount;
  }

  /**
   * Reconciles OCR_DOCUMENT tasks stuck in PROCESSING past the grace period when no live
   * (active/waiting/delayed/prioritized) BullMQ job exists.
   */
  async reconcileOrphanedProcessingTasks(
    maxAgeMs: number = DEFAULT_ORPHAN_PROCESSING_AGE_MS,
  ): Promise<number> {
    if (!this.taskExecutionRepo) {
      return 0;
    }

    const cutoff = new Date(Date.now() - maxAgeMs);
    const staleProcessingTasks = await this.taskExecutionRepo.find({
      where: {
        taskType: 'OCR_DOCUMENT',
        status: TaskStatus.PROCESSING,
        createdAt: LessThan(cutoff),
      },
      take: 50,
    });

    let reconciledCount = 0;

    for (const task of staleProcessingTasks) {
      try {
        const job = await this.ocrQueue.getJob(task.id);
        if (job) {
          const state = await job.getState();
          if (LIVE_JOB_STATES.has(state)) {
            continue;
          }
        }

        await this.failOrphanedTask(task.id, TaskStatus.PROCESSING);
        reconciledCount++;
        this.logger.warn(
          `Reconciled orphaned PROCESSING OCR task "${task.id}" to FAILED (no live BullMQ job).`,
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `Failed reconciling orphaned PROCESSING task "${task.id}": ${msg}`,
        );
      }
    }

    return reconciledCount;
  }

  /**
   * Safely removes abandoned temporary OCR files older than maxAgeMs ONLY if no live
   * BullMQ job (waiting, delayed, active, prioritized, waiting-children) references the taskId.
   */
  async cleanupAbandonedTempFiles(
    maxAgeMs: number = DEFAULT_TEMP_FILE_MAX_AGE_MS,
  ): Promise<number> {
    return this.ocrTempStorage.cleanupStaleFiles(
      maxAgeMs,
      async (fileName: string) => {
        const taskId = this.ocrTempStorage.extractTaskIdFromFilename(fileName);
        if (!taskId) {
          return false;
        }
        try {
          const job = await this.ocrQueue.getJob(taskId);
          if (!job) {
            return true;
          }
          const state = await job.getState();
          return !LIVE_JOB_STATES.has(state);
        } catch {
          // If queue inspection fails, preserve the file to avoid deleting an active/retryable input
          return false;
        }
      },
    );
  }

  private async failOrphanedTask(
    taskId: string,
    expectedStatus: TaskStatus,
  ): Promise<void> {
    try {
      await this.tasksService.markFailed(
        taskId,
        AppErrorCode.INTERNAL_SERVER_ERROR,
      );
    } catch (err: unknown) {
      if (
        err instanceof AppException &&
        err.errorCode === AppErrorCode.NOT_FOUND &&
        this.taskExecutionRepo
      ) {
        await this.taskExecutionRepo.updateMany(
          { id: taskId, status: expectedStatus },
          {
            status: TaskStatus.FAILED,
            errorCode: AppErrorCode.INTERNAL_SERVER_ERROR,
            completedAt: () => 'now()',
          },
        );
      } else {
        throw err;
      }
    }

    await this.ocrTempStorage.deleteTempFilesForTask(taskId);
  }
}
