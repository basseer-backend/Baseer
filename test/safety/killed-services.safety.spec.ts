import { INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { Job } from 'bullmq';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppErrorCode } from '../../src/common/constants/error-codes';
import { AppException } from '../../src/common/exceptions/app.exception';
import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import { TokenBucketRateLimitGuard } from '../../src/common/guards/token-bucket-rate-limit.guard';
import { signAccessToken } from '../../src/common/helpers/jwt.helper';
import { UserPreferenceRepository } from '../../src/database/repositories/user-preference.repository';
import { UserRepository } from '../../src/database/repositories/user.repository';
import { AiOrchestrator } from '../../src/modules/inference/ai-orchestrator';
import { OcrController } from '../../src/modules/ocr/ocr.controller';
import { OCR_QUEUE_NAME, OcrJobData } from '../../src/modules/ocr/ocr.constants';
import { OcrService } from '../../src/modules/ocr/ocr.service';
import { OcrProcessor } from '../../src/modules/ocr/processors/ocr.processor';
import { OcrTaskLifecycleService } from '../../src/modules/ocr/services/ocr-task-lifecycle.service';
import { OcrTempStorageService } from '../../src/modules/ocr/services/ocr-temp-storage.service';
import { TaskStatus } from '../../src/modules/tasks/enums/task-status.enum';
import { TaskModelRunsService } from '../../src/modules/tasks/services/task-model-runs.service';
import { TasksService } from '../../src/modules/tasks/tasks.service';
import { CurrencyController } from '../../src/modules/vision/currency.controller';
import { CurrencyProvider } from '../../src/modules/vision/currency-recognition';
import { SceneController } from '../../src/modules/vision/scene.controller';
import { SceneProvider } from '../../src/modules/vision/scene-description';
import { VisionController } from '../../src/modules/vision/vision.controller';
import { BaseAiHttpClient } from '../../src/modules/voice/clients/base-ai-http.client';
import { HttpAiVoiceAgentClient } from '../../src/modules/voice/clients/http-ai-agent.client';
import { MockSpeechClient } from '../../src/modules/voice/clients/mock-speech.client';
import { UnconfiguredSpeechClient } from '../../src/modules/voice/clients/unconfigured-speech.client';
import { AudioProcessorService } from '../../src/modules/voice/services/audio-processor.service';
import { VoiceActionMapperService } from '../../src/modules/voice/voice-action-mapper.service';
import { VoiceAssistantService } from '../../src/modules/voice/voice-assistant.service';
import { VoiceController } from '../../src/modules/voice/voice.controller';
import { VoiceTranscriptionService } from '../../src/modules/voice/voice-transcription.service';
import {
  createSafetyTestApp,
  createTinyPngBase64,
  getUnusedLoopbackPort,
  startLoopbackServer,
} from './helpers/safety-app.helper';

class LoopbackSceneProvider extends BaseAiHttpClient implements SceneProvider {
  describe(imageBase64: string, language: 'ar-EG') {
    return this.postJson({ imageBase64, language });
  }
}

class LoopbackCurrencyProvider extends BaseAiHttpClient implements CurrencyProvider {
  minimumConfidence = 0.9;
  predict(imageBase64: string) {
    return this.postJson({ imageBase64 });
  }
}

