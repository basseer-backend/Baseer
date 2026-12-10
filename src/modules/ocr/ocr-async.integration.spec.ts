import { AiOrchestrator } from '../inference/ai-orchestrator';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import Redis from 'ioredis';
import { Queue, Worker } from 'bullmq';
import { OcrTempStorageService } from './services/ocr-temp-storage.service';
import { OcrService } from './ocr.service';
import { OcrProcessor } from './processors/ocr.processor';
import { OcrTaskLifecycleService } from './services/ocr-task-lifecycle.service';
import {
  DEFAULT_OCR_BACKOFF_DELAY_MS,
  OCR_JOB_NAME,
} from './ocr.constants';
import { TaskModelRunsService } from '../tasks/services/task-model-runs.service';
import { TaskModelRunRepository } from '../../database/repositories/task-model-run.repository';
import { TaskStatus } from '../tasks/enums/task-status.enum';
import { RedisService } from '../../common/redis/redis.service';
import { RedisTaskStoreService } from '../tasks/services/redis-task-store.service';
import { AppErrorCode } from '../../common/constants/error-codes';
import { AppException } from '../../common/exceptions/app.exception';

const redisPort = process.env.BASEER_TEST_REDIS_PORT;
const redisDb = process.env.BASEER_TEST_REDIS_DB;

