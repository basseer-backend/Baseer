import { Inject, Injectable, Logger } from '@nestjs/common';
import { In } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { AppErrorCode } from '../../../common/constants/error-codes';
import { AppException } from '../../../common/exceptions/app.exception';
import { TaskModelRunRepository } from '../../../database/repositories/task-model-run.repository';
import { TaskStatus } from '../enums/task-status.enum';

import { RedisTaskStoreService } from './redis-task-store.service';

export interface ModelRunEnd {
  taskId: string;
  runId: string;
  startedAt: string;
  completedAt: string;
  processingTimeMs: number;
  status: TaskStatus.COMPLETED | TaskStatus.FAILED;
  errorCode: AppErrorCode | null;
  versionLabel: string | null;
  versionSource: 'configured' | 'provider' | null;
}

interface ModelInvocation {
  modelKey: string;
  attemptId?: string;
  configuredVersion?: string;
  /** Adapter-owned release catalogue. Never populate from a provider response. */
  trustedVersions?: readonly string[];
  role?: 'primary' | 'fallback';
}

const ERROR_CODES = new Set<string>(Object.values(AppErrorCode));
const RELEASE = /^(?:[a-z]{1,12}-)?v?\d{1,4}(?:[.-]\d{1,4}){0,3}$/;
const METADATA_LABEL = /^[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,95}$/;

function versionLabel(value: unknown): string | null {
  return typeof value === 'string' && METADATA_LABEL.test(value) ? value : null;
}

// Reject incomplete or malformed receipts before TypeORM can omit undefined fields.
export function parseRunEnd(raw: string, runId: string): ModelRunEnd {
  const end = JSON.parse(raw);
  if (!end || end.runId !== runId || typeof end.taskId !== 'string' || !end.taskId ||
      typeof end.startedAt !== 'string' || typeof end.completedAt !== 'string' ||
      !Number.isSafeInteger(end.processingTimeMs) || end.processingTimeMs < 0 ||
      Date.parse(end.completedAt) - Date.parse(end.startedAt) !== end.processingTimeMs) {
    throw new Error('Invalid model run end.');
  }
  const validOutcome = (end.status === TaskStatus.COMPLETED && end.errorCode === null) ||
    (end.status === TaskStatus.FAILED && ERROR_CODES.has(end.errorCode));
  const validVersion = (end.versionLabel === null && end.versionSource === null) ||
    (typeof end.versionLabel === 'string' && RELEASE.test(end.versionLabel) &&
      (end.versionSource === 'configured' || end.versionSource === 'provider'));
  if (!validOutcome || !validVersion) throw new Error('Invalid model run metadata.');
  return end;
}

export function failureCode(error: unknown): AppErrorCode {
  if (error instanceof AppException && ERROR_CODES.has(error.errorCode)) {
    return error.errorCode;
  }
  if (typeof error === 'object' && error !== null) {
    const { name, code } = error as { name?: unknown; code?: unknown };
    if (name === 'TimeoutError' || code === 'ETIMEDOUT') {
      return AppErrorCode.REQUEST_TIMEOUT;
    }
    if (code === 'ECONNRESET' || code === 'ECONNREFUSED') {
      return AppErrorCode.SERVICE_UNAVAILABLE;
    }
  }
  return AppErrorCode.INTERNAL_SERVER_ERROR;
}

@Injectable()
export class TaskModelRunsService {
  private readonly logger = new Logger(TaskModelRunsService.name);

  constructor(
    private readonly runs: TaskModelRunRepository,
    @Inject(RedisTaskStoreService)
    private readonly store: Pick<RedisTaskStoreService, 'saveRunEnd' | 'acknowledgeRunEnd'>,
  ) {}

