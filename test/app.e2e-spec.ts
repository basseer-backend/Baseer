import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import sharp from 'sharp';
import type { Response } from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OCR_QUEUE_NAME } from '../src/modules/ocr/ocr.constants';
import { TaskStatus } from '../src/modules/tasks/enums/task-status.enum';
import {
  appEnvironment,
  migrateDatabase,
  requiredNumber,
  startApp,
  stopApp,
} from './e2e-app';

const base = '/api/v1';
const timestamp = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.+Z$/);
const uuid = expect.stringMatching(/^[a-f0-9-]{36}$/i);

function expectContractError(
  response: Response,
  errorCode: string,
  statusCode: number,
) {
  const fixture = JSON.parse(
    readFileSync(
      join('contracts', 'fixtures', 'error', `${errorCode}.json`),
      'utf8',
    ),
  );

  expect(response.status).toBe(statusCode);
  expect(fixture.statusCode).toBe(statusCode);
  expect(response.body).toEqual({ ...fixture, timestamp });
}

describe('Baseer HTTP API (e2e)', () => {
  const children = new Set<ChildProcess>();
  const taskIds = new Set<string>();
  const upstreamRequests: Array<{ path?: string; body: string }> = [];
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    upstreamRequests.push({ path: req.url, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ intent: 'READ_DOCUMENT', confidence: 0.96 }));
  });

  let redis: Redis | undefined;
  let queue: Queue | undefined;
  let directory: string | undefined;
  let env: NodeJS.ProcessEnv;
  let api: Awaited<ReturnType<typeof startApp>>['api'];
  let imageBase64: string;
  let guestResponse: Response;
  let accessToken: string;

  beforeAll(async () => {
    const connection = {
      host: '127.0.0.1',
      port: requiredNumber('BASEER_E2E_REDIS_PORT', 1, 65535),
      db: requiredNumber('BASEER_E2E_REDIS_DB', 1, 65535),
      password: process.env.BASEER_E2E_REDIS_PASSWORD,
    };
    redis = new Redis({
      ...connection,
      lazyConnect: true,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    await redis.connect();
    expect(await redis.dbsize(), 'E2E Redis database must start empty').toBe(0);
    queue = new Queue(OCR_QUEUE_NAME, { connection });

    directory = await mkdtemp(join(tmpdir(), 'baseer-e2e-'));
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    env = appEnvironment(
      directory,
      connection,
      (upstream.address() as AddressInfo).port,
    );
    await migrateDatabase(directory, env);
    ({ api } = await startApp(directory, env, children));

    const jpeg = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#ffffff' },
    })
      .jpeg()
      .toBuffer();
    imageBase64 = jpeg.toString('base64');
    guestResponse = await api
      .post(`${base}/auth/guest`)
      .send({ preferredLanguage: 'ar-EG' })
      .expect(201);
    accessToken = guestResponse.body.data.tokens.accessToken;
  }, 160_000);

  afterAll(async () => {
    await Promise.all([...children].map(stopApp));
    try {
      if (queue) {
        try {
          await queue.obliterate({ force: true });
          if (taskIds.size) {
            await redis!.del(
              ...[...taskIds].map((id) => `${env.REDIS_KEY_PREFIX}${id}`),
            );
          }
        } finally {
          await queue.close();
        }
      }
    } finally {
      redis?.disconnect();
      if (upstream.listening) {
        const closed = once(upstream, 'close');
        upstream.close();
        await closed;
      }
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it('serves GET /api/v1/health with the standard success envelope', async () => {
    const response = await api.get(`${base}/health`).expect(200);
    expect(response.body).toEqual({
      success: true,
      statusCode: 200,
      data: { status: 'ok', message: 'Baseer API is healthy and operational' },
      timestamp,
    });
  });

  it('serves the documented consent and assistive responses in OpenAPI', async () => {
    const swagger = await api.get('/api-docs-json').expect(200);
    const published = JSON.parse(readFileSync('openapi.json', 'utf8'));
    for (const [path, method, status] of [
      ['/voice/command', 'post', '403'],
      ['/ocr/read', 'post', '202'],
      ['/ocr/read', 'post', '503'],
      ['/vision/obstacles', 'post', '503'],
      ['/navigation/route', 'post', '503'],
      ['/navigation/destinations', 'get', '503'],
    ]) {
      const documented = published.paths[base + path][method].responses[status];
      expect(documented).toBeDefined();
      expect(swagger.body.paths[base + path][method].responses[status]).toEqual(
        documented,
      );
    }
  });

  it('issues guest tokens and authenticates the same guest on a protected route', async () => {
    expect(guestResponse.body).toMatchObject({
      success: true,
      statusCode: 201,
      data: {
        user: { id: uuid, isGuest: true, preferredLanguage: 'ar-EG' },
        tokens: {
          accessToken: expect.any(String),
          refreshToken: expect.any(String),
          tokenType: 'Bearer',
          expiresIn: expect.any(Number),
        },
      },
      timestamp,
    });
    expectContractError(
      await api.get(`${base}/auth/me`),
      'ERR_UNAUTHORIZED',
      401,
    );
    const profile = await api
      .get(`${base}/auth/me`)
      .auth(accessToken, { type: 'bearer' })
      .expect(200);
    expect(profile.body).toEqual({
      success: true,
      statusCode: 200,
      data: guestResponse.body.data.user,
      timestamp,
    });
  });

  it('blocks voice commands with no cloud AI consent before sending anything upstream', async () => {
    const command = { userSpeech: 'Read this document', language: 'en-US' };
    const path = `${base}/voice/command`;
    const before = upstreamRequests.length;

    const denied = await api
      .post(path)
      .auth(accessToken, { type: 'bearer' })
      .send(command);
    expectContractError(denied, 'ERR_CONSENT_REQUIRED', 403);
    expect(upstreamRequests).toHaveLength(before);

    // Positive control: the same HTTP client reaches the local agent once allowed.
    await api
      .put(`${base}/users/me/consents`)
      .auth(accessToken, { type: 'bearer' })
      .send({
        consents: [
          { consentType: 'cloud_ai', accepted: true, policyVersion: '1.0' },
        ],
      })
      .expect(200);
    const allowed = await api
      .post(path)
      .auth(accessToken, { type: 'bearer' })
      .send(command)
      .expect(200);
    expect(allowed.body).toMatchObject({
      success: true,
      statusCode: 200,
      data: { detectedIntent: 'READ_DOCUMENT' },
      timestamp,
    });
    expect(upstreamRequests).toHaveLength(before + 1);
    expect(upstreamRequests[before].path).toBe('/intent/classify');
    expect(JSON.parse(upstreamRequests[before].body)).toEqual({
      text: command.userSpeech,
      language: command.language,
    });
  });

  it('returns the contracted unavailable response from assistive routes with demos disabled', async () => {
    for (const path of [
      '/ocr/read',
      '/ocr/read?async=true',
      '/vision/obstacles',
      '/vision/currency',
    ]) {
      const denied = await api
        .post(base + path)
        .auth(accessToken, { type: 'bearer' })
        .send({ imageBase64 });
      expectContractError(denied, 'ERR_SERVICE_UNAVAILABLE', 503);
    }
    const route = await api.post(`${base}/navigation/route`).send({
      currentQrCode: 'QR_ENTRANCE_01',
      destinationId: 'lab-01',
    });
    expectContractError(route, 'ERR_SERVICE_UNAVAILABLE', 503);
    expectContractError(
      await api.get(`${base}/navigation/destinations`),
      'ERR_SERVICE_UNAVAILABLE',
      503,
    );
  });

  it('polls a previously accepted OCR job as FAILED when the worker runs with demos disabled', async () => {
    await queue!.pause();
    try {
      // Hold the job until the app that accepted it can no longer process it.
      const demo = await startApp(
        directory!,
        { ...env, BASEER_DEMO_RESULTS_ENABLED: 'true' },
        children,
      );
      try {
        const clientTaskId = randomUUID();
        const accepted = await demo.api
          .post(`${base}/ocr/read?async=true`)
          .auth(accessToken, { type: 'bearer' })
          .set('X-Client-Task-Id', clientTaskId)
          .send({ imageBase64 })
          .expect(202);
        const data = accepted.body.data;
        taskIds.add(data.id);
        expect(accepted.body).toMatchObject({
          success: true,
          statusCode: 202,
          timestamp,
          data: {
            id: uuid,
            clientTaskId,
            taskType: 'OCR_DOCUMENT',
            status: TaskStatus.PENDING,
            result: null,
          },
        });
      } finally {
        await stopApp(demo.child);
      }
    } finally {
      await queue!.resume();
    }

    const [id] = taskIds;
    await expect
      .poll(
        async () => {
          const polled = await api
            .get(`${base}/tasks/${id}`)
            .auth(accessToken, { type: 'bearer' })
            .expect(200);
          return polled.body;
        },
        { timeout: 8_000, interval: 100 },
      )
      .toMatchObject({
        success: true,
        statusCode: 200,
        timestamp,
        data: {
          id,
          taskType: 'OCR_DOCUMENT',
          status: TaskStatus.FAILED,
          errorCode: 'ERR_SERVICE_UNAVAILABLE',
          result: null,
          completedAt: timestamp,
        },
      });
  }, 140_000);
});
