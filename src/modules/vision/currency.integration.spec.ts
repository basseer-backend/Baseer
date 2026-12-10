import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpExceptionFilter } from '../../common/filters/http-exception.filter';
import { TransformInterceptor } from '../../common/interceptors/transform.interceptor';
import { signAccessToken } from '../../common/helpers/jwt.helper';
import { UserRepository } from '../../database/repositories/user.repository';
import { UserPreferenceRepository } from '../../database/repositories/user-preference.repository';
import { AiOrchestrator } from '../inference/ai-orchestrator';
import { OcrService } from '../ocr/ocr.service';
import { TaskModelRunsService } from '../tasks/services/task-model-runs.service';
import { BaseAiHttpClient } from '../voice/clients/base-ai-http.client';
import { CurrencyController } from './currency.controller';
import { CurrencyProvider } from './currency-recognition';

// Test-only normalization boundary; the fixture threshold is not a production policy.
class FixtureProvider extends BaseAiHttpClient implements CurrencyProvider {
  minimumConfidence = 0.9;
  predict(imageBase64: string) { return this.postJson({ imageBase64 }); }
}

describe('POST /api/v1/vision/currency', () => {
  let app: INestApplication;
  let token: string;
  let image: string;
  let language: string;
  let consent: boolean;
  let provider: FixtureProvider;
  let response: unknown;
  let stall: boolean;
  let calls: number;
  let received: Buffer;
  const reserve = vi.fn();
  const path = '/api/v1/vision/currency';
  const candidate = { kind: 'candidate', currency: 'EGP', denomination: 50, confidence: 0.9 };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls++;
    received = Buffer.from(JSON.parse(body).imageBase64, 'base64');
    if (!stall) res.end(JSON.stringify(response));
  });
  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', randomUUID());
    token = signAccessToken({ sub: randomUUID(), isGuest: true });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    provider = new FixtureProvider({ endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/fixture`, timeoutMs: 500 });
    const inference = new AiOrchestrator({ classifyIntent: vi.fn() }, new OcrService(),
      { invoke: reserve } as unknown as TaskModelRunsService, provider);
    const moduleRef = await Test.createTestingModule({
      controllers: [CurrencyController],
      providers: [
        { provide: AiOrchestrator, useValue: inference },
        { provide: UserRepository, useValue: { findOne: async () => ({ preferredLanguage: language }) } },
        { provide: UserPreferenceRepository, useValue: { findByUserId: async () => ({ cloudAiConsent: consent }) } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.init();
    image = (await sharp({ create: { width: 16, height: 16, channels: 3, background: 'white' } }).png().toBuffer()).toString('base64');
  });
  afterAll(async () => {
    await app?.close();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    vi.unstubAllEnvs();
  });
  beforeEach(() => {
    language = 'ar-EG'; consent = true; response = candidate; stall = false; calls = 0; provider.minimumConfidence = 0.9;
  });
  const post = (payload = image) => request(app.getHttpServer()).post(path)
    .auth(token, { type: 'bearer' }).send({ imageBase64: payload });

  it.each(['ar-EG', 'en-US'])('announces the limitation for both outcomes in %s', async locale => {
    language = locale;
    const accepted = (await post().expect(200)).body.data;
    expect(accepted).toMatchObject({ status: 'recognized', denomination: 50, currency: 'EGP', confidence: 0.9 });
    expect(accepted.disclaimer).toContain(locale === 'en-US' ? 'cannot verify' : 'لا تتحقق من أصالتها');
    expect(accepted.spokenAnnouncement).toContain(accepted.disclaimer);
    expect((await sharp(received).metadata()).format).toBe('jpeg');
    response = { ...candidate, confidence: 0.899999 };
    const uncertain = (await post().expect(200)).body.data;
    expect(uncertain).toMatchObject({ status: 'uncertain', denomination: null, currency: null, condition: null,
      confidence: null, disclaimer: accepted.disclaimer });
    expect(uncertain.spokenAnnouncement).toContain(uncertain.disclaimer);
    expect(uncertain.spokenAnnouncement).not.toContain('50');
    expect(calls).toBe(2);
    expect(reserve).not.toHaveBeenCalled();
  });

  it.each([{ kind: 'no_banknote' }, { kind: 'unsupported' }, { kind: 'uncertain' },
    { ...candidate, currency: 'USD' }, { ...candidate, denomination: 1 }])('abstains for %j', async raw => {
    response = raw;
    expect((await post().expect(200)).body.data).toMatchObject({ status: 'uncertain', currency: null, denomination: null });
  });

  it.each([5, 10, 20, 50, 100, 200])('accepts supported EGP denomination %i above the fixture threshold', async denomination => {
    response = { ...candidate, denomination, confidence: 1, condition: 'fake', authenticity: true };
    const data = (await post().expect(200)).body.data;
    expect(data).toMatchObject({ status: 'recognized', denomination, condition: null });
    expect(data).not.toHaveProperty('authenticity');
  });
  it.each([{}, { ...candidate, confidence: 1.1 }, { ...candidate, denomination: '50' }])('rejects an invalid provider response %j', async raw => {
    response = raw;
    expect((await post().expect(503)).body.errorCode).toBe('ERR_SERVICE_UNAVAILABLE');
  });
  it('separates timeouts from uncertain recognition', async () => {
    stall = true;
    expect((await post().expect(504)).body.errorCode).toBe('ERR_REQUEST_TIMEOUT');
  });
  it('checks authentication, upload type and consent before sending the image', async () => {
    await request(app.getHttpServer()).post(path).send({ imageBase64: image }).expect(401);
    expect((await post(Buffer.from('%PDF-1.4 non-image').toString('base64'))).body.errorCode).toBe('ERR_UNSUPPORTED_IMAGE_FORMAT');
    consent = false;
    expect((await post().expect(403)).body.errorCode).toBe('ERR_CONSENT_REQUIRED');
    expect(calls).toBe(0);
  });
  it('requires a configured acceptance policy before any transfer', async () => {
    provider.minimumConfidence = NaN;
    expect((await post().expect(503)).body.errorCode).toBe('ERR_SERVICE_UNAVAILABLE');
    expect(calls).toBe(0);
  });
});