  async invoke<T>(
    taskId: string,
    invocation: ModelInvocation,
    call: (reportProviderVersion: (version: unknown) => void) => Promise<T>,
  ): Promise<{ result: T; runId: string }> {
    const trustedVersion = (value: unknown) => {
      const label = versionLabel(value);
      return label && invocation.trustedVersions?.includes(label)
        && RELEASE.test(label) ? label : null;
    };
    const configured = trustedVersion(invocation.configuredVersion);
    // Only registered adapters may contribute a model identifier.
    if (!['ocr-document-reading-demo', 'voice-intent-agent', 'voice-intent-mock', 'vision-currency-recognition'].includes(invocation.modelKey)) {
      throw new AppException(AppErrorCode.INTERNAL_SERVER_ERROR, AppErrorCode.INTERNAL_SERVER_ERROR);
    }
    let runId: string;
    try {
      const run = await this.runs.reserve({
        id: invocation.attemptId ?? randomUUID(),
        taskExecutionId: taskId,
        modelKey: invocation.modelKey,
        runRole: invocation.role === 'fallback' ? 'fallback' : 'primary',
        // Reservation only. A crash cannot prove the adapter actually ran.
        status: TaskStatus.PENDING,
        versionLabel: configured,
        versionSource: configured ? 'configured' : null,
      });
      runId = run.id;
    } catch {
      this.logger.warn('Could not start model run record.');
      throw new AppException(AppErrorCode.SERVICE_UNAVAILABLE, AppErrorCode.SERVICE_UNAVAILABLE);
    }

    let reported: string | null = null;
    let errorCode: AppErrorCode | null = null;
    const startedAt = new Date();
    const started = performance.now();
    try {
      const result = await call((version) => {
        reported = trustedVersion(version) ?? reported;
      });
      return { result, runId };
    } catch (error) {
      errorCode = failureCode(error);
      throw new AppException(errorCode, errorCode);
    } finally {
      const processingTimeMs = Math.round(performance.now() - started);
      await this.finish({
        taskId, runId, startedAt: startedAt.toISOString(),
        completedAt: new Date(startedAt.getTime() + processingTimeMs).toISOString(),
        processingTimeMs, status: errorCode ? TaskStatus.FAILED : TaskStatus.COMPLETED,
        errorCode, versionLabel: reported ?? configured,
        versionSource: reported ? 'provider' : configured ? 'configured' : null,
      });
    }
  }

  private async finish(end: ModelRunEnd): Promise<void> {
    const receipt = JSON.stringify(end);
    let queued = false;
    try {
      await this.store.saveRunEnd(end.runId, receipt);
      queued = true;
    } catch {
      // Redis may be down. Still try PostgreSQL with the measured values.
      this.logger.warn('Could not save model run end receipt.');
    }
    try {
      await this.applyRunEnd(end);
      if (queued) await this.store.acknowledgeRunEnd(end.runId, receipt);
    } catch {
      this.logger.warn('Could not confirm model run finalization.');
    }
  }

  async applyRunEnd(end: ModelRunEnd): Promise<void> {
    // An accepted winner may already be marked. Never update its winner flag.
    const update = await this.runs.updateMany({ id: end.runId, taskExecutionId: end.taskId }, {
      createdAt: new Date(end.startedAt), completedAt: new Date(end.completedAt),
      processingTimeMs: end.processingTimeMs, status: end.status, errorCode: end.errorCode,
      versionLabel: end.versionLabel, versionSource: end.versionSource,
    });
    if (update.affected !== 1) throw new Error('Missing model run during finalization.');
  }

  async markFinalAnswer(taskId: string, runId: string, acceptedAt?: Date): Promise<void> {
    const update = await this.runs.updateMany(
      { id: runId, taskExecutionId: taskId,
        status: acceptedAt ? In([TaskStatus.PENDING, TaskStatus.PROCESSING, TaskStatus.COMPLETED]) : TaskStatus.COMPLETED },
      { status: TaskStatus.COMPLETED, suppliedFinalAnswer: true, errorCode: null,
        ...(acceptedAt ? { completedAt: () => `COALESCE(completed_at, GREATEST(created_at, TIMESTAMPTZ '${acceptedAt.toISOString()}'))` } : {}) },
    );
    if (update.affected !== 1) throw new Error('Accepted model run could not be reconciled.');
  }
}