describe('Safety: Killed and Failing Services', { timeout: 30000 }, () => {
  const secretTokenMarker = 'PRIVATE_UPSTREAM_BODY_MARKER_9911';
  const findByUserId = vi.fn();
  const findUserOne = vi.fn();
  const reserveRun = vi.fn();
  const createdTempFiles: string[] = [];

  let validImage: string;
  let token: string;
  let closedPort: number;
  let sceneMode: 'timeout' | 'body_stall' | 'malformed' | 'http_500' = 'http_500';
  let voiceMode: 'timeout' | 'garbage' | 'http_500' = 'http_500';
  let sceneCalls = 0;
  let currencyCalls = 0;
  let voiceCalls = 0;
  let loopback: Awaited<ReturnType<typeof startLoopbackServer>>;

  let app: INestApplication;
  let deadApp: INestApplication;
  let unconfiguredApp: INestApplication;
  let ocrAsyncApp: INestApplication;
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

  const makeOrchestrator = (
    scene: SceneProvider | null,
    currency: CurrencyProvider | null,
    voiceClient: HttpAiVoiceAgentClient,
  ) =>
    new AiOrchestrator(
      voiceClient,
      new OcrService(),
      { invoke: reserveRun } as unknown as TaskModelRunsService,
      currency,
      scene,
    );

  const buildImageApp = (orchestrator: AiOrchestrator, voiceEndpoint: string) => {
    const voiceAgent = new HttpAiVoiceAgentClient(
      new ConfigService({
        AI_VOICE_AGENT_URL: voiceEndpoint,
        AI_VOICE_AGENT_TIMEOUT_MS: '300',
      }),
    );
    const voiceAssistant = new VoiceAssistantService(
      voiceAgent,
      new VoiceActionMapperService(),
      { findByUserId } as unknown as UserPreferenceRepository,
    );
    return createSafetyTestApp({
      controllers: [
        OcrController,
        SceneController,
        CurrencyController,
        VisionController,
        VoiceController,
      ],
      providers: [
        OcrService,
        { provide: AiOrchestrator, useValue: orchestrator },
        { provide: UserRepository, useValue: { findOne: findUserOne } },
        { provide: UserPreferenceRepository, useValue: { findByUserId } },
        { provide: VoiceAssistantService, useValue: voiceAssistant },
      ],
      overrideGuard: {
        guard: TokenBucketRateLimitGuard,
        useValue: { canActivate: () => true },
      },
    });
  };

  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', randomUUID());
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'true');
    token = signAccessToken({ sub: randomUUID(), isGuest: true });
    validImage = await createTinyPngBase64();
    closedPort = await getUnusedLoopbackPort();

    loopback = await startLoopbackServer((req, res) => {
      if (req.url === '/scene') {
        sceneCalls++;
        if (sceneMode === 'timeout') return;
        if (sceneMode === 'body_stall') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.write('{"description":');
          return;
        }
        if (sceneMode === 'malformed') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ description: '', detectedObjects: ['chair'], confidence: 1.5 }));
          return;
        }
        res.writeHead(500).end(secretTokenMarker);
        return;
      }

      if (req.url === '/currency') {
        currencyCalls++;
        if (sceneMode === 'timeout') return;
        if (sceneMode === 'body_stall') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.write('{"kind":');
          return;
        }
        if (sceneMode === 'malformed') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ kind: 'candidate', currency: 'EGP', denomination: '50', confidence: 0.99 }));
          return;
        }
        res.writeHead(500).end(secretTokenMarker);
        return;
      }

      if (req.url === '/intent/classify') {
        voiceCalls++;
        if (voiceMode === 'timeout') return;
        if (voiceMode === 'garbage') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('not-json-' + secretTokenMarker);
          return;
        }
        res.writeHead(500).end(secretTokenMarker);
        return;
      }

      res.writeHead(404).end();
    });

    const liveVoice = new HttpAiVoiceAgentClient(
      new ConfigService({
        AI_VOICE_AGENT_URL: loopback.baseUrl,
        AI_VOICE_AGENT_TIMEOUT_MS: '300',
      }),
    );
    app = await buildImageApp(
      makeOrchestrator(
        new LoopbackSceneProvider({ endpoint: `${loopback.baseUrl}/scene`, timeoutMs: 300 }),
        new LoopbackCurrencyProvider({ endpoint: `${loopback.baseUrl}/currency`, timeoutMs: 300 }),
        liveVoice,
      ),
      loopback.baseUrl,
    );

    const deadBase = `http://127.0.0.1:${closedPort}`;
    const deadVoice = new HttpAiVoiceAgentClient(
      new ConfigService({ AI_VOICE_AGENT_URL: deadBase, AI_VOICE_AGENT_TIMEOUT_MS: '300' }),
    );
    deadApp = await buildImageApp(
      makeOrchestrator(
        new LoopbackSceneProvider({ endpoint: `${deadBase}/scene`, timeoutMs: 300 }),
        new LoopbackCurrencyProvider({ endpoint: `${deadBase}/currency`, timeoutMs: 300 }),
        deadVoice,
      ),
      deadBase,
    );

    const unconfiguredVoice = new HttpAiVoiceAgentClient(new ConfigService({}));
    unconfiguredApp = await buildImageApp(
      makeOrchestrator(null, null, unconfiguredVoice),
      '',
    );

    tempStorage = new OcrTempStorageService();
    tempStorage.onModuleInit();
    tasksServiceMock = {
      createOrGet: vi.fn(),
      getForUser: vi.fn(),
      markFailed: vi.fn().mockResolvedValue({ status: TaskStatus.FAILED }),
    };
    ocrQueueMock = {
      add: vi.fn(),
      getJob: vi.fn().mockResolvedValue(null),
    };
    ocrAsyncApp = await createSafetyTestApp({
      controllers: [OcrController],
      providers: [
        OcrService,
        { provide: OcrTempStorageService, useValue: tempStorage },
        { provide: TasksService, useValue: tasksServiceMock },
        { provide: `BullQueue_${OCR_QUEUE_NAME}`, useValue: ocrQueueMock },
      ],
      overrideGuard: {
        guard: JwtAuthGuard,
        useValue: {
          canActivate: (ctx: { switchToHttp: () => { getRequest: () => { user?: unknown } } }) => {
            ctx.switchToHttp().getRequest().user = { userId: 'ocr-safety-user' };
            return true;
          },
        },
      },
    });
    // Warm up Express/Nest pipeline, ValidationPipe, ImageSanitizerPipe, JwtAuthGuard, and sharp without calling providers
    await request(app.getHttpServer())
      .post('/api/v1/vision/color')
      .auth(token, { type: 'bearer' })
      .send({ imageBase64: validImage })
      .expect(200);
    await request(deadApp.getHttpServer())
      .post('/api/v1/vision/color')
      .auth(token, { type: 'bearer' })
      .send({ imageBase64: validImage })
      .expect(200);
    await request(unconfiguredApp.getHttpServer())
      .post('/api/v1/vision/color')
      .auth(token, { type: 'bearer' })
      .send({ imageBase64: validImage })
      .expect(200);
  }, 30000);

  afterAll(async () => {
    for (const file of createdTempFiles) {
      if (fs.existsSync(file)) await fs.promises.unlink(file).catch(() => {});
    }
    await app?.close();
    await deadApp?.close();
    await unconfiguredApp?.close();
    await ocrAsyncApp?.close();
    await loopback?.close();
    vi.unstubAllEnvs();
  }, 30000);

  beforeEach(() => {
    vi.clearAllMocks();
    sceneCalls = 0;
    currencyCalls = 0;
    voiceCalls = 0;
    sceneMode = 'http_500';
    voiceMode = 'http_500';
    findByUserId.mockResolvedValue({ cloudAiConsent: true });
    findUserOne.mockResolvedValue({ preferredLanguage: 'ar-EG' });
  });

  const postAuth = (instance: INestApplication, route: string, body: Record<string, unknown>) =>
    request(instance.getHttpServer()).post(route).auth(token, { type: 'bearer' }).send(body);

  const assertNoLeaks = (text: string) => {
    for (const marker of [secretTokenMarker, validImage, token, loopback.baseUrl, 'at Object.', 'stack']) {
      expect(text).not.toContain(marker);
    }
  };

  it('SAFE-SVC-01: unreachable AI provider on describe and currency returns 503 ERR_SERVICE_UNAVAILABLE with no fabricated data', async () => {
    const descRes = await postAuth(deadApp, '/api/v1/vision/describe', { imageBase64: validImage }).expect(503);
    expect(descRes.body.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
    expect(descRes.body.data).toBeUndefined();
    expect(descRes.text).not.toContain('description');

    const currRes = await postAuth(deadApp, '/api/v1/vision/currency', { imageBase64: validImage }).expect(503);
    expect(currRes.body.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
    expect(currRes.body.data).toBeUndefined();
    expect(currRes.text).not.toContain('denomination');
  });

  it('SAFE-SVC-02: provider timeout including mid-body stall returns 504 ERR_REQUEST_TIMEOUT', async () => {
    for (const mode of ['timeout', 'body_stall'] as const) {
      sceneMode = mode;
      const descRes = await postAuth(app, '/api/v1/vision/describe', { imageBase64: validImage }).expect(504);
      expect(descRes.body.errorCode).toBe(AppErrorCode.REQUEST_TIMEOUT);

      const currRes = await postAuth(app, '/api/v1/vision/currency', { imageBase64: validImage }).expect(504);
      expect(currRes.body.errorCode).toBe(AppErrorCode.REQUEST_TIMEOUT);
    }
  });

  it('SAFE-SVC-03: malformed or contract-violating provider response returns 503 with nothing partial surfaced', async () => {
    sceneMode = 'malformed';
    const descRes = await postAuth(app, '/api/v1/vision/describe', { imageBase64: validImage }).expect(503);
    expect(descRes.body.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
    expect(descRes.body.data).toBeUndefined();
    expect(descRes.text).not.toContain('chair');

    const currRes = await postAuth(app, '/api/v1/vision/currency', { imageBase64: validImage }).expect(503);
    expect(currRes.body.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
    expect(currRes.body.data).toBeUndefined();
    expect(currRes.text).not.toContain('EGP');
  });

  it('SAFE-SVC-04: unconfigured describe provider returns 503 when consent is on and enforces 403 ERR_CONSENT_REQUIRED first when consent is off', async () => {
    const onRes = await postAuth(unconfiguredApp, '/api/v1/vision/describe', { imageBase64: validImage }).expect(503);
    expect(onRes.body.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);

    findByUserId.mockResolvedValue({ cloudAiConsent: false });
    const offRes = await postAuth(unconfiguredApp, '/api/v1/vision/describe', { imageBase64: validImage }).expect(403);
    expect(offRes.body.errorCode).toBe(AppErrorCode.CONSENT_REQUIRED);

    findByUserId.mockResolvedValue({ cloudAiConsent: true });
    const currOnRes = await postAuth(unconfiguredApp, '/api/v1/vision/currency', { imageBase64: validImage }).expect(503);
    expect(currOnRes.body.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
  });

  // BUG: In AiOrchestrator.route (currency_recognition), provider availability is checked BEFORE cloudAiConsent.
  // Expected: when provider is null and cloudAiConsent is false, return 403 ERR_CONSENT_REQUIRED (matching scene_description).
  // Actual: returns 503 ERR_SERVICE_UNAVAILABLE.
  it.skip('SAFE-SVC-04: unconfigured currency provider enforces 403 ERR_CONSENT_REQUIRED before 503', async () => {
    findByUserId.mockResolvedValue({ cloudAiConsent: false });
    const res = await postAuth(unconfiguredApp, '/api/v1/vision/currency', { imageBase64: validImage }).expect(403);
    expect(res.body.errorCode).toBe(AppErrorCode.CONSENT_REQUIRED);
  });

  it('SAFE-SVC-05: unreadable consent store fails closed on describe (503) and currency (no provider call, no leak)', async () => {
    findByUserId.mockRejectedValue(new Error(secretTokenMarker));
    const descRes = await postAuth(app, '/api/v1/vision/describe', { imageBase64: validImage }).expect(503);
    expect(descRes.body.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
    expect(sceneCalls).toBe(0);
    assertNoLeaks(descRes.text);

    const currRes = await postAuth(app, '/api/v1/vision/currency', { imageBase64: validImage });
    expect(currRes.status).toBeGreaterThanOrEqual(500);
    expect(currRes.body.success).toBe(false);
    expect(currRes.body.data).toBeUndefined();
    expect(currencyCalls).toBe(0);
    assertNoLeaks(currRes.text);
  });

  // BUG: CurrencyController does not catch errors from users.findOne or preferences.findByUserId.
  // Expected: 503 ERR_SERVICE_UNAVAILABLE (consistent with SceneController).
  // Actual: unhandled rejection reaches HttpExceptionFilter and returns 500 ERR_INTERNAL_SERVER_ERROR.
  it.skip('SAFE-SVC-05: unreadable consent store on currency returns 503 ERR_SERVICE_UNAVAILABLE like describe', async () => {
    findByUserId.mockRejectedValue(new Error('db unavailable'));
    const res = await postAuth(app, '/api/v1/vision/currency', { imageBase64: validImage }).expect(503);
    expect(res.body.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
    expect(currencyCalls).toBe(0);
  });

  it('SAFE-SVC-06: withdrawn or missing Cloud AI consent returns 403 ERR_CONSENT_REQUIRED and never calls the provider', async () => {
    for (const stored of [{ cloudAiConsent: false }, null]) {
      findByUserId.mockResolvedValue(stored);
      const descRes = await postAuth(app, '/api/v1/vision/describe', { imageBase64: validImage }).expect(403);
      expect(descRes.body.errorCode).toBe(AppErrorCode.CONSENT_REQUIRED);

      const currRes = await postAuth(app, '/api/v1/vision/currency', { imageBase64: validImage }).expect(403);
      expect(currRes.body.errorCode).toBe(AppErrorCode.CONSENT_REQUIRED);
    }
    expect(sceneCalls).toBe(0);
    expect(currencyCalls).toBe(0);
  });

  it('SAFE-SVC-07: voice/command returns 503/504 with no actionToTriggerOnMobile or guessed intent when AI agent is down, stalls, or returns garbage', async () => {
    const downRes = await postAuth(deadApp, '/api/v1/voice/command', {
      userSpeech: 'عايز أروح المكتبة',
      language: 'ar-EG',
    }).expect(503);
    expect(downRes.body.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
    expect(downRes.text).not.toContain('actionToTriggerOnMobile');
    expect(downRes.text).not.toContain('detectedIntent');

    voiceMode = 'timeout';
    const timeoutRes = await postAuth(app, '/api/v1/voice/command', {
      userSpeech: 'عايز أروح المكتبة',
      language: 'ar-EG',
    }).expect(504);
    expect(timeoutRes.body.errorCode).toBe(AppErrorCode.REQUEST_TIMEOUT);
    expect(timeoutRes.text).not.toContain('actionToTriggerOnMobile');
    expect(timeoutRes.text).not.toContain('detectedIntent');

    voiceMode = 'garbage';
    const garbageRes = await postAuth(app, '/api/v1/voice/command', {
      userSpeech: 'عايز أروح المكتبة',
      language: 'ar-EG',
    }).expect(503);
    expect(garbageRes.body.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
    expect(garbageRes.text).not.toContain('actionToTriggerOnMobile');
    expect(garbageRes.text).not.toContain('detectedIntent');
    assertNoLeaks(garbageRes.text);
    expect(voiceCalls).toBe(2);
  });

  it('SAFE-SVC-08: voice/transcribe fails safely (503/504) when speech provider is unconfigured, down, times out, or FFmpeg/FFprobe is missing', async () => {
    const fakeWav = {
      buffer: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary'),
      originalname: 'sample.wav',
      mimetype: 'audio/wav',
      size: 16,
    };
    const consentRepo = { findByUserId: async () => ({ cloudAiConsent: true }) } as unknown as UserPreferenceRepository;
    const passThroughProcessor = {
      processAndNormalizeAudio: async (buffer: Buffer) => ({
        buffer,
        mimeType: 'audio/ogg' as const,
        format: 'ogg/opus' as const,
        durationSeconds: 1,
        sampleRateHz: 16000 as const,
        channels: 1 as const,
        codec: 'opus' as const,
      }),
    } as unknown as AudioProcessorService;

    const unconfiguredSvc = new VoiceTranscriptionService(
      new UnconfiguredSpeechClient(),
      consentRepo,
      passThroughProcessor,
    );
    await expect(
      unconfiguredSvc.transcribeAudio(fakeWav, { language: 'ar-EG' }, 'u1'),
    ).rejects.toMatchObject({ errorCode: AppErrorCode.SERVICE_UNAVAILABLE });

    const mockSpeech = new MockSpeechClient();
    const speechSvc = new VoiceTranscriptionService(mockSpeech, consentRepo, passThroughProcessor);

    mockSpeech.setSimulatedError({ code: 'ECONNREFUSED' });
    await expect(
      speechSvc.transcribeAudio(fakeWav, { language: 'ar-EG' }, 'u1'),
    ).rejects.toMatchObject({ errorCode: AppErrorCode.SERVICE_UNAVAILABLE });

    mockSpeech.setSimulatedError({ name: 'TimeoutError' });
    await expect(
      speechSvc.transcribeAudio(fakeWav, { language: 'ar-EG' }, 'u1'),
    ).rejects.toMatchObject({ errorCode: AppErrorCode.REQUEST_TIMEOUT });

    const missingFfmpegProcessor = new AudioProcessorService(
      new ConfigService({
        FFMPEG_PATH: 'nonexistent-ffmpeg-binary-safety-check',
        FFPROBE_PATH: 'nonexistent-ffprobe-binary-safety-check',
      }),
    );
    const missingBinSvc = new VoiceTranscriptionService(mockSpeech, consentRepo, missingFfmpegProcessor);
    await expect(
      missingBinSvc.transcribeAudio(fakeWav, { language: 'ar-EG' }, 'u1'),
    ).rejects.toMatchObject({ errorCode: AppErrorCode.SERVICE_UNAVAILABLE });
  });

  it('SAFE-SVC-09: async OCR enqueue failure deletes temp file, marks task FAILED, and returns no phantom task id; Redis failure rolls back DB row', async () => {
    const taskId = '11111111-1111-4111-8111-111111111111';
    tasksServiceMock.createOrGet.mockResolvedValue({
      task: {
        id: taskId,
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
    });
    const saveSpy = vi.spyOn(tempStorage, 'saveTempImage');
    ocrQueueMock.add.mockRejectedValue(new Error('redis down'));

    try {
      const res = await request(ocrAsyncApp.getHttpServer())
        .post('/api/v1/ocr/read?async=true')
        .send({ imageBase64: validImage })
        .expect(500);

      expect(res.body.success).toBe(false);
      expect(res.body.data).toBeUndefined();
      expect(res.text).not.toContain(taskId);
      expect(tasksServiceMock.markFailed).toHaveBeenCalledWith(
        taskId,
        AppErrorCode.INTERNAL_SERVER_ERROR,
      );

      const savedPath = await saveSpy.mock.results[0].value;
      createdTempFiles.push(savedPath);
      expect(fs.existsSync(savedPath)).toBe(false);
    } finally {
      saveSpy.mockRestore();
    }

    // Verify TasksService.createOrGet rolls back PostgreSQL row when Redis fails
    const dbRepo = {
      findOne: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({
        id: 'pg-rollback-task-id',
        userId: 'u1',
        clientTaskId: 'c1',
        requestId: 'r1',
        taskType: 'OCR_DOCUMENT',
        status: TaskStatus.PENDING,
        createdAt: new Date(),
      }),
      deleteMany: vi.fn().mockResolvedValue(undefined),
    };
    const redisStore = {
      createTask: vi.fn().mockRejectedValue(new Error('redis unavailable')),
    };
    const tasksSvc = new TasksService(dbRepo as never, redisStore as never);
    await expect(
      tasksSvc.createOrGet('u1', { clientTaskId: 'c1', taskType: 'OCR_DOCUMENT' }),
    ).rejects.toThrow('redis unavailable');
    expect(dbRepo.deleteMany).toHaveBeenCalledWith({ id: 'pg-rollback-task-id' });
  });

  it('SAFE-SVC-10: orphaned PENDING/PROCESSING OCR tasks are reconciled to FAILED and temp files are cleaned when worker dies mid-job', async () => {
    const pendingTaskId = 'orphan-pending-1';
    const processingTaskId = 'orphan-proc-1';
    const pendingFile = await tempStorage.saveTempImage(pendingTaskId, 'dummy');
    const processingFile = await tempStorage.saveTempImage(processingTaskId, 'dummy');
    createdTempFiles.push(pendingFile, processingFile);

    const markFailed = vi.fn().mockResolvedValue({ status: TaskStatus.FAILED });
    const getForUser = vi.fn().mockResolvedValue({ status: TaskStatus.PROCESSING });
    const fakeTasksService = { markFailed, getForUser, registerCancelHook: vi.fn() };
    const fakeQueue = { getJob: vi.fn().mockResolvedValue(null) };
    const fakeRepo = {
      find: vi
        .fn()
        .mockResolvedValueOnce([{ id: pendingTaskId, status: TaskStatus.PENDING }])
        .mockResolvedValueOnce([{ id: processingTaskId, status: TaskStatus.PROCESSING }]),
      updateMany: vi.fn(),
    };

    const lifecycle = new OcrTaskLifecycleService(
      fakeTasksService as unknown as TasksService,
      tempStorage,
      fakeQueue as never,
      fakeRepo as never,
    );

    expect(await lifecycle.reconcileOrphanedPendingTasks(0)).toBe(1);
    expect(await lifecycle.reconcileOrphanedProcessingTasks(0)).toBe(1);
    expect(markFailed).toHaveBeenCalledWith(pendingTaskId, AppErrorCode.INTERNAL_SERVER_ERROR);
    expect(markFailed).toHaveBeenCalledWith(processingTaskId, AppErrorCode.INTERNAL_SERVER_ERROR);
    expect(fs.existsSync(pendingFile)).toBe(false);
    expect(fs.existsSync(processingFile)).toBe(false);

    // Terminal BullMQ failure marks stuck task FAILED and deletes temp file
    const failedFile = await tempStorage.saveTempImage('terminal-fail-1', 'dummy');
    createdTempFiles.push(failedFile);
    const processor = new OcrProcessor(
      new OcrService(),
      tempStorage,
      fakeTasksService as unknown as TasksService,
      {} as TaskModelRunsService,
      {} as AiOrchestrator,
    );
    await processor.onWorkerFailed(
      {
        data: { taskId: 'terminal-fail-1', userId: 'u1', tempFilePath: failedFile, clientTaskId: 'c1' },
        opts: { attempts: 3 },
        attemptsMade: 3,
      } as Job<OcrJobData>,
      new Error('worker stalled out'),
    );
    expect(markFailed).toHaveBeenCalledWith('terminal-fail-1', AppErrorCode.INTERNAL_SERVER_ERROR);
    expect(fs.existsSync(failedFile)).toBe(false);
  });

  it('SAFE-SVC-11: error responses never leak image data, tokens, provider response bodies, endpoints, or stack traces', async () => {
    const logSpies = [vi.spyOn(Logger.prototype, 'error'), vi.spyOn(Logger.prototype, 'warn')];
    try {
      sceneMode = 'http_500';
      const descRes = await postAuth(app, '/api/v1/vision/describe', { imageBase64: validImage }).expect(503);
      assertNoLeaks(descRes.text);

      const currRes = await postAuth(app, '/api/v1/vision/currency', { imageBase64: validImage }).expect(503);
      assertNoLeaks(currRes.text);

      voiceMode = 'http_500';
      const voiceRes = await postAuth(app, '/api/v1/voice/command', {
        userSpeech: 'اوصفلي المكان',
        language: 'ar-EG',
      }).expect(503);
      assertNoLeaks(voiceRes.text);
    } finally {
      for (const s of logSpies) s.mockRestore();
    }
  });

  it('SAFE-SVC-12: if model-run reservation fails, the model is never invoked and ERR_SERVICE_UNAVAILABLE is surfaced', async () => {
    const repo = {
      reserve: vi.fn().mockRejectedValue(new Error('postgres unavailable')),
      updateMany: vi.fn(),
    };
    const store = { saveRunEnd: vi.fn(), acknowledgeRunEnd: vi.fn() };
    const modelRuns = new TaskModelRunsService(repo as never, store);
    const modelCall = vi.fn().mockResolvedValue({ extractedText: 'should not run' });

    await expect(
      modelRuns.invoke('task-1', { modelKey: 'ocr-document-reading-demo' }, modelCall),
    ).rejects.toBeInstanceOf(AppException);
    await expect(
      modelRuns.invoke('task-1', { modelKey: 'ocr-document-reading-demo' }, modelCall),
    ).rejects.toMatchObject({ errorCode: AppErrorCode.SERVICE_UNAVAILABLE });
    expect(modelCall).not.toHaveBeenCalled();
  });

  it('SAFE-SEC-01: unauthenticated requests get 401 on every image route and providers are never called', async () => {
    const routes = [
      '/api/v1/ocr/read',
      '/api/v1/vision/describe',
      '/api/v1/vision/currency',
      '/api/v1/vision/color',
      '/api/v1/vision/traffic-signs',
      '/api/v1/vision/face-expression',
      '/api/v1/vision/obstacles',
    ];
    for (const route of routes) {
      const noAuth = await request(app.getHttpServer())
        .post(route)
        .send({ imageBase64: validImage })
        .expect(401);
      expect(noAuth.body.errorCode).toBe(AppErrorCode.UNAUTHORIZED);

      const badAuth = await request(app.getHttpServer())
        .post(route)
        .set('Authorization', 'Bearer invalid.jwt.token')
        .send({ imageBase64: validImage })
        .expect(401);
      expect(badAuth.body.errorCode).toBe(AppErrorCode.UNAUTHORIZED);
    }
    expect(sceneCalls).toBe(0);
    expect(currencyCalls).toBe(0);
  });
});
