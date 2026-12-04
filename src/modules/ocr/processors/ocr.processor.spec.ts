import { describe, it, expect, beforeEach, vi } from 'vitest';
import { UnrecoverableError } from 'bullmq';
import { OcrProcessor } from './ocr.processor';
import { OcrService } from '../ocr.service';
import { OcrTempStorageService } from '../services/ocr-temp-storage.service';
import { TasksService } from '../../tasks/tasks.service';
import { TaskStatus } from '../../tasks/enums/task-status.enum';
import { AppErrorCode } from '../../../common/constants/error-codes';
import { AppException } from '../../../common/exceptions/app.exception';

describe('OcrProcessor', () => {
  let processor: OcrProcessor;
  let ocrService: OcrService;
  let tempStorage: OcrTempStorageService;
  let tasksService: TasksService;

  const mockJob = (data: any, attemptsMade = 0, maxAttempts = 2) =>
    ({
      id: 'job-1',
      data,
      attemptsMade,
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
      markCompleted: vi.fn().mockResolvedValue({ status: TaskStatus.COMPLETED }),
      markFailed: vi.fn().mockResolvedValue({ status: TaskStatus.FAILED }),
    } as any;

    processor = new OcrProcessor(ocrService, tempStorage, tasksService);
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
      mockConfig,
    );
    const fakeWorker = { concurrency: 1 };
    (configuredProcessor as any)._worker = fakeWorker;

    configuredProcessor.onApplicationBootstrap();

    expect(fakeWorker.concurrency).toBe(4);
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
        'Transient gateway timeout',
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
