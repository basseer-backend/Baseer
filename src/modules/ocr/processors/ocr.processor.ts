import { AiOrchestrator } from '../../inference/ai-orchestrator';
import { InferenceError } from '../../inference/inference.types';
import { Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { createHash } from 'node:crypto';
import { Job, UnrecoverableError } from 'bullmq';
import { AppErrorCode } from '../../../common/constants/error-codes';
import { AppException } from '../../../common/exceptions/app.exception';
import { TaskStatus } from '../../tasks/enums/task-status.enum';
import { TasksService } from '../../tasks/tasks.service';
import { failureCode, TaskModelRunsService } from '../../tasks/services/task-model-runs.service';
import {
  DEFAULT_OCR_JOB_ATTEMPTS,
  DEFAULT_OCR_WORKER_CONCURRENCY,
  OCR_QUEUE_NAME,
  OcrJobData,
} from '../ocr.constants';
import { OcrService } from '../ocr.service';
import { OcrTempStorageService } from '../services/ocr-temp-storage.service';

@Processor(OCR_QUEUE_NAME, {
  lockDuration: 30000,
  stalledInterval: 30000,
  maxStalledCount: 2,
})
export class OcrProcessor
  extends WorkerHost
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(OcrProcessor.name);

  constructor(
    private readonly ocrService: OcrService,
    private readonly ocrTempStorage: OcrTempStorageService,
    private readonly tasksService: TasksService,
    private readonly modelRuns: TaskModelRunsService,
    private readonly inference: AiOrchestrator,
    @Optional() private readonly configService?: ConfigService,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    const raw =
      this.configService?.get<string>('OCR_WORKER_CONCURRENCY') ??
      process.env.OCR_WORKER_CONCURRENCY;
    const parsed = parseInt(raw || '', 10);
    const concurrency =
      Number.isFinite(parsed) && parsed > 0
        ? parsed
        : DEFAULT_OCR_WORKER_CONCURRENCY;

    try {
      if (this.worker) {
        this.worker.concurrency = concurrency;
        this.logger.log(
          `OCR Worker initialized for queue "${OCR_QUEUE_NAME}" with concurrency=${concurrency}`,
        );
      }
    } catch {
      // Safe no-op when instantiated outside BullExplorer in unit tests
    }
  }

  @OnWorkerEvent('stalled')
  onStalled(jobId: string, prev: string): void {
    this.logger.warn(
      `OCR BullMQ job "${jobId}" stalled from state "${prev}". BullMQ will recover or fail at maxStalledCount.`,
    );
  }

  @OnWorkerEvent('error')
  onWorkerError(error: Error): void {
    this.logger.warn(`OCR BullMQ worker error: ${failureCode(error)}`);
  }

  @OnWorkerEvent('failed')
  async onWorkerFailed(
    job: Job<OcrJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job?.data?.taskId) {
      return;
    }

    const maxAttempts = job.opts?.attempts || DEFAULT_OCR_JOB_ATTEMPTS;
    const isTerminal =
      error instanceof UnrecoverableError || job.attemptsMade >= maxAttempts;

    if (!isTerminal) {
      return;
    }

    // Ensure stalled-out or externally-failed terminal jobs do not leave tasks stuck in PENDING/PROCESSING
    try {
      const state = await this.tasksService.getForUser(
        job.data.userId,
        job.data.taskId,
      );
      if (
        state.status === TaskStatus.PENDING ||
        state.status === TaskStatus.PROCESSING
      ) {
        const errorCode =
          error instanceof AppException
            ? error.errorCode
            : AppErrorCode.INTERNAL_SERVER_ERROR;
        await this.tasksService.markFailed(job.data.taskId, errorCode);
      }
    } catch {
      // Ignore if task expired, missing, or already terminal/cancelled
    }

    if (job.data.tempFilePath) {
      await this.ocrTempStorage.deleteTempImage(job.data.tempFilePath);
    }
  }

  /**
   * Main BullMQ worker processing loop for OCR tasks.
   * Enforces state machine transitions, cooperative cancellation, and privacy requirements.
   */
  async process(job: Job<OcrJobData>): Promise<void> {
    const { taskId, tempFilePath, userId } = job.data;
    const startTime = Date.now();

    this.logger.debug(
      `Processing OCR job ${job.id} for task ${taskId} (attempt ${job.attemptsMade + 1})`,
    );

    // 1. Verify task ownership and initial state
    let taskState;
    try {
      taskState = await this.tasksService.getForUser(userId, taskId);
    } catch (err: any) {
      this.logger.warn(
        `Task ${taskId} could not be retrieved from Redis: ${failureCode(err)}`,
      );
      await this.ocrTempStorage.deleteTempImage(tempFilePath);
      throw new UnrecoverableError(
        `Task ${taskId} not found or ownership mismatch.`,
      );
    }

    // 2. Early exit if already cancelled or terminal
    if (taskState.status === TaskStatus.CANCELLED) {
      this.logger.log(`Task ${taskId} is CANCELLED. Aborting job execution.`);
      await this.ocrTempStorage.deleteTempImage(tempFilePath);
      return;
    }

    if (
      taskState.status === TaskStatus.COMPLETED ||
      taskState.status === TaskStatus.FAILED
    ) {
      if (taskState.status === TaskStatus.COMPLETED && taskState.modelRunId) {
        await this.tryMarkWinner(taskId, taskState.modelRunId);
      }
      this.logger.log(
        `Task ${taskId} is already in terminal state "${taskState.status}". Skipping.`,
      );
      await this.ocrTempStorage.deleteTempImage(tempFilePath);
      return;
    }

    // 3. Transition status from PENDING to PROCESSING
    if (taskState.status === TaskStatus.PENDING) {
      try {
        await this.tasksService.markProcessing(taskId);
      } catch (procErr: any) {
        if (this.isAlreadyCancelledError(procErr)) {
          this.logger.log(
            `Task ${taskId} became CANCELLED before PROCESSING transition. Aborting.`,
          );
          await this.ocrTempStorage.deleteTempImage(tempFilePath);
          return;
        }
        this.logger.warn(
          `Failed to transition task ${taskId} to PROCESSING: ${failureCode(procErr)}`,
        );
      }
    }

    try {
      // 4. Verify input file existence and read temporary image
      const exists = await this.ocrTempStorage.exists(tempFilePath);
      if (!exists) {
        throw new AppException(
          AppErrorCode.INTERNAL_SERVER_ERROR,
          `Temporary image file for task ${taskId} was not found on disk.`,
        );
      }

      const imageBase64 = await this.ocrTempStorage.readTempImage(tempFilePath);

      // 5. Execute OCR domain logic
      // BullMQ increments attemptsStarted on each activation, including stalled redelivery.
      const attemptId = createHash('sha256')
        .update(JSON.stringify([taskId, job.id, job.attemptsStarted]))
        .digest('hex').slice(0, 32);
      const inference = await this.inference.infer({ capability: 'document_ocr', input: { imageBase64 } },
        { taskId, attemptId });
      if (!inference.ok) throw new InferenceError(inference.reason, inference.code, inference.retryable);
      const { result, runId } = inference;
      if (!runId) throw new AppException(AppErrorCode.INTERNAL_SERVER_ERROR);

      // 6. Check task state before committing (cooperative cancellation)
      const freshState = await this.tasksService.getForUser(userId, taskId);
      if (freshState.status === TaskStatus.CANCELLED) {
        this.logger.log(
          `Task ${taskId} was cancelled during OCR execution. Discarding result.`,
        );
        await this.ocrTempStorage.deleteTempImage(tempFilePath);
        return;
      }

      // 7. Commit result strictly to Redis via TasksService (never to PostgreSQL)
      const processingTimeMs = Date.now() - startTime;
      try {
        const committed = await this.tasksService.markCompleted(
          taskId, result, processingTimeMs, runId,
        );
        if (committed.modelRunId) {
          await this.tryMarkWinner(taskId, committed.modelRunId);
        }
      } catch (commitErr: any) {
        if (this.isAlreadyCancelledError(commitErr)) {
          this.logger.log(
            `Task ${taskId} was cancelled concurrently before result commit. Preserving CANCELLED state.`,
          );
          await this.ocrTempStorage.deleteTempImage(tempFilePath);
          return;
        }
        throw commitErr;
      }

      this.logger.debug(
        `Task ${taskId} successfully completed in ${processingTimeMs}ms`,
      );

      // 8. Clean up input file after successful terminal completion
      await this.ocrTempStorage.deleteTempImage(tempFilePath);
    } catch (error: any) {
      const processingTimeMs = Date.now() - startTime;
      const isRetryable = error instanceof InferenceError ? error.retryable : this.ocrService.isRetryableError(error);
      const maxAttempts = job.opts.attempts || DEFAULT_OCR_JOB_ATTEMPTS;
      const currentAttempt = job.attemptsMade + 1;

      if (isRetryable && currentAttempt < maxAttempts) {
        // Retryable error: preserve input file for next attempt, do NOT mark failed yet
        this.logger.warn(
          `Task ${taskId} hit transient error on attempt ${currentAttempt}/${maxAttempts}. Preserving temp file for BullMQ retry: ${failureCode(error)}`,
        );
        throw new AppException(failureCode(error), failureCode(error));
      }

      // Terminal failure (either permanent deterministic error or retries exhausted)
      this.logger.error(
        `Task ${taskId} permanently failed (retryable=${isRetryable}, attempt=${currentAttempt}/${maxAttempts}): ${failureCode(error)}`,
      );

      const errorCode =
        error instanceof AppException
          ? error.errorCode
          : AppErrorCode.INTERNAL_SERVER_ERROR;

      try {
        await this.tasksService.markFailed(taskId, errorCode, processingTimeMs);
      } catch (failErr: any) {
        if (this.isAlreadyCancelledError(failErr)) {
          this.logger.log(
            `Task ${taskId} is already CANCELLED; skipping FAILED transition.`,
          );
        } else {
          this.logger.error(
            `Failed to record task failure for ${taskId}: ${failureCode(failErr)}`,
          );
        }
      }

      // Clean up input file on final non-retryable failure or exhausted retries
      await this.ocrTempStorage.deleteTempImage(tempFilePath);

      // Tell BullMQ not to retry any further
      throw new UnrecoverableError(failureCode(error));
    }
  }

  private async tryMarkWinner(taskId: string, runId: string): Promise<void> {
    try {
      await this.modelRuns.markFinalAnswer(taskId, runId);
    } catch {
      this.logger.warn('Accepted model run awaiting reconciliation.');
    }
  }

  private isAlreadyCancelledError(err: any): boolean {
    return (
      err instanceof AppException &&
      err.errorCode === AppErrorCode.BAD_REQUEST &&
      typeof err.message === 'string' &&
      err.message.toUpperCase().includes('CANCELLED')
    );
  }
}
