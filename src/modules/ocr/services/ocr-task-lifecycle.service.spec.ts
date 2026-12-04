import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OcrTaskLifecycleService } from './ocr-task-lifecycle.service';
import { AppErrorCode } from '../../../common/constants/error-codes';
import { AppException } from '../../../common/exceptions/app.exception';
import { TaskStatus } from '../../tasks/enums/task-status.enum';

describe('OcrTaskLifecycleService', () => {
  let service: OcrTaskLifecycleService;
  let tasksService: any;
  let tempStorage: any;
  let ocrQueue: any;
  let taskExecutionRepo: any;

  beforeEach(() => {
    tasksService = {
      registerCancelHook: vi.fn(),
      markFailed: vi.fn().mockResolvedValue({ status: TaskStatus.FAILED }),
    };

    tempStorage = {
      deleteTempImage: vi.fn().mockResolvedValue(true),
      deleteTempFilesForTask: vi.fn().mockResolvedValue(1),
    };

    ocrQueue = {
      getJob: vi.fn(),
    };

    taskExecutionRepo = {
      find: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ affected: 1 }),
    };

    service = new OcrTaskLifecycleService(
      tasksService,
      tempStorage,
      ocrQueue,
      taskExecutionRepo,
    );
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  it('registers cancel hook for OCR_DOCUMENT on module init', () => {
    service.onModuleInit();
    expect(tasksService.registerCancelHook).toHaveBeenCalledWith(
      'OCR_DOCUMENT',
      expect.any(Function),
    );
  });

  describe('handleTaskCancellation', () => {
    it('removes waiting job from BullMQ and cleans up temporary input file', async () => {
      const mockJob = {
        id: 'task-wait-1',
        data: { tempFilePath: '/tmp/baseer-ocr-temp/ocr_task-wait-1_abc.bin' },
        getState: vi.fn().mockResolvedValue('waiting'),
        remove: vi.fn().mockResolvedValue(undefined),
      };
      ocrQueue.getJob.mockResolvedValueOnce(mockJob);

      await service.handleTaskCancellation('task-wait-1');

      expect(mockJob.remove).toHaveBeenCalledTimes(1);
      expect(tempStorage.deleteTempImage).toHaveBeenCalledWith(
        '/tmp/baseer-ocr-temp/ocr_task-wait-1_abc.bin',
      );
      expect(tempStorage.deleteTempFilesForTask).toHaveBeenCalledWith(
        'task-wait-1',
      );
    });

    it('removes delayed job from BullMQ and cleans up temporary input file', async () => {
      const mockJob = {
        id: 'task-delayed-1',
        data: {
          tempFilePath: '/tmp/baseer-ocr-temp/ocr_task-delayed-1_xyz.bin',
        },
        getState: vi.fn().mockResolvedValue('delayed'),
        remove: vi.fn().mockResolvedValue(undefined),
      };
      ocrQueue.getJob.mockResolvedValueOnce(mockJob);

      await service.handleTaskCancellation('task-delayed-1');

      expect(mockJob.remove).toHaveBeenCalledTimes(1);
      expect(tempStorage.deleteTempImage).toHaveBeenCalledWith(
        '/tmp/baseer-ocr-temp/ocr_task-delayed-1_xyz.bin',
      );
    });

    it('does not remove or unlink temp file while job is active (leaves cooperative cleanup to worker)', async () => {
      const mockJob = {
        id: 'task-active-1',
        data: {
          tempFilePath: '/tmp/baseer-ocr-temp/ocr_task-active-1_xyz.bin',
        },
        getState: vi.fn().mockResolvedValue('active'),
        remove: vi.fn(),
      };
      ocrQueue.getJob.mockResolvedValueOnce(mockJob);

      await service.handleTaskCancellation('task-active-1');

      expect(mockJob.remove).not.toHaveBeenCalled();
      expect(tempStorage.deleteTempImage).not.toHaveBeenCalled();
      expect(tempStorage.deleteTempFilesForTask).not.toHaveBeenCalled();
    });

    it('cleans up temp files even when no BullMQ job exists (e.g., pre-enqueue state)', async () => {
      ocrQueue.getJob.mockResolvedValueOnce(null);

      await service.handleTaskCancellation('task-no-job');

      expect(tempStorage.deleteTempFilesForTask).toHaveBeenCalledWith(
        'task-no-job',
      );
    });
  });

  describe('reconcileOrphanedPendingTasks', () => {
    it('transitions orphaned PENDING tasks without a BullMQ job to FAILED and cleans up temp files', async () => {
      taskExecutionRepo.find.mockResolvedValueOnce([
        { id: 'orphan-1', status: TaskStatus.PENDING },
        { id: 'queued-1', status: TaskStatus.PENDING },
      ]);
      ocrQueue.getJob
        .mockResolvedValueOnce(null) // orphan-1 has no job
        .mockResolvedValueOnce({ id: 'queued-1' }); // queued-1 has a live job

      const count = await service.reconcileOrphanedPendingTasks(60_000);

      expect(count).toBe(1);
      expect(tasksService.markFailed).toHaveBeenCalledWith(
        'orphan-1',
        AppErrorCode.INTERNAL_SERVER_ERROR,
      );
      expect(tasksService.markFailed).toHaveBeenCalledTimes(1);
      expect(tempStorage.deleteTempFilesForTask).toHaveBeenCalledWith(
        'orphan-1',
      );
    });

    it('falls back to updating PostgreSQL metadata when Redis key expired on an orphaned task', async () => {
      taskExecutionRepo.find.mockResolvedValueOnce([
        { id: 'orphan-expired', status: TaskStatus.PENDING },
      ]);
      ocrQueue.getJob.mockResolvedValueOnce(null);
      tasksService.markFailed.mockRejectedValueOnce(
        new AppException(AppErrorCode.NOT_FOUND, 'Expired'),
      );

      const count = await service.reconcileOrphanedPendingTasks(60_000);

      expect(count).toBe(1);
      expect(taskExecutionRepo.updateMany).toHaveBeenCalledWith(
        { id: 'orphan-expired', status: TaskStatus.PENDING },
        expect.objectContaining({
          status: TaskStatus.FAILED,
          errorCode: AppErrorCode.INTERNAL_SERVER_ERROR,
        }),
      );
      expect(tempStorage.deleteTempFilesForTask).toHaveBeenCalledWith(
        'orphan-expired',
      );
    });

    it('preserves PENDING task and temp files when ocrQueue.getJob() rejects', async () => {
      taskExecutionRepo.find.mockResolvedValueOnce([
        { id: 'pending-redis-err', status: TaskStatus.PENDING },
      ]);
      ocrQueue.getJob.mockRejectedValueOnce(new Error('Redis connection lost'));

      const count = await service.reconcileOrphanedPendingTasks(60_000);

      expect(count).toBe(0);
      expect(tasksService.markFailed).not.toHaveBeenCalled();
      expect(taskExecutionRepo.updateMany).not.toHaveBeenCalled();
      expect(tempStorage.deleteTempFilesForTask).not.toHaveBeenCalled();
    });
  });

  describe('reconcileOrphanedProcessingTasks', () => {
    it('fails PROCESSING tasks with no live BullMQ job while preserving active ones', async () => {
      taskExecutionRepo.find.mockResolvedValueOnce([
        { id: 'proc-orphan', status: TaskStatus.PROCESSING },
        { id: 'proc-active', status: TaskStatus.PROCESSING },
      ]);
      ocrQueue.getJob
        .mockResolvedValueOnce(null) // proc-orphan has no job
        .mockResolvedValueOnce({
          id: 'proc-active',
          getState: vi.fn().mockResolvedValue('active'),
        });

      const count = await service.reconcileOrphanedProcessingTasks(60_000);

      expect(count).toBe(1);
      expect(tasksService.markFailed).toHaveBeenCalledWith(
        'proc-orphan',
        AppErrorCode.INTERNAL_SERVER_ERROR,
      );
      expect(tasksService.markFailed).toHaveBeenCalledTimes(1);
    });

    it('preserves PROCESSING task and temp files when ocrQueue.getJob() rejects', async () => {
      taskExecutionRepo.find.mockResolvedValueOnce([
        { id: 'proc-redis-err', status: TaskStatus.PROCESSING },
      ]);
      ocrQueue.getJob.mockRejectedValueOnce(new Error('Redis timeout'));

      const count = await service.reconcileOrphanedProcessingTasks(60_000);

      expect(count).toBe(0);
      expect(tasksService.markFailed).not.toHaveBeenCalled();
      expect(taskExecutionRepo.updateMany).not.toHaveBeenCalled();
      expect(tempStorage.deleteTempFilesForTask).not.toHaveBeenCalled();
    });
  });

  describe('cleanupAbandonedTempFiles', () => {
    it('deletes stale files only when no live BullMQ job references the taskId', async () => {
      tempStorage.extractTaskIdFromFilename = vi.fn((name: string) =>
        name.includes('delayed') ? 'task-delayed' : 'task-abandoned',
      );
      tempStorage.cleanupStaleFiles = vi.fn(
        async (_maxAge: number, canDelete: (f: string) => Promise<boolean>) => {
          const canDeleteDelayed = await canDelete(
            'ocr_task-delayed_111.bin',
          );
          const canDeleteAbandoned = await canDelete(
            'ocr_task-abandoned_222.bin',
          );
          expect(canDeleteDelayed).toBe(false);
          expect(canDeleteAbandoned).toBe(true);
          return canDeleteAbandoned ? 1 : 0;
        },
      );

      ocrQueue.getJob.mockImplementation(async (id: string) => {
        if (id === 'task-delayed') {
          return { getState: vi.fn().mockResolvedValue('delayed') };
        }
        return null;
      });

      const deleted = await service.cleanupAbandonedTempFiles(900_000);
      expect(deleted).toBe(1);
    });

    it('preserves stale temp files when ocrQueue.getJob() rejects during cleanup', async () => {
      const fs = await import('fs');
      const os = await import('os');
      const path = await import('path');
      const isolatedDir = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'baseer-lifecycle-test-'),
      );
      const staleFile = path.join(isolatedDir, 'ocr_task-redis-down_123.bin');
      await fs.promises.writeFile(staleFile, 'temp-image-bytes', 'utf8');

      try {
        tempStorage.extractTaskIdFromFilename = vi
          .fn()
          .mockReturnValue('task-redis-down');
        tempStorage.cleanupStaleFiles = vi.fn(
          async (
            _maxAge: number,
            canDelete: (f: string) => Promise<boolean>,
          ) => {
            const allowed = await canDelete('ocr_task-redis-down_123.bin');
            if (allowed) {
              await fs.promises.unlink(staleFile);
              return 1;
            }
            return 0;
          },
        );
        ocrQueue.getJob.mockRejectedValueOnce(new Error('Redis unavailable'));

        const deleted = await service.cleanupAbandonedTempFiles(900_000);

        expect(deleted).toBe(0);
        expect(fs.existsSync(staleFile)).toBe(true);
      } finally {
        await fs.promises.rm(isolatedDir, { recursive: true, force: true });
      }
    });
  });
});
