import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppErrorCode } from '../../common/constants/error-codes';
import { HttpExceptionFilter } from '../../common/filters/http-exception.filter';
import { TokenBucketRateLimitGuard } from '../../common/guards/token-bucket-rate-limit.guard';
import { signAccessToken } from '../../common/helpers/jwt.helper';
import { TransformInterceptor } from '../../common/interceptors/transform.interceptor';
import { DiagnosticReportRepository } from '../../database/repositories/diagnostic-report.repository';
import { UserPreferenceRepository } from '../../database/repositories/user-preference.repository';
import { MAX_DIAGNOSTIC_REPORT_BYTES } from './diagnostics.constants';
import { DiagnosticsController } from './diagnostics.controller';
import { DiagnosticsService } from './diagnostics.service';

describe('POST /api/v1/diagnostics/reports', () => {
  const endpointPath = '/api/v1/diagnostics/reports';
  const userId = randomUUID();
  const findByUserId = vi.fn();
  const createReport = vi.fn();

  let app: INestApplication;
  let storageDir: string;
  let token: string;

  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', randomUUID());
    storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baseer-diag-int-'));
    token = signAccessToken({ sub: userId, isGuest: true });

    const mod = await Test.createTestingModule({
      controllers: [DiagnosticsController],
      providers: [
        DiagnosticsService,
        {
          provide: DiagnosticReportRepository,
          useValue: { create: createReport },
        },
        {
          provide: UserPreferenceRepository,
          useValue: { findByUserId },
        },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === 'DIAGNOSTICS_STORAGE_DIR' ? storageDir : undefined,
          },
        },
      ],
    })
      .overrideGuard(TokenBucketRateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = mod.createNestApplication();
    app.use(json({ limit: '10mb' }));
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.useGlobalInterceptors(new TransformInterceptor());
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    findByUserId.mockResolvedValue({
      userId,
      diagnosticAnalyticsConsent: true,
    });
    createReport.mockImplementation(async (data) => ({
      id: randomUUID(),
      ...data,
    }));
  });

  afterAll(async () => {
    vi.spyOn(Logger.prototype, 'error').mockRestore();
    if (app) {
      await app.close();
    }
    if (storageDir) {
      await fs.rm(storageDir, { recursive: true, force: true });
    }
    vi.unstubAllEnvs();
  });

  it('returns 401 when JWT is missing', async () => {
    const res = await request(app.getHttpServer())
      .post(endpointPath)
      .send({ appVersion: '1.0.0', report: { ok: true } });

    expect(res.status).toBe(401);
  });

  it('returns 403 ERR_CONSENT_REQUIRED when diagnostics consent is not granted', async () => {
    findByUserId.mockResolvedValue({
      userId,
      diagnosticAnalyticsConsent: false,
    });

    const res = await request(app.getHttpServer())
      .post(endpointPath)
      .set('Authorization', `Bearer ${token}`)
      .send({ appVersion: '1.0.0', report: { event: 'crash' } });

    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe(AppErrorCode.CONSENT_REQUIRED);
  });

  it('returns 400 when report object is empty', async () => {
    const res = await request(app.getHttpServer())
      .post(endpointPath)
      .set('Authorization', `Bearer ${token}`)
      .send({ appVersion: '1.0.0', report: {} });

    expect(res.status).toBe(400);
  });

  it('returns 413 ERR_FILE_TOO_LARGE when payload exceeds 1 MB', async () => {
    const res = await request(app.getHttpServer())
      .post(endpointPath)
      .set('Authorization', `Bearer ${token}`)
      .send({
        appVersion: '1.0.0',
        report: { dump: 'a'.repeat(MAX_DIAGNOSTIC_REPORT_BYTES + 10) },
      });

    expect(res.status).toBe(413);
    expect(res.body.errorCode).toBe(AppErrorCode.FILE_TOO_LARGE);
  });

  it('returns 201 and stores the diagnostic report when valid and consented', async () => {
    const res = await request(app.getHttpServer())
      .post(endpointPath)
      .set('Authorization', `Bearer ${token}`)
      .send({
        appVersion: '1.4.2',
        platform: 'android',
        report: { deviceModel: 'Pixel 7', events: [{ type: 'timeout' }] },
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({
      appVersion: '1.4.2',
    });
    expect(res.body.data.objectKey).toMatch(/^diagnostics\//);
    expect(res.body.data.sizeBytes).toBeGreaterThan(0);

    const diskFile = path.join(storageDir, res.body.data.objectKey);
    const exists = await fs
      .access(diskFile)
      .then(() => true)
      .catch(() => false);
    expect(exists).toBe(true);
  });
});
