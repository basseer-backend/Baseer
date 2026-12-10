import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpExceptionFilter } from '../../common/filters/http-exception.filter';
import { signAccessToken } from '../../common/helpers/jwt.helper';
import { TransformInterceptor } from '../../common/interceptors/transform.interceptor';
import { UserPreferenceRepository } from '../../database/repositories/user-preference.repository';
import { AiOrchestrator } from '../inference/ai-orchestrator';
import { OcrService } from '../ocr/ocr.service';
import { TaskModelRunsService } from '../tasks/services/task-model-runs.service';
import { BaseAiHttpClient } from '../voice/clients/base-ai-http.client';
import { SceneProvider } from './scene-description';
import { SceneController } from './scene.controller';

// The loopback server speaks this test-only protocol.
class FixtureProvider extends BaseAiHttpClient implements SceneProvider {
  describe(imageBase64: string, language: 'ar-EG') {
    return this.postJson({ imageBase64, language });
  }
}

describe('POST /api/v1/vision/describe', () => {
  const path = '/api/v1/vision/describe';
  const userId = randomUUID();
  const scene = { description: 'أمامك كرسي', detectedObjects: ['chair'], confidence: 0.88 };
  const privateError = 'PRIVATE_UPSTREAM_ERROR';
  const findByUserId = vi.fn();
  const reserve = vi.fn();
  let mode: 'success' | 'http' | 'stall' | 'invalid';
  let calls: number;
  let received: { imageBase64: string; language: string };
  let app: INestApplication;
  let unavailable: INestApplication;
  let image: string;
  let token: string;
  let endpoint: string;
  const server = createServer(async (req, res) => {
    calls++;
    let body = '';
    for await (const chunk of req) body += chunk;
    received = JSON.parse(body);
    if (mode === 'stall') {
      res.write('{"description":');
    } else if (mode === 'http') {
      res.writeHead(500).end(privateError);
    } else {
      res.end(JSON.stringify({ ...scene, internal: privateError, confidence: mode === 'invalid' ? 2 : scene.confidence }));
    }
  });

  async function application(provider: SceneProvider | null) {
    const inference = new AiOrchestrator({ classifyIntent: vi.fn() }, new OcrService(),
      { invoke: reserve } as unknown as TaskModelRunsService, null, provider);
    const mod = await Test.createTestingModule({
      controllers: [SceneController],
      providers: [
        { provide: AiOrchestrator, useValue: inference },
        { provide: UserPreferenceRepository, useValue: { findByUserId } },
      ],
    }).compile();
    const instance = mod.createNestApplication();
    instance.setGlobalPrefix('api/v1');
    instance.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    instance.useGlobalFilters(new HttpExceptionFilter());
    instance.useGlobalInterceptors(new TransformInterceptor());
    await instance.init();
    return instance;
  }

  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', randomUUID());
    token = signAccessToken({ sub: userId, isGuest: true });
    image = (await sharp({ create: { width: 12, height: 12, channels: 3, background: 'white' } })
      .png().withMetadata().toBuffer()).toString('base64');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/private-scene`;
    app = await application(new FixtureProvider({ endpoint, timeoutMs: 700 }));
    unavailable = await application(null);
  });

  afterAll(async () => {
    await app?.close();
    await unavailable?.close();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    calls = 0;
    mode = 'success';
    findByUserId.mockReset().mockResolvedValue({ cloudAiConsent: true });
  });
  const post = (instance = app, imageBase64 = image) => request(instance.getHttpServer()).post(path)
    .auth(token, { type: 'bearer' }).send({ imageBase64, cloudAiConsent: true, userId: 'forged' });

  it('uses JWT identity, sends one sanitized image, then honors withdrawal on the same token', async () => {
    const { body } = await post().expect(200);
    expect(body).toEqual({ success: true, statusCode: 200, data: scene, timestamp: expect.any(String) });
    expect(findByUserId).toHaveBeenCalledWith(userId);
    expect(calls).toBe(1);
    expect(Object.keys(received).sort()).toEqual(['imageBase64', 'language']);
    expect(received.language).toBe('ar-EG');
    const metadata = await sharp(Buffer.from(received.imageBase64, 'base64')).metadata();
    expect(metadata.format).toBe('jpeg');
    expect(metadata.exif).toBeUndefined();
    findByUserId.mockResolvedValue({ cloudAiConsent: false });
    expect((await post().expect(403)).body.errorCode).toBe('ERR_CONSENT_REQUIRED');
    expect(calls).toBe(1);
    expect(reserve).not.toHaveBeenCalled();
  });

  it('blocks missing consent, failed reads, unsigned requests and unsupported uploads before transfer', async () => {
    await request(app.getHttpServer()).post(path).send({ imageBase64: image }).expect(401);
    expect((await post(app, Buffer.from('%PDF-fixture').toString('base64')).expect(422)).body.errorCode)
      .toBe('ERR_UNSUPPORTED_IMAGE_FORMAT');
    findByUserId.mockResolvedValue(null);
    expect((await post().expect(403)).body.errorCode).toBe('ERR_CONSENT_REQUIRED');
    findByUserId.mockRejectedValue(new Error(privateError));
    const failed = await post().expect(503);
    expect(failed.body.errorCode).toBe('ERR_SERVICE_UNAVAILABLE');
    expect(failed.text).not.toContain(privateError);
    expect(calls).toBe(0);
  });

  it('checks consent even without a provider', async () => {
    expect((await post(unavailable).expect(503)).body.errorCode).toBe('ERR_SERVICE_UNAVAILABLE');
    findByUserId.mockResolvedValue({ cloudAiConsent: false });
    expect((await post(unavailable).expect(403)).body.errorCode).toBe('ERR_CONSENT_REQUIRED');
    expect(calls).toBe(0);
  });

  it.each(['stall', 'http', 'invalid'] as const)('returns a safe error for %s', async failure => {
    const logs = [vi.spyOn(Logger.prototype, 'error'), vi.spyOn(Logger.prototype, 'warn'),
      vi.spyOn(Logger.prototype, 'log'), vi.spyOn(Logger.prototype, 'debug'), vi.spyOn(Logger.prototype, 'verbose')];
    try {
      mode = failure;
      const response = await post().expect(failure === 'stall' ? 504 : 503);
      expect(response.body.errorCode).toBe(failure === 'stall' ? 'ERR_REQUEST_TIMEOUT' : 'ERR_SERVICE_UNAVAILABLE');
      const exposed = response.text + JSON.stringify(logs.map(log => log.mock.calls));
      for (const marker of [privateError, image, received.imageBase64, endpoint, scene.description]) {
        expect(exposed).not.toContain(marker);
      }
      expect(calls).toBe(1);
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });
});
