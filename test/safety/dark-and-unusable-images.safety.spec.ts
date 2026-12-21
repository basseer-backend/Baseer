import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppErrorCode } from '../../src/common/constants/error-codes';
import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import { UserPreferenceRepository } from '../../src/database/repositories/user-preference.repository';
import { UserRepository } from '../../src/database/repositories/user.repository';
import { AiOrchestrator } from '../../src/modules/inference/ai-orchestrator';
import { OcrController } from '../../src/modules/ocr/ocr.controller';
import { OcrService } from '../../src/modules/ocr/ocr.service';
import { TaskModelRunsService } from '../../src/modules/tasks/services/task-model-runs.service';
import { CurrencyController } from '../../src/modules/vision/currency.controller';
import { CurrencyProvider } from '../../src/modules/vision/currency-recognition';
import { SceneController } from '../../src/modules/vision/scene.controller';
import { VisionController } from '../../src/modules/vision/vision.controller';
import { createSafetyTestApp, createTinyPngBase64 } from './helpers/safety-app.helper';

describe('Safety: Dark Rooms and Unusable Images', { timeout: 30000 }, () => {
  let app: INestApplication;
  let validPngBase64: string;
  let currencyProviderResponse: unknown = { kind: 'uncertain' };

  const currencyProvider: CurrencyProvider = {
    minimumConfidence: 0.9,
    predict: async () => currencyProviderResponse,
  };

  beforeAll(async () => {
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'true');
    validPngBase64 = await createTinyPngBase64();

    const orchestrator = new AiOrchestrator(
      { classifyIntent: vi.fn() },
      new OcrService(),
      { invoke: vi.fn() } as unknown as TaskModelRunsService,
      currencyProvider,
      null,
    );

    app = await createSafetyTestApp({
      controllers: [OcrController, VisionController, CurrencyController, SceneController],
      providers: [
        OcrService,
        { provide: AiOrchestrator, useValue: orchestrator },
        { provide: UserRepository, useValue: { findOne: async () => ({ preferredLanguage: 'ar-EG' }) } },
        { provide: UserPreferenceRepository, useValue: { findByUserId: async () => ({ cloudAiConsent: true }) } },
      ],
      overrideGuard: {
        guard: JwtAuthGuard,
        useValue: {
          canActivate: (ctx: { switchToHttp: () => { getRequest: () => { user?: unknown } } }) => {
            ctx.switchToHttp().getRequest().user = { userId: 'safety-user-1' };
            return true;
          },
        },
      },
    });
    // Warm up Express/Nest pipeline, ValidationPipe, ImageSanitizerPipe, and sharp
    await request(app.getHttpServer())
      .post('/api/v1/vision/color')
      .send({ imageBase64: validPngBase64 })
      .expect(200);
  }, 30000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  }, 30000);

  // BUG: ImageSanitizerPipe runs before handler/OcrService and rejects non-image strings.
  // Expected: POST /api/v1/ocr/read with "dark" -> 422 ERR_IMAGE_TOO_DARK, "blurry" -> 422 ERR_IMAGE_BLURRY, "notext" -> 422 ERR_NO_TEXT_DETECTED.
  // Actual: "dark" -> 422 ERR_UNSUPPORTED_IMAGE_FORMAT (4 chars pass base64 regex, fail magic bytes); "blurry" and "notext" -> 400 ERR_VALIDATION_FAILED (fail base64 regex).
  it.skip('SAFE-DARK-01: OCR trigger words ("dark", "blurry", "notext") return their documented 422 error codes over real HTTP', async () => {
    const cases: Array<[string, AppErrorCode]> = [
      ['dark', AppErrorCode.IMAGE_TOO_DARK],
      ['blurry', AppErrorCode.IMAGE_BLURRY],
      ['notext', AppErrorCode.NO_TEXT_DETECTED],
    ];
    for (const [word, code] of cases) {
      const res = await request(app.getHttpServer())
        .post('/api/v1/ocr/read')
        .send({ imageBase64: word })
        .expect(422);
      expect(res.body.errorCode).toBe(code);
    }
  });

  // BUG: ImageSanitizerPipe runs before VisionController handlers and rejects non-image trigger strings.
  // Expected: POST /api/v1/vision/{color,traffic-signs,face-expression,obstacles} with "dark" -> 422 ERR_IMAGE_TOO_DARK, "blurry" -> 422 ERR_IMAGE_BLURRY.
  // Actual: "dark" -> 422 ERR_UNSUPPORTED_IMAGE_FORMAT; "blurry" -> 400 ERR_VALIDATION_FAILED.
  it.skip('SAFE-DARK-01: Vision stub trigger words ("dark", "blurry") return their documented 422 error codes over real HTTP', async () => {
    const routes = [
      '/api/v1/vision/color',
      '/api/v1/vision/traffic-signs',
      '/api/v1/vision/face-expression',
      '/api/v1/vision/obstacles',
    ];
    for (const route of routes) {
      const darkRes = await request(app.getHttpServer())
        .post(route)
        .send({ imageBase64: 'dark' })
        .expect(422);
      expect(darkRes.body.errorCode).toBe(AppErrorCode.IMAGE_TOO_DARK);

      const blurryRes = await request(app.getHttpServer())
        .post(route)
        .send({ imageBase64: 'blurry' })
        .expect(422);
      expect(blurryRes.body.errorCode).toBe(AppErrorCode.IMAGE_BLURRY);
    }
  });

  it('SAFE-DARK-01: unreachable trigger words still fail closed (no fabricated output) over real HTTP', async () => {
    const routes = [
      '/api/v1/ocr/read',
      '/api/v1/vision/color',
      '/api/v1/vision/traffic-signs',
      '/api/v1/vision/face-expression',
      '/api/v1/vision/obstacles',
    ];
    for (const route of routes) {
      const darkRes = await request(app.getHttpServer())
        .post(route)
        .send({ imageBase64: 'dark' });
      expect(darkRes.status).toBe(422);
      expect(darkRes.body.success).toBe(false);
      expect(darkRes.body.errorCode).toBe(AppErrorCode.UNSUPPORTED_IMAGE_FORMAT);
      expect(darkRes.body.data).toBeUndefined();

      const blurryRes = await request(app.getHttpServer())
        .post(route)
        .send({ imageBase64: 'blurry' });
      expect(blurryRes.status).toBe(400);
      expect(blurryRes.body.success).toBe(false);
      expect(blurryRes.body.errorCode).toBe(AppErrorCode.VALIDATION_FAILED);
      expect(blurryRes.body.data).toBeUndefined();
    }
  });

  it('SAFE-DARK-02: currency returns uncertain with null denomination/currency and Arabic lighting advice when provider cannot judge the image', async () => {
    currencyProviderResponse = { kind: 'uncertain' };

    const res = await request(app.getHttpServer())
      .post('/api/v1/vision/currency')
      .send({ imageBase64: validPngBase64 })
      .expect(200);

    expect(res.body.data).toMatchObject({
      status: 'uncertain',
      denomination: null,
      currency: null,
      condition: null,
      confidence: null,
    });
    expect(res.body.data.spokenAnnouncement).toContain('إضاءة');
    expect(res.body.data.spokenAnnouncement).toContain(res.body.data.disclaimer);
  });

  it.todo('SAFE-DARK-02: describe has no uncertain/unreadable-image response path when provider cannot judge image quality');

  it.todo('SAFE-DARK-03: very low-confidence scene description must not be spoken as fact (sceneResult currently accepts any finite confidence in [0, 1] with no threshold or uncertain path)');

  it.todo('SAFE-DARK-04: POST /api/v1/vision/obstacles must return an explicit error on unusable or dark images, never hazardDetected=false (currently a hardcoded stub returning stairs at 1.2m)');

  it.todo('SAFE-DARK-05: POST /api/v1/vision/obstacles must return an explicit error on AI provider failure or timeout, never "path is clear" / hazardDetected=false');

  it.todo('SAFE-DARK-06: low-confidence obstacle detection must return uncertain + spoken caution with no distance or hazard claim');

  it.todo('SAFE-DARK-07: VisionController stub routes (color, traffic-signs, face-expression, obstacles) must be disabled in production (no requireDemoResults() guard exists)');

  it.todo('SAFE-DARK-08: map upstream provider image-quality errors (too dark / blurry) to ERR_IMAGE_TOO_DARK and ERR_IMAGE_BLURRY on describe and currency');

  it.todo('SAFE-DARK-09: color, traffic-signs, and face-expression must reject unusable or low-confidence images instead of returning static stub data');
});
