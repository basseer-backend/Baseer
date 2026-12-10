import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { HttpStatus } from '@nestjs/common';
import { OcrController } from './ocr.controller';
import { OcrService } from './ocr.service';
import { OcrTempStorageService } from './services/ocr-temp-storage.service';
import { TasksService } from '../tasks/tasks.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { OCR_JOB_NAME, OCR_QUEUE_NAME } from './ocr.constants';
import { TaskStatus } from '../tasks/enums/task-status.enum';
import { AppErrorCode } from '../../common/constants/error-codes';
import { AppException } from '../../common/exceptions/app.exception';

describe('OcrController', () => {
  beforeEach(() => {
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  let controller: OcrController;
  let ocrService: OcrService;
  let tempStorage: OcrTempStorageService;
  let tasksService: TasksService;
  let ocrQueue: any;

  beforeEach(async () => {
    ocrService = new OcrService();
    tempStorage = {
      saveTempImage: vi.fn().mockResolvedValue('/tmp/baseer-ocr-temp/ocr_1_uuid.bin'),
      deleteTempImage: vi.fn().mockResolvedValue(true),
      findTempImageForTask: vi.fn().mockResolvedValue(null),
    } as any;

    tasksService = {
      createOrGet: vi.fn().mockResolvedValue({
        task: {
          id: 'task-uuid-1',
          clientTaskId: 'client-task-1',
          requestId: 'req-1',
          taskType: 'OCR_DOCUMENT',
          status: TaskStatus.PENDING,
          processingTimeMs: null,
          errorCode: null,
          createdAt: new Date(),
          completedAt: null,
        },
        created: true,
      }),
      getForUser: vi.fn().mockResolvedValue({
        id: 'task-existing',
        userId: 'user-1',
        clientTaskId: 'client-task-1',
        requestId: 'req-existing',
        taskType: 'OCR_DOCUMENT',
        status: TaskStatus.PENDING,
        processingTimeMs: null,
        errorCode: null,
        result: null,
        createdAt: new Date().toISOString(),
        completedAt: null,
        expiresAt: Math.floor(Date.now() / 1000) + 7200,
      }),
      markFailed: vi.fn().mockResolvedValue({ status: TaskStatus.FAILED }),
    } as any;

    ocrQueue = {
      add: vi.fn().mockResolvedValue({ id: 'task-uuid-1' }),
      getJob: vi.fn().mockResolvedValue(null),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OcrController],
      providers: [
        { provide: OcrService, useValue: ocrService },
        { provide: OcrTempStorageService, useValue: tempStorage },
        { provide: TasksService, useValue: tasksService },
        { provide: `BullQueue_${OCR_QUEUE_NAME}`, useValue: ocrQueue },
        JwtAuthGuard,
      ],
    }).compile();

    controller = module.get<OcrController>(OcrController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('should have JwtAuthGuard applied at controller class level', () => {
    const guardMetadata: any[] =
      Reflect.getMetadata('__guards__', OcrController) ?? [];
    const guardNames = guardMetadata.map((g: any) =>
      typeof g === 'function' ? g.name : g?.constructor?.name,
    );
    expect(guardNames).toContain('JwtAuthGuard');
  });

  describe('Synchronous Mode (Default)', () => {
    it('returns OCR result synchronously without enqueuing BullMQ job when async is false or omitted', () => {
      const mockRes = { status: vi.fn() } as any;
      const result = controller.readDocument(
        { imageBase64: 'validimage==' },
        undefined,
        undefined,
        'user-1',
        mockRes,
      );

      expect(result).toMatchObject({
        detectedLanguage: 'en',
        extractedText:
          'Panadol Extra 500mg - Take 2 tablets every 8 hours after meals.',
        arabicSimplifiedText:
          'بنادول إكسترا 500 مجم - قرصين كل 8 ساعات بعد الأكل',
        confidence: 0.96,
      });

      expect(mockRes.status).toHaveBeenCalledWith(HttpStatus.OK);
      expect(tasksService.createOrGet).not.toHaveBeenCalled();
      expect(ocrQueue.add).not.toHaveBeenCalled();
      expect(tempStorage.saveTempImage).not.toHaveBeenCalled();
    });

    it('works when called with no optional dependencies (new OcrController())', () => {
      const standalone = new OcrController();
      const result = standalone.readDocument({ imageBase64: 'validimage==' });
      expect(result).toMatchObject({
        detectedLanguage: 'en',
        confidence: 0.96,
      });
    });

    it('throws ERR_IMAGE_BLURRY for blurry trigger synchronously', () => {
      expect(() =>
        controller.readDocument({ imageBase64: 'blurry' }),
      ).toThrowError(
        expect.objectContaining({ errorCode: 'ERR_IMAGE_BLURRY' }),
      );
    });
  });

  describe('Asynchronous Mode (?async=true)', () => {
    const validClientTaskId = '11111111-1111-4111-8111-111111111111';

    it('rejects invalid async query values with ERR_VALIDATION_FAILED', () => {
      expect(() =>
        controller.readDocument(
          { imageBase64: 'validimage==' },
          'banana',
          validClientTaskId,
          'user-1',
        ),
      ).toThrowError(
        expect.objectContaining({ errorCode: AppErrorCode.VALIDATION_FAILED }),
      );
    });

    it('rejects non-UUID X-Client-Task-Id header with ERR_VALIDATION_FAILED', async () => {
      await expect(
        controller.readDocument(
          { imageBase64: 'validimage==' },
          'true',
          'not-a-valid-uuid',
          'user-1',
        ),
      ).rejects.toThrowError(
        expect.objectContaining({ errorCode: AppErrorCode.VALIDATION_FAILED }),
      );
    });

    it('creates task, saves temp image, enqueues BullMQ job, and returns HTTP 202 Accepted', async () => {
      const mockRes = { status: vi.fn() } as any;

      const result = await controller.readDocument(
        { imageBase64: 'validimage==' },
        'true',
        validClientTaskId,
        'user-1',
        mockRes,
      );

      expect(tasksService.createOrGet).toHaveBeenCalledWith('user-1', {
        clientTaskId: validClientTaskId,
        taskType: 'OCR_DOCUMENT',
      });

      expect(tempStorage.saveTempImage).toHaveBeenCalledWith(
        'task-uuid-1',
        'validimage==',
      );

      expect(ocrQueue.add).toHaveBeenCalledWith(
        OCR_JOB_NAME,
        {
          taskId: 'task-uuid-1',
          tempFilePath: '/tmp/baseer-ocr-temp/ocr_1_uuid.bin',
          userId: 'user-1',
          clientTaskId: validClientTaskId,
        },
        expect.objectContaining({
          jobId: 'task-uuid-1',
          attempts: 2,
        }),
      );

      expect(mockRes.status).toHaveBeenCalledWith(HttpStatus.ACCEPTED);
      expect(result).toMatchObject({
        id: 'task-uuid-1',
        clientTaskId: 'client-task-1',
        taskType: 'OCR_DOCUMENT',
        status: TaskStatus.PENDING,
      });
    });

    it('throws ERR_UNAUTHORIZED if async=true is called without authenticated user', async () => {
      await expect(
        controller.readDocument(
          { imageBase64: 'validimage==' },
          'true',
          undefined,
          undefined, // no userId
        ),
      ).rejects.toThrowError(
        expect.objectContaining({ errorCode: AppErrorCode.UNAUTHORIZED }),
      );
    });

    it('handles duplicate submission with same clientTaskId idempotently without re-enqueueing', async () => {
      vi.mocked(tasksService.createOrGet).mockResolvedValueOnce({
        task: {
          id: 'task-existing',
          clientTaskId: 'client-task-1',
          requestId: 'req-existing',
          taskType: 'OCR_DOCUMENT',
          status: TaskStatus.PENDING,
          processingTimeMs: null,
          errorCode: null,
          createdAt: new Date(),
          completedAt: null,
        } as any,
        created: false,
      });

      vi.mocked(ocrQueue.getJob).mockResolvedValueOnce({ id: 'task-existing' } as any);

      const mockRes = { status: vi.fn() } as any;
      const result = await controller.readDocument(
        { imageBase64: 'validimage==' },
        true,
        '22222222-2222-4222-8222-222222222222',
        'user-1',
        mockRes,
      );

      expect(mockRes.status).toHaveBeenCalledWith(HttpStatus.ACCEPTED);
      expect(tempStorage.saveTempImage).not.toHaveBeenCalled();
      expect(ocrQueue.add).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        id: 'task-existing',
        status: TaskStatus.PENDING,
      });
    });

    it('cleans up temp file and marks task FAILED if queue insertion fails', async () => {
      vi.mocked(ocrQueue.add).mockRejectedValueOnce(
        new Error('Redis connection lost during queue add'),
      );

      await expect(
        controller.readDocument(
          { imageBase64: 'validimage==' },
          true,
          '33333333-3333-4333-8333-333333333333',
          'user-1',
        ),
      ).rejects.toThrowError(AppException);

      expect(tempStorage.deleteTempImage).toHaveBeenCalledWith(
        '/tmp/baseer-ocr-temp/ocr_1_uuid.bin',
      );
      expect(tasksService.markFailed).toHaveBeenCalledWith(
        'task-uuid-1',
        AppErrorCode.INTERNAL_SERVER_ERROR,
      );
    });

    it('marks task FAILED if persisting temp image fails', async () => {
      vi.mocked(tempStorage.saveTempImage).mockRejectedValueOnce(
        new Error('ENOSPC: no space left on device'),
      );

      await expect(
        controller.readDocument(
          { imageBase64: 'validimage==' },
          true,
          '44444444-4444-4444-8444-444444444444',
          'user-1',
        ),
      ).rejects.toThrowError(AppException);

      expect(tasksService.markFailed).toHaveBeenCalledWith(
        'task-uuid-1',
        AppErrorCode.INTERNAL_SERVER_ERROR,
      );
      expect(ocrQueue.add).not.toHaveBeenCalled();
    });

    it('returns existing Redis state for already COMPLETED duplicate request without saving temp file or re-enqueuing', async () => {
      vi.mocked(tasksService.createOrGet).mockResolvedValueOnce({
        task: {
          id: 'task-completed-1',
          clientTaskId: 'client-done-1',
          requestId: 'req-done-1',
          taskType: 'OCR_DOCUMENT',
          status: TaskStatus.COMPLETED,
          processingTimeMs: 42,
          errorCode: null,
          createdAt: new Date(),
          completedAt: new Date(),
        } as any,
        created: false,
      });

      vi.mocked(tasksService.getForUser).mockResolvedValueOnce({
        id: 'task-completed-1',
        userId: 'user-1',
        clientTaskId: 'client-done-1',
        requestId: 'req-done-1',
        taskType: 'OCR_DOCUMENT',
        status: TaskStatus.COMPLETED,
        processingTimeMs: 42,
        errorCode: null,
        result: { extractedText: 'Panadol Extra', confidence: 0.96 },
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        expiresAt: Math.floor(Date.now() / 1000) + 7000,
      });

      const mockRes = { status: vi.fn() } as any;
      const result = await controller.readDocument(
        { imageBase64: 'validimage==' },
        true,
        '55555555-5555-4555-8555-555555555555',
        'user-1',
        mockRes,
      );

      expect(mockRes.status).toHaveBeenCalledWith(HttpStatus.ACCEPTED);
      expect(tempStorage.saveTempImage).not.toHaveBeenCalled();
      expect(ocrQueue.add).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        id: 'task-completed-1',
        status: TaskStatus.COMPLETED,
        result: { extractedText: 'Panadol Extra', confidence: 0.96 },
      });
    });

    it('recovers orphaned PENDING task on retry when no BullMQ job exists by reusing existing temp file', async () => {
      vi.mocked(tasksService.createOrGet).mockResolvedValueOnce({
        task: {
          id: 'task-orphan-pending',
          clientTaskId: 'client-orphan-1',
          requestId: 'req-orphan-1',
          taskType: 'OCR_DOCUMENT',
          status: TaskStatus.PENDING,
          processingTimeMs: null,
          errorCode: null,
          createdAt: new Date(),
          completedAt: null,
        } as any,
        created: false,
      });
      vi.mocked(ocrQueue.getJob).mockResolvedValueOnce(null);
      vi.mocked(tempStorage.findTempImageForTask).mockResolvedValueOnce(
        '/tmp/baseer-ocr-temp/ocr_task-orphan-pending_existing.bin',
      );

      const mockRes = { status: vi.fn() } as any;
      await controller.readDocument(
        { imageBase64: 'validimage==' },
        true,
        '66666666-6666-4666-8666-666666666666',
        'user-1',
        mockRes,
      );

      expect(tempStorage.saveTempImage).not.toHaveBeenCalled();
      expect(ocrQueue.add).toHaveBeenCalledWith(
        OCR_JOB_NAME,
        expect.objectContaining({
          taskId: 'task-orphan-pending',
          tempFilePath:
            '/tmp/baseer-ocr-temp/ocr_task-orphan-pending_existing.bin',
        }),
        expect.objectContaining({ jobId: 'task-orphan-pending' }),
      );
      expect(mockRes.status).toHaveBeenCalledWith(HttpStatus.ACCEPTED);
    });
  });
});