describe.skipIf(!redisPort || !redisDb)('OCR integration with local Redis and BullMQ', () => {
  beforeAll(() => {
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'true');
  });
  afterAll(() => vi.unstubAllEnvs());

  let redisClient: Redis;
  let bullQueueConnection: Redis;
  let bullWorkerConnection: Redis;
  let testQueue: Queue;
  let testWorker: Worker;
  let tempStorage: OcrTempStorageService;
  let ocrService: OcrService;
  let redisService: RedisService;
  let redisTaskStore: RedisTaskStoreService;
  let tasksServiceAdapter: any;
  let processor: OcrProcessor;
  let lifecycleService: OcrTaskLifecycleService;

  const testQueueName = `test-ocr-queue-${crypto.randomBytes(4).toString('hex')}`;
  const testKeyPrefix = `baseer:test:ocr:${crypto.randomBytes(4).toString('hex')}:`;
  const createdTestKeys: string[] = [];
  const createdTempFiles: string[] = [];

  const waitForTaskStatus = async (
    taskId: string,
    userId: string,
    expectedStatus: TaskStatus,
    timeoutMs = 8000,
  ) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const state = await redisTaskStore.getTask(taskId, userId);
      if (state.status === expectedStatus) {
        return state;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return redisTaskStore.getTask(taskId, userId);
  };

  beforeAll(async () => {
    const db = Number(redisDb);
    if (!Number.isInteger(db) || db < 1) {
      throw new Error('Set BASEER_TEST_REDIS_DB to a dedicated test database above 0.');
    }
    const redisOptions = { host: '127.0.0.1', port: Number(redisPort), db };
    redisClient = new Redis({
      ...redisOptions,
      lazyConnect: true,
      connectTimeout: 2000,
      retryStrategy: () => null,
    });
    await redisClient.connect();
    expect(await redisClient.ping()).toBe('PONG');
    expect(await redisClient.dbsize()).toBe(0);

    const queueOptions = {
      ...redisOptions,
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    };
    bullQueueConnection = new Redis(queueOptions);
    bullWorkerConnection = new Redis(queueOptions);

    const mockConfigService: any = {
      get: (key: string) => {
        if (key === 'REDIS_KEY_PREFIX') return testKeyPrefix;
        if (key === 'REDIS_TASK_TTL_SECONDS') return '7200';
        return undefined;
      },
    };

    redisService = new RedisService(redisClient);
    redisTaskStore = new RedisTaskStoreService(redisService, mockConfigService);

    tempStorage = new OcrTempStorageService();
    tempStorage.onModuleInit();
    ocrService = new OcrService();

    tasksServiceAdapter = {
      getForUser: (uid: string, tid: string) =>
        redisTaskStore.getTask(tid, uid),
      markProcessing: (tid: string) =>
        redisTaskStore.transitionStatus(tid, TaskStatus.PROCESSING),
      markCompleted: (tid: string, res: any, ms: number, modelRunId?: string) =>
        redisTaskStore.completeWithResult(tid, res, ms, modelRunId),
      markFailed: (tid: string, code: string, ms?: number) =>
        redisTaskStore.transitionStatus(tid, TaskStatus.FAILED, {
          errorCode: code,
          completedAt: new Date().toISOString(),
          ...(ms !== undefined ? { processingTimeMs: ms } : {}),
        }),
      registerCancelHook: vi.fn(),
    };

    testQueue = new Queue(testQueueName, {
      connection: bullQueueConnection,
    });

    const modelRuns = new TaskModelRunsService({
      reserve: vi.fn().mockResolvedValue({ id: 'test-run' }),
      updateMany: vi.fn().mockResolvedValue({ affected: 1 }),
    } as unknown as TaskModelRunRepository, redisTaskStore);
    processor = new OcrProcessor(
      ocrService, tempStorage, tasksServiceAdapter, modelRuns,
      new AiOrchestrator({ classifyIntent: vi.fn() }, ocrService, modelRuns),
    );

    lifecycleService = new OcrTaskLifecycleService(
      tasksServiceAdapter,
      tempStorage,
      testQueue,
    );

    // Launch REAL BullMQ Worker against Redis 7 and wire production 'failed' event listener
    testWorker = new Worker(
      testQueueName,
      async (job) => processor.process(job),
      {
        connection: bullWorkerConnection,
        concurrency: 2,
      },
    );
    testWorker.on('failed', (job, err) => {
      void processor.onWorkerFailed(job, err);
    });
  });

  afterAll(async () => {
    if (lifecycleService) {
      lifecycleService.onModuleDestroy();
    }
    if (testWorker) {
      await testWorker.close();
    }
    if (testQueue) {
      await testQueue.obliterate({ force: true }).catch(() => {});
      await testQueue.close();
    }

    // Clean up only isolated test keys (never FLUSHDB/FLUSHALL)
    for (const key of [...createdTestKeys, testKeyPrefix + 'model-run-winners']) {
      try {
        await redisClient.del(key);
      } catch {}
    }

    for (const file of createdTempFiles) {
      if (fs.existsSync(file)) {
        try {
          await fs.promises.unlink(file);
        } catch {}
      }
    }

    if (bullWorkerConnection) {
      await bullWorkerConnection.quit().catch(() => {});
    }
    if (bullQueueConnection) {
      await bullQueueConnection.quit().catch(() => {});
    }
    if (redisClient) {
      await redisClient.quit().catch(() => {});
    }
  });

  it('processes async OCR job end-to-end via real BullMQ Worker, Redis 7, and Lua task store', async () => {
    const taskId = `test-${crypto.randomUUID()}`;
    const userId = 'test-user-1';
    createdTestKeys.push(`${testKeyPrefix}${taskId}`);

    await redisTaskStore.createTask({
      id: taskId,
      userId,
      clientTaskId: `client-${taskId}`,
      requestId: `req-${taskId}`,
      taskType: 'OCR_DOCUMENT',
      status: TaskStatus.PENDING,
      processingTimeMs: null,
      errorCode: null,
      result: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    });

    const sampleImage = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD...';
    const tempFilePath = await tempStorage.saveTempImage(taskId, sampleImage);
    createdTempFiles.push(tempFilePath);
    expect(fs.existsSync(tempFilePath)).toBe(true);

    const job = await testQueue.add(
      OCR_JOB_NAME,
      { taskId, tempFilePath, userId },
      { jobId: taskId },
    );

    expect(job.id).toBe(taskId);
    expect((job.data as any).imageBase64).toBeUndefined();

    // Wait for the real BullMQ Worker to consume & complete the job
    const finalState = await waitForTaskStatus(
      taskId,
      userId,
      TaskStatus.COMPLETED,
    );

    expect(finalState.status).toBe(TaskStatus.COMPLETED);
    expect(finalState.result).toMatchObject({
      detectedLanguage: 'en',
      extractedText:
        'Panadol Extra 500mg - Take 2 tablets every 8 hours after meals.',
      confidence: 0.96,
    });

    // Verify TTL preserved around 7200s
    const ttl = await redisTaskStore.getTtl(taskId);
    expect(ttl).toBeGreaterThan(7000);
    expect(ttl).toBeLessThanOrEqual(7200);

    // Verify temporary file was deleted from disk after completion
    expect(fs.existsSync(tempFilePath)).toBe(false);

    // Verify raw image data was NEVER stored in Redis
    const rawRedisValue = await redisClient.get(`${testKeyPrefix}${taskId}`);
    expect(rawRedisValue).not.toContain(sampleImage);
  });

  it('fails a queued OCR job without saving sample text when demos are disabled', async () => {
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'false');
    const taskId = `test-${crypto.randomUUID()}`;
    const userId = 'test-disabled-demo';
    createdTestKeys.push(`${testKeyPrefix}${taskId}`);

    try {
      await redisTaskStore.createTask({
        id: taskId,
        userId,
        clientTaskId: `client-${taskId}`,
        requestId: `req-${taskId}`,
        taskType: 'OCR_DOCUMENT',
        status: TaskStatus.PENDING,
        processingTimeMs: null,
        errorCode: null,
        result: null,
        createdAt: new Date().toISOString(),
        completedAt: null,
      });
      const tempFilePath = await tempStorage.saveTempImage(taskId, 'valid-image');
      createdTempFiles.push(tempFilePath);
      await testQueue.add(OCR_JOB_NAME, { taskId, tempFilePath, userId }, {
        jobId: taskId,
        attempts: 1,
      });

      const failed = await waitForTaskStatus(taskId, userId, TaskStatus.FAILED);
      expect(failed).toMatchObject({
        status: TaskStatus.FAILED,
        errorCode: AppErrorCode.SERVICE_UNAVAILABLE,
        result: null,
      });
    } finally {
      vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'true');
    }
  });

  it('retains temporary file and PROCESSING state on intermediate failed event, then completes on retry via real BullMQ Worker', async () => {
    const taskId = `test-retry-${crypto.randomUUID()}`;
    const userId = 'test-user-retry';
    createdTestKeys.push(`${testKeyPrefix}${taskId}`);

    await redisTaskStore.createTask({
      id: taskId,
      userId,
      clientTaskId: `client-${taskId}`,
      requestId: `req-${taskId}`,
      taskType: 'OCR_DOCUMENT',
      status: TaskStatus.PENDING,
      processingTimeMs: null,
      errorCode: null,
      result: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    });

    const tempFilePath = await tempStorage.saveTempImage(
      taskId,
      'valid-image-after-retry',
    );
    createdTempFiles.push(tempFilePath);

    // Observe intermediate 'failed' event emitted by BullMQ Worker on attempt 1
    let intermediateObserved = false;
    const onFailedCheck = async (job: any) => {
      if (job?.id !== taskId || job.attemptsMade !== 1) {
        return;
      }
      // Allow onWorkerFailed microtasks to settle
      await new Promise((r) => setTimeout(r, 30));
      const jobState = await job.getState();
      const redisState = await redisTaskStore.getTask(taskId, userId);
      expect(jobState).toBe('delayed');
      expect(redisState.status).toBe(TaskStatus.PROCESSING);
      expect(fs.existsSync(tempFilePath)).toBe(true);
      intermediateObserved = true;
    };
    testWorker.on('failed', onFailedCheck);

    // Fail first call transiently, succeed on second call
    const spy = vi
      .spyOn(ocrService, 'processImage')
      .mockRejectedValueOnce(
        new AppException(AppErrorCode.SERVICE_UNAVAILABLE, 'Transient failure'),
      );

    try {
      await testQueue.add(
        OCR_JOB_NAME,
        { taskId, tempFilePath, userId },
        {
          jobId: taskId,
          attempts: 2,
          backoff: { type: 'fixed', delay: Math.min(400, DEFAULT_OCR_BACKOFF_DELAY_MS) },
        },
      );

      const finalState = await waitForTaskStatus(
        taskId,
        userId,
        TaskStatus.COMPLETED,
      );

      expect(intermediateObserved).toBe(true);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(finalState.status).toBe(TaskStatus.COMPLETED);
      expect(fs.existsSync(tempFilePath)).toBe(false);
    } finally {
      testWorker.off('failed', onFailedCheck);
      spy.mockRestore();
    }
  });

  it('transitions task to FAILED and cleans up temporary file when all retry attempts are exhausted via real BullMQ Worker', async () => {
    const taskId = `test-exhausted-${crypto.randomUUID()}`;
    const userId = 'test-user-exhausted';
    createdTestKeys.push(`${testKeyPrefix}${taskId}`);

    await redisTaskStore.createTask({
      id: taskId,
      userId,
      clientTaskId: `client-${taskId}`,
      requestId: `req-${taskId}`,
      taskType: 'OCR_DOCUMENT',
      status: TaskStatus.PENDING,
      processingTimeMs: null,
      errorCode: null,
      result: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    });

    const tempFilePath = await tempStorage.saveTempImage(
      taskId,
      'persistent-transient-failure-image',
    );
    createdTempFiles.push(tempFilePath);

    const spy = vi
      .spyOn(ocrService, 'processImage')
      .mockRejectedValueOnce(
        new AppException(AppErrorCode.SERVICE_UNAVAILABLE, 'Failure attempt 1'),
      )
      .mockRejectedValueOnce(
        new AppException(AppErrorCode.SERVICE_UNAVAILABLE, 'Failure attempt 2'),
      );

    try {
      const job = await testQueue.add(
        OCR_JOB_NAME,
        { taskId, tempFilePath, userId },
        {
          jobId: taskId,
          attempts: 2,
          backoff: { type: 'fixed', delay: 100 },
        },
      );

      const finalState = await waitForTaskStatus(
        taskId,
        userId,
        TaskStatus.FAILED,
      );

      // Give onWorkerFailed a moment to verify idempotent no-op on terminal state
      await new Promise((r) => setTimeout(r, 50));

      expect(spy).toHaveBeenCalledTimes(2);
      expect(finalState.status).toBe(TaskStatus.FAILED);
      const failed = await testQueue.getJob(job.id!);
      expect(failed?.failedReason).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
      expect(JSON.stringify(failed?.stacktrace)).not.toContain('Failure attempt');
      expect(finalState.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
      expect(fs.existsSync(tempFilePath)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('cancels delayed BullMQ job via lifecycle service, preserves CANCELLED in Lua, and deletes temp file', async () => {
    const taskId = `test-cancel-${crypto.randomUUID()}`;
    const userId = 'test-user-cancel';
    createdTestKeys.push(`${testKeyPrefix}${taskId}`);

    await redisTaskStore.createTask({
      id: taskId,
      userId,
      clientTaskId: `client-${taskId}`,
      requestId: `req-${taskId}`,
      taskType: 'OCR_DOCUMENT',
      status: TaskStatus.PENDING,
      processingTimeMs: null,
      errorCode: null,
      result: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    });

    const tempFilePath = await tempStorage.saveTempImage(taskId, 'delayed-img');
    createdTempFiles.push(tempFilePath);

    await testQueue.add(
      OCR_JOB_NAME,
      { taskId, tempFilePath, userId },
      { jobId: taskId, delay: 10000 },
    );

    // Atomic cancel in Redis Lua store + BullMQ removal & temp cleanup
    const cancelled = await redisTaskStore.cancelTask(taskId, userId);
    expect(cancelled.status).toBe(TaskStatus.CANCELLED);

    await lifecycleService.handleTaskCancellation(taskId);

    const jobAfterCancel = await testQueue.getJob(taskId);
    expect(jobAfterCancel).toBeUndefined();
    expect(fs.existsSync(tempFilePath)).toBe(false);

    // Verify Lua transition protection rejects subsequent completion attempt
    await expect(
      redisTaskStore.completeWithResult(taskId, { extractedText: 'should-fail' }),
    ).rejects.toMatchObject({
      errorCode: AppErrorCode.BAD_REQUEST,
    });

    const persisted = await redisTaskStore.getTask(taskId, userId);
    expect(persisted.status).toBe(TaskStatus.CANCELLED);
    expect(persisted.result).toBeNull();
  });
});
