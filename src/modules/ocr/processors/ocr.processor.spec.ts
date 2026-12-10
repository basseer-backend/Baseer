import { AiOrchestrator } from '../../inference/ai-orchestrator';
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { OcrProcessor } from './ocr.processor';
import { OcrService } from '../ocr.service';
import { OcrTempStorageService } from '../services/ocr-temp-storage.service';
import { TasksService } from '../../tasks/tasks.service';
import { TaskModelRunsService } from '../../tasks/services/task-model-runs.service';
import { TaskModelRunRepository } from '../../../database/repositories/task-model-run.repository';
import { TaskStatus } from '../../tasks/enums/task-status.enum';
import { AppErrorCode } from '../../../common/constants/error-codes';
import { AppException } from '../../../common/exceptions/app.exception';

describe('OcrProcessor', () => {
  beforeEach(() => {
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  let processor: OcrProcessor;
  let ocrService: OcrService;
  let tempStorage: OcrTempStorageService;
  let tasksService: TasksService;
  let receipts: { saveRunEnd: ReturnType<typeof vi.fn>; acknowledgeRunEnd: ReturnType<typeof vi.fn> };
  let inference: AiOrchestrator;
  let modelRuns: TaskModelRunsService;
  let runRepo: { reserve: ReturnType<typeof vi.fn>; updateMany: ReturnType<typeof vi.fn> };

  const mockJob = (data: any, attemptsMade = 0, maxAttempts = 2) =>
    ({
      id: 'job-1',
      data,
      attemptsMade,
      attemptsStarted: attemptsMade + 1,
      opts: { attempts: maxAttempts },
    }) as any;

  beforeEach(() => {
    ocrService = new OcrService();
    tempStorage = {
      exists: vi.fn().mockResolvedValue(true),
      readTempImage: vi.fn().mockResolvedValue('valid-image-base64'),
      deleteTempImage: vi.fn().mockResolvedValue(true),
    } as any;

    tasksService = {
      getForUser: vi.fn().mockResolvedValue({
        id: 'task-1',
        userId: 'user-1',
        status: TaskStatus.PENDING,
      }),
      markProcessing: vi.fn().mockResolvedValue({ status: TaskStatus.PROCESSING }),
      markCompleted: vi.fn(async (_id, _result, _ms, modelRunId) => ({
        status: TaskStatus.COMPLETED,
        modelRunId,
      })),
      markFailed: vi.fn().mockResolvedValue({ status: TaskStatus.FAILED }),
    } as any;

    runRepo = {
      reserve: vi.fn().mockResolvedValueOnce({ id: 'run-1' }).mockResolvedValue({ id: 'run-2' }),
      updateMany: vi.fn().mockResolvedValue({ affected: 1 }),
    };
    receipts = { saveRunEnd: vi.fn(), acknowledgeRunEnd: vi.fn() };
    modelRuns = new TaskModelRunsService(runRepo as unknown as TaskModelRunRepository, receipts);
    inference = new AiOrchestrator({ classifyIntent: vi.fn() }, ocrService, modelRuns);
    processor = new OcrProcessor(ocrService, tempStorage, tasksService, modelRuns, inference);
  });

  it('tries PostgreSQL directly when saving the Redis end receipt is unavailable', async () => {
    receipts.saveRunEnd.mockRejectedValueOnce(new Error('Redis unavailable'));
    const call = vi.fn(async () => 'answer');
    await modelRuns.invoke('task-1', { modelKey: 'ocr-document-reading-demo' }, call);
    expect(receipts.saveRunEnd.mock.invocationCallOrder[0]).toBeLessThan(runRepo.updateMany.mock.invocationCallOrder[0]);
    expect(runRepo.updateMany).toHaveBeenCalledWith({ taskExecutionId: 'task-1', id: 'run-1' },
      expect.objectContaining({ status: TaskStatus.COMPLETED, processingTimeMs: expect.any(Number) }));
    expect(receipts.acknowledgeRunEnd).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('should be defined', () => {
    expect(processor).toBeDefined();
  });

  it('applies OCR_WORKER_CONCURRENCY from ConfigService on application bootstrap', () => {
    const mockConfig = {
      get: vi.fn().mockReturnValue('4'),
    } as any;
    const configuredProcessor = new OcrProcessor(
      ocrService,
      tempStorage,
      tasksService,
      modelRuns,
      inference,
      mockConfig,
    );
    const fakeWorker = { concurrency: 1 };
    (configuredProcessor as any)._worker = fakeWorker;

    configuredProcessor.onApplicationBootstrap();

    expect(fakeWorker.concurrency).toBe(4);
  });

  it('fails an existing queued job without committing a result when demos are disabled', async () => {
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'false');
    const job = mockJob({
      taskId: 'task-1',
      tempFilePath: '/tmp/ocr_task1_uuid.bin',
      userId: 'user-1',
    }, 0, 1);

    await expect(processor.process(job)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(tasksService.markCompleted).not.toHaveBeenCalled();
    expect(runRepo.reserve).not.toHaveBeenCalled();
    expect(tasksService.markFailed).toHaveBeenCalledWith(
      'task-1', AppErrorCode.SERVICE_UNAVAILABLE, expect.any(Number),
    );
    expect(tempStorage.deleteTempImage).toHaveBeenCalledWith(job.data.tempFilePath);
  });

  it('retries an unavailable attempt store without calling the adapter', async () => {
    runRepo.reserve.mockReset().mockRejectedValueOnce(new Error('private database details'));
    const adapter = vi.spyOn(ocrService, 'processImage');
    await expect(processor.process(mockJob({ taskId: 'task-1', userId: 'user-1',
      tempFilePath: '/tmp/input.bin' }))).rejects.toThrow(AppErrorCode.SERVICE_UNAVAILABLE);
    expect(adapter).not.toHaveBeenCalled();
    expect(tasksService.markFailed).not.toHaveBeenCalled();
  });

  describe('Happy path', () => {
    it('executes OCR successfully, commits result to Redis, and unlinks temporary file', async () => {
      const job = mockJob({
        taskId: 'task-1',
        tempFilePath: '/tmp/ocr_task1_uuid.bin',
        userId: 'user-1',
      });

      await processor.process(job);

      expect(tasksService.getForUser).toHaveBeenCalledWith('user-1', 'task-1');
      expect(tasksService.markProcessing).toHaveBeenCalledWith('task-1');
      expect(tempStorage.readTempImage).toHaveBeenCalledWith(
        '/tmp/ocr_task1_uuid.bin',
      );
      expect(tasksService.markCompleted).toHaveBeenCalledWith(
        'task-1',
        expect.objectContaining({
          extractedText: expect.any(String),
          arabicSimplifiedText: expect.any(String),
          confidence: 0.96,
        }),
        expect.any(Number),
        'run-1',
      );
      expect(tempStorage.deleteTempImage).toHaveBeenCalledWith(
        '/tmp/ocr_task1_uuid.bin',
      );
    });
  });

  describe('Cancellation handling', () => {
    it('aborts safely if task is CANCELLED before processing begins', async () => {
      vi.mocked(tasksService.getForUser).mockResolvedValueOnce({
        id: 'task-1',
        userId: 'user-1',
        status: TaskStatus.CANCELLED,
      } as any);

      const job = mockJob({
        taskId: 'task-1',
        tempFilePath: '/tmp/ocr_task1_uuid.bin',
        userId: 'user-1',
      });

      await processor.process(job);

      expect(tasksService.markProcessing).not.toHaveBeenCalled();
      expect(tasksService.markCompleted).not.toHaveBeenCalled();
      expect(tempStorage.deleteTempImage).toHaveBeenCalledWith(
        '/tmp/ocr_task1_uuid.bin',
      );
    });

    it('discards result and cleans up if task was cancelled while OCR was executing', async () => {
      vi.mocked(tasksService.getForUser)
        .mockResolvedValueOnce({
          id: 'task-1',
          userId: 'user-1',
          status: TaskStatus.PENDING,
        } as any)
        .mockResolvedValueOnce({
          id: 'task-1',
          userId: 'user-1',
          status: TaskStatus.CANCELLED,
        } as any);

      const job = mockJob({
        taskId: 'task-1',
        tempFilePath: '/tmp/ocr_task1_uuid.bin',
        userId: 'user-1',
      });

      await processor.process(job);

      expect(tasksService.markProcessing).toHaveBeenCalledWith('task-1');
      expect(tasksService.markCompleted).not.toHaveBeenCalled();
      expect(tempStorage.deleteTempImage).toHaveBeenCalledWith(
        '/tmp/ocr_task1_uuid.bin',
      );
    });
  });

  describe('Retry and failure lifecycle', () => {
    it('uses the winning run from Redis when another worker already published', async () => {
      vi.mocked(tasksService.markCompleted).mockResolvedValueOnce({
        status: TaskStatus.COMPLETED,
        modelRunId: 'winning-run',
      } as Awaited<ReturnType<TasksService['markCompleted']>>);
      await processor.process(mockJob({
        taskId: 'task-1',
        tempFilePath: '/tmp/input.bin',
        userId: 'user-1',
      }));

      expect(runRepo.updateMany).toHaveBeenLastCalledWith(
        { id: 'winning-run', taskExecutionId: 'task-1', status: TaskStatus.COMPLETED },
        expect.objectContaining({ suppliedFinalAnswer: true }),
      );
    });

    it('records a timeout and a distinct retry, marking only the published run as final', async () => {
      const privateContent = 'transcript-image-and-prompt-secret-4182';
      const output = {
        detectedLanguage: 'en',
        extractedText: privateContent,
        arabicSimplifiedText: privateContent,
        confidence: 0.96,
      };
      const warnings = vi.spyOn(Logger.prototype, 'warn');
      const timeout = new AppException(AppErrorCode.REQUEST_TIMEOUT, privateContent);
      const invoke = vi.spyOn(ocrService, 'processImage')
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(output);
      vi.mocked(tempStorage.readTempImage).mockResolvedValue(privateContent);
      const data = { taskId: 'task-1', tempFilePath: '/tmp/input.bin', userId: 'user-1' };

      await expect(processor.process(mockJob(data))).rejects.toThrow(AppErrorCode.REQUEST_TIMEOUT);
      await processor.process(mockJob(data, 1));

      expect(JSON.stringify(warnings.mock.calls)).not.toContain(privateContent);
      warnings.mockRestore();
      expect(runRepo.reserve.mock.calls[0][0].id).not.toBe(runRepo.reserve.mock.calls[1][0].id);
      expect(invoke.mock.calls).toEqual([[privateContent], [privateContent]]);
      expect(runRepo.reserve).toHaveBeenCalledTimes(2);
      expect(runRepo.updateMany.mock.calls).toEqual([
        [{ id: 'run-1', taskExecutionId: 'task-1' }, expect.objectContaining({
          status: TaskStatus.FAILED, errorCode: AppErrorCode.REQUEST_TIMEOUT,
          versionLabel: null, versionSource: null, processingTimeMs: expect.any(Number),
        })],
        [{ id: 'run-2', taskExecutionId: 'task-1' }, expect.objectContaining({
          status: TaskStatus.COMPLETED, errorCode: null,
        })],
        [{ id: 'run-2', taskExecutionId: 'task-1', status: TaskStatus.COMPLETED },
          expect.objectContaining({ suppliedFinalAnswer: true })],
      ]);
      expect(JSON.stringify([runRepo.reserve.mock.calls, runRepo.updateMany.mock.calls]))
        .not.toContain(privateContent);
    });

    it('preserves temporary file and does not mark task failed when a transient retryable error occurs on attempt 1 of 2', async () => {
      vi.spyOn(ocrService, 'processImage').mockRejectedValueOnce(
        new AppException(AppErrorCode.SERVICE_UNAVAILABLE, 'Transient gateway timeout'),
      );

      const job = mockJob(
        {
          taskId: 'task-1',
          tempFilePath: '/tmp/ocr_task1_uuid.bin',
          userId: 'user-1',
        },
        0, // attemptsMade = 0 (first attempt)
        2, // maxAttempts = 2
      );

      await expect(processor.process(job)).rejects.toThrowError(
        AppErrorCode.SERVICE_UNAVAILABLE,
      );

      // File must be preserved for retry
      expect(tempStorage.deleteTempImage).not.toHaveBeenCalled();
      // Task must not be marked FAILED prematurely
      expect(tasksService.markFailed).not.toHaveBeenCalled();
    });

    it('marks task FAILED and deletes temporary file when retries are exhausted on attempt 2 of 2', async () => {
      vi.spyOn(ocrService, 'processImage').mockRejectedValueOnce(
        new AppException(AppErrorCode.SERVICE_UNAVAILABLE, 'Persistent gateway timeout'),
      );

      const job = mockJob(
        {
          taskId: 'task-1',
          tempFilePath: '/tmp/ocr_task1_uuid.bin',
          userId: 'user-1',
        },
        1, // attemptsMade = 1 (second and final attempt)
        2, // maxAttempts = 2
      );

      await expect(processor.process(job)).rejects.toThrowError(
        UnrecoverableError,
      );

      expect(tasksService.markFailed).toHaveBeenCalledWith(
        'task-1',
        AppErrorCode.SERVICE_UNAVAILABLE,
        expect.any(Number),
      );
      expect(tempStorage.deleteTempImage).toHaveBeenCalledWith(
        '/tmp/ocr_task1_uuid.bin',
      );
    });

    it('marks task FAILED immediately and deletes temporary file on permanent deterministic error without retrying', async () => {
      vi.spyOn(ocrService, 'processImage').mockRejectedValueOnce(
        new AppException(AppErrorCode.IMAGE_BLURRY),
      );

      const job = mockJob(
        {
          taskId: 'task-1',
          tempFilePath: '/tmp/ocr_task1_uuid.bin',
          userId: 'user-1',
        },
        0,
        2,
      );

      await expect(processor.process(job)).rejects.toThrowError(
        UnrecoverableError,
      );

      expect(tasksService.markFailed).toHaveBeenCalledWith(
        'task-1',
        AppErrorCode.IMAGE_BLURRY,
        expect.any(Number),
      );
      expect(tempStorage.deleteTempImage).toHaveBeenCalledWith(
        '/tmp/ocr_task1_uuid.bin',
      );
    });

    it('onWorkerFailed marks stalled-out PROCESSING task as FAILED and cleans up temp file', async () => {
      vi.mocked(tasksService.getForUser).mockResolvedValueOnce({
        id: 'task-stalled',
        userId: 'user-1',
        status: TaskStatus.PROCESSING,
      } as any);

      const stalledJob = mockJob(
        {
          taskId: 'task-stalled',
          tempFilePath: '/tmp/ocr_task_stalled.bin',
          userId: 'user-1',
        },
        2, // attemptsMade >= maxAttempts
        2,
      );

      await processor.onWorkerFailed(
        stalledJob,
        new UnrecoverableError('job stalled more than allowable limit'),
      );

      expect(tasksService.markFailed).toHaveBeenCalledWith(
        'task-stalled',
        AppErrorCode.INTERNAL_SERVER_ERROR,
      );
      expect(tempStorage.deleteTempImage).toHaveBeenCalledWith(
        '/tmp/ocr_task_stalled.bin',
      );
    });
  });
});
