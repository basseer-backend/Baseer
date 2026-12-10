import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as fs from 'fs';
import request from 'supertest';
import sharp from 'sharp';
import { vi, beforeAll, afterAll } from 'vitest';
import { AppErrorCode } from '../src/common/constants/error-codes';
import { AppException } from '../src/common/exceptions/app.exception';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { TransformInterceptor } from '../src/common/interceptors/transform.interceptor';
import { ImageInputDto } from '../src/common/dto/image-input.dto';
import { ImageSanitizerPipe } from '../src/common/pipes/image-sanitizer.pipe';
import { OcrController } from '../src/modules/ocr/ocr.controller';
import { OCR_QUEUE_NAME } from '../src/modules/ocr/ocr.constants';
import { OcrService } from '../src/modules/ocr/ocr.service';
import { OcrTempStorageService } from '../src/modules/ocr/services/ocr-temp-storage.service';
import { TaskStatus } from '../src/modules/tasks/enums/task-status.enum';
import { TasksService } from '../src/modules/tasks/tasks.service';
import { SceneController } from '../src/modules/vision/scene.controller';
import { AiOrchestrator } from '../src/modules/inference/ai-orchestrator';
import { UserPreferenceRepository } from '../src/database/repositories/user-preference.repository';

describe('Real Request Path - Image Sanitizer Pipe & NestJS HTTP Pipeline', () => {
  beforeAll(() => {
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'true');
  });
  afterAll(() => vi.unstubAllEnvs());

  let app: INestApplication;
  let exifJpegBase64: string;
  let lastOcrBody: ImageInputDto | null = null;
  let lastVisionBody: ImageInputDto | null = null;
  let tempStorage: OcrTempStorageService;
  let tasksServiceMock: {
    createOrGet: ReturnType<typeof vi.fn>;
    getForUser: ReturnType<typeof vi.fn>;
    markFailed: ReturnType<typeof vi.fn>;
  };
  let ocrQueueMock: {
    add: ReturnType<typeof vi.fn>;
    getJob: ReturnType<typeof vi.fn>;
  };
  const createdTempFiles: string[] = [];

  beforeAll(async () => {
    // Generate a valid JPEG with GPS EXIF metadata at test time
    const exifJpegBuffer = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 3,
        background: { r: 220, g: 40, b: 40 },
      },
    })
      .jpeg()
      .withMetadata({
        orientation: 6,
        exif: {
          IFD0: {
            Make: 'Nikon',
            Model: 'D850',
            Software: 'GPS Map Tracker 1.0',
          },
          GPSInfo: {
            GPSVersionID: '2 2 0 0',
            GPSLatitudeRef: 'N',
            GPSLatitude: '30/1 2/1 40/1',
            GPSLongitudeRef: 'E',
            GPSLongitude: '31/1 14/1 10/1',
          },
        },
      })
      .toBuffer();

    expect(exifJpegBuffer.toString('binary').includes('GPS')).toBe(true);
    expect(exifJpegBuffer.toString('binary').includes('Nikon')).toBe(true);
    exifJpegBase64 = exifJpegBuffer.toString('base64');

    // Wrap controller methods preserving all NestJS decorator metadata (HTTP code, routing, pipes, params)
    const origRead = OcrController.prototype.readDocument;
    function wrappedRead(this: OcrController, body: ImageInputDto) {
      lastOcrBody = body;
      return origRead.apply(this, arguments as unknown as Parameters<OcrController['readDocument']>);
    }
    Reflect.getMetadataKeys(origRead).forEach((k) => {
      Reflect.defineMetadata(k, Reflect.getMetadata(k, origRead), wrappedRead);
    });
    OcrController.prototype.readDocument = wrappedRead as typeof origRead;

    const origDescribe = SceneController.prototype.describeScene;
    function wrappedDescribe(this: SceneController, body: ImageInputDto) {
      lastVisionBody = body;
      return origDescribe.apply(this, arguments as unknown as Parameters<SceneController['describeScene']>);
    }
    Reflect.getMetadataKeys(origDescribe).forEach((k) => {
      Reflect.defineMetadata(k, Reflect.getMetadata(k, origDescribe), wrappedDescribe);
    });
    SceneController.prototype.describeScene = wrappedDescribe as typeof origDescribe;

    tempStorage = new OcrTempStorageService();
    tempStorage.onModuleInit();

    tasksServiceMock = {
      createOrGet: vi.fn().mockResolvedValue({
        task: {
          id: '11111111-1111-4111-8111-111111111111',
          clientTaskId: '22222222-2222-4222-8222-222222222222',
          requestId: '33333333-3333-4333-8333-333333333333',
          taskType: 'OCR_DOCUMENT',
          status: TaskStatus.PENDING,
          processingTimeMs: null,
          errorCode: null,
          createdAt: new Date(),
          completedAt: null,
        },
        created: true,
      }),
      getForUser: vi.fn(),
      markFailed: vi.fn().mockResolvedValue({ status: TaskStatus.FAILED }),
    };

    ocrQueueMock = {
      add: vi.fn().mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111' }),
      getJob: vi.fn().mockResolvedValue(null),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [OcrController, SceneController],
      providers: [
        { provide: AiOrchestrator, useValue: { infer: async () => ({ ok: true, result: {} }) } },
        { provide: UserPreferenceRepository, useValue: { findByUserId: async () => ({ cloudAiConsent: true }) } },
        OcrService,
        { provide: OcrTempStorageService, useValue: tempStorage },
        { provide: TasksService, useValue: tasksServiceMock },
        { provide: `BullQueue_${OCR_QUEUE_NAME}`, useValue: ocrQueueMock },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: any) => {
          const req = context.switchToHttp().getRequest();
          req.user = { userId: 'test-user-1' };
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new TransformInterceptor());
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        exceptionFactory: (errors) => {
          const messages = errors.flatMap((err) =>
            err.constraints ? Object.values(err.constraints) : [],
          );
          return new AppException(
            AppErrorCode.VALIDATION_FAILED,
            undefined,
            messages,
          );
        },
      }),
    );

    await app.init();
  });

  afterAll(async () => {
    for (const file of createdTempFiles) {
      if (fs.existsSync(file)) {
        await fs.promises.unlink(file).catch(() => {});
      }
    }
    if (app) {
      await app.close();
    }
  });

  describe('Decorator Wiring Verification', () => {
    it('verifies method-level ImageSanitizerPipe is attached to OcrController.prototype.readDocument', () => {
      const pipes = Reflect.getMetadata('__pipes__', OcrController.prototype.readDocument) ?? [];
      const hasSanitizerPipe = pipes.some(
        (p: unknown) => p instanceof ImageSanitizerPipe || p === ImageSanitizerPipe,
      );
      expect(hasSanitizerPipe).toBe(true);
    });

    it('verifies class-level ImageSanitizerPipe is attached to SceneController', () => {
      const pipes = Reflect.getMetadata('__pipes__', SceneController) ?? [];
      const hasSanitizerPipe = pipes.some(
        (p: unknown) => p instanceof ImageSanitizerPipe || p === ImageSanitizerPipe,
      );
      expect(hasSanitizerPipe).toBe(true);
    });
  });

  it.each(['', '?async=true'])('returns 503 for OCR when demo results are disabled (%s)', async (query) => {
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'false');
    try {
      const response = await request(app.getHttpServer())
        .post('/api/v1/ocr/read' + query)
        .send({ imageBase64: exifJpegBase64 });
      expect(response.status).toBe(503);
      expect(response.body.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
      expect(tasksServiceMock.createOrGet).not.toHaveBeenCalled();
      expect(ocrQueueMock.add).not.toHaveBeenCalled();
    } finally {
      vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'true');
    }
  });

  describe('OCR Sync Route (POST /api/v1/ocr/read) with method-level ImageSanitizerPipe', () => {
    it('valid JPEG with GPS EXIF -> 200 and controller receives sanitized JPEG with GPS stripped', async () => {
      lastOcrBody = null;

      const res = await request(app.getHttpServer())
        .post('/api/v1/ocr/read')
        .send({ imageBase64: exifJpegBase64 });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(lastOcrBody).toBeDefined();
      expect(lastOcrBody?.imageBase64).toBeDefined();

      const receivedBuffer = Buffer.from(lastOcrBody!.imageBase64, 'base64');
      expect(receivedBuffer[0]).toBe(0xff);
      expect(receivedBuffer[1]).toBe(0xd8);
      expect(receivedBuffer[2]).toBe(0xff);

      const receivedRaw = receivedBuffer.toString('binary');
      expect(receivedRaw.includes('GPS')).toBe(false);
      expect(receivedRaw.includes('Nikon')).toBe(false);
      expect(receivedRaw.includes('Exif')).toBe(false);
    });

    it('rejects invalid Base64 and fake trigger strings over HTTP with 400 ERR_VALIDATION_FAILED', async () => {
      for (const payload of ['hello', 'blurry', 'notext', 'valid-image']) {
        const res = await request(app.getHttpServer())
          .post('/api/v1/ocr/read')
          .send({ imageBase64: payload });

        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);
        expect(res.body.errorCode).toBe(AppErrorCode.VALIDATION_FAILED);
      }
    });
  });

  describe('OCR Async Route (POST /api/v1/ocr/read?async=true) with ImageSanitizerPipe', () => {
    it('persists sanitized canonical JPEG (with EXIF/GPS stripped) to OcrTempStorageService and enqueues job', async () => {
      vi.clearAllMocks();
      const saveSpy = vi.spyOn(tempStorage, 'saveTempImage');

      const res = await request(app.getHttpServer())
        .post('/api/v1/ocr/read?async=true')
        .set('X-Client-Task-Id', '22222222-2222-4222-8222-222222222222')
        .send({ imageBase64: exifJpegBase64 });

      expect(res.status).toBe(202);
      expect(res.body.success).toBe(true);
      expect(tasksServiceMock.createOrGet).toHaveBeenCalledTimes(1);
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(ocrQueueMock.add).toHaveBeenCalledTimes(1);

      const savedPath = await saveSpy.mock.results[0].value;
      createdTempFiles.push(savedPath);

      const storedBase64 = await tempStorage.readTempImage(savedPath);
      const storedBuffer = Buffer.from(storedBase64, 'base64');
      expect(storedBuffer[0]).toBe(0xff);
      expect(storedBuffer[1]).toBe(0xd8);
      expect(storedBuffer[2]).toBe(0xff);

      const storedRaw = storedBuffer.toString('binary');
      expect(storedRaw.includes('GPS')).toBe(false);
      expect(storedRaw.includes('Nikon')).toBe(false);
      expect(storedRaw.includes('Exif')).toBe(false);

      saveSpy.mockRestore();
    });

    it('rejects SVG/fake/invalid images before task creation, temp storage, or BullMQ enqueueing', async () => {
      vi.clearAllMocks();
      const saveSpy = vi.spyOn(tempStorage, 'saveTempImage');

      const svgPayload = Buffer.from('<svg><rect/></svg>').toString('base64');
      const svgRes = await request(app.getHttpServer())
        .post('/api/v1/ocr/read?async=true')
        .send({ imageBase64: `data:image/jpeg;base64,${svgPayload}` });

      expect(svgRes.status).toBe(422);
      expect(svgRes.body.errorCode).toBe(AppErrorCode.UNSUPPORTED_IMAGE_FORMAT);
      expect(tasksServiceMock.createOrGet).not.toHaveBeenCalled();
      expect(saveSpy).not.toHaveBeenCalled();
      expect(ocrQueueMock.add).not.toHaveBeenCalled();

      const fakeRes = await request(app.getHttpServer())
        .post('/api/v1/ocr/read?async=true')
        .send({ imageBase64: 'valid-image' });

      expect(fakeRes.status).toBe(400);
      expect(fakeRes.body.errorCode).toBe(AppErrorCode.VALIDATION_FAILED);
      expect(tasksServiceMock.createOrGet).not.toHaveBeenCalled();
      expect(saveSpy).not.toHaveBeenCalled();
      expect(ocrQueueMock.add).not.toHaveBeenCalled();

      saveSpy.mockRestore();
    });
  });

  describe('Vision Route (POST /api/v1/vision/describe) with class-level ImageSanitizerPipe', () => {
    it('valid JPEG with GPS EXIF -> 200 and controller receives sanitized JPEG with GPS stripped', async () => {
      lastVisionBody = null;

      const res = await request(app.getHttpServer())
        .post('/api/v1/vision/describe')
        .send({ imageBase64: exifJpegBase64 });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(lastVisionBody).toBeDefined();
      expect(lastVisionBody?.imageBase64).toBeDefined();

      const receivedBuffer = Buffer.from(lastVisionBody!.imageBase64, 'base64');
      expect(receivedBuffer[0]).toBe(0xff);
      expect(receivedBuffer[1]).toBe(0xd8);
      expect(receivedBuffer[2]).toBe(0xff);

      const receivedRaw = receivedBuffer.toString('binary');
      expect(receivedRaw.includes('GPS')).toBe(false);
      expect(receivedRaw.includes('Nikon')).toBe(false);
      expect(receivedRaw.includes('Exif')).toBe(false);
    });

    it('rejects non-image strings over HTTP with 400 ERR_VALIDATION_FAILED', async () => {
      for (const payload of ['hello', 'blurry', 'notext']) {
        const res = await request(app.getHttpServer())
          .post('/api/v1/vision/describe')
          .send({ imageBase64: payload });

        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);
        expect(res.body.errorCode).toBe(AppErrorCode.VALIDATION_FAILED);
      }
    });
  });
});
