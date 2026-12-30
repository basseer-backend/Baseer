import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppErrorCode } from '../../common/constants/error-codes';
import { AppException } from '../../common/exceptions/app.exception';
import { DiagnosticReportRepository } from '../../database/repositories/diagnostic-report.repository';
import { UserPreferenceRepository } from '../../database/repositories/user-preference.repository';
import {
  DIAGNOSTIC_REPORT_RETENTION_DAYS,
  MAX_DIAGNOSTIC_REPORT_BYTES,
} from './diagnostics.constants';
import { DiagnosticsService } from './diagnostics.service';

describe('DiagnosticsService', () => {
  const userId = randomUUID();
  let storageDir: string;
  let reportsRepo: { create: ReturnType<typeof vi.fn> };
  let preferencesRepo: { findByUserId: ReturnType<typeof vi.fn> };
  let configService: ConfigService;
  let service: DiagnosticsService;

  beforeEach(async () => {
    storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baseer-diag-unit-'));
    reportsRepo = {
      create: vi.fn().mockImplementation(async (data) => ({
        id: randomUUID(),
        ...data,
      })),
    };
    preferencesRepo = {
      findByUserId: vi.fn().mockResolvedValue({
        userId,
        diagnosticAnalyticsConsent: true,
      }),
    };
    configService = {
      get: vi.fn((key: string) =>
        key === 'DIAGNOSTICS_STORAGE_DIR' ? storageDir : undefined,
      ),
    } as unknown as ConfigService;

    service = new DiagnosticsService(
      reportsRepo as unknown as DiagnosticReportRepository,
      preferencesRepo as unknown as UserPreferenceRepository,
      configService,
    );
  });

  afterEach(async () => {
    await fs.rm(storageDir, { recursive: true, force: true });
  });

  it('rejects submission with CONSENT_REQUIRED when diagnostics consent is false', async () => {
    preferencesRepo.findByUserId.mockResolvedValue({
      userId,
      diagnosticAnalyticsConsent: false,
    });

    await expect(
      service.createReport(userId, {
        appVersion: '1.0.0',
        report: { event: 'crash' },
      }),
    ).rejects.toMatchObject({
      errorCode: AppErrorCode.CONSENT_REQUIRED,
    });
    expect(reportsRepo.create).not.toHaveBeenCalled();
  });

  it('rejects submission with SERVICE_UNAVAILABLE when preference lookup fails', async () => {
    preferencesRepo.findByUserId.mockRejectedValue(new Error('db down'));

    await expect(
      service.createReport(userId, {
        appVersion: '1.0.0',
        report: { event: 'crash' },
      }),
    ).rejects.toMatchObject({
      errorCode: AppErrorCode.SERVICE_UNAVAILABLE,
    });
  });

  it('rejects payloads exceeding 1 MB with FILE_TOO_LARGE', async () => {
    const oversized = 'x'.repeat(MAX_DIAGNOSTIC_REPORT_BYTES + 1);

    await expect(
      service.createReport(userId, {
        appVersion: '1.0.0',
        report: { blob: oversized },
      }),
    ).rejects.toMatchObject({
      errorCode: AppErrorCode.FILE_TOO_LARGE,
    });
    expect(reportsRepo.create).not.toHaveBeenCalled();
  });

  it('stores payload on disk, sets 14-day expiry, and persists metadata without userId', async () => {
    const res = await service.createReport(userId, {
      appVersion: ' 1.4.2 ',
      platform: ' android ',
      report: { device: 'Pixel 7', latencyMs: 120 },
    });

    expect(res.appVersion).toBe('1.4.2');
    expect(res.objectKey).toMatch(/^diagnostics\/\d{4}\/\d{2}\/\d{2}\/[0-9a-f-]+\.json$/);
    expect(res.sizeBytes).toBeGreaterThan(0);

    const createdMs = Date.parse(res.createdAt);
    const expiresMs = Date.parse(res.expiresAt);
    expect(expiresMs - createdMs).toBe(
      DIAGNOSTIC_REPORT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );

    const savedArg = reportsRepo.create.mock.calls[0][0];
    expect(savedArg).not.toHaveProperty('userId');

    const storedRaw = await fs.readFile(path.join(storageDir, res.objectKey), 'utf8');
    const stored = JSON.parse(storedRaw);
    expect(stored).toEqual({
      appVersion: '1.4.2',
      platform: 'android',
      report: { device: 'Pixel 7', latencyMs: 120 },
    });
  });

  it('cleans up stored file if database persistence fails', async () => {
    reportsRepo.create.mockRejectedValue(new AppException(AppErrorCode.SERVICE_UNAVAILABLE));

    await expect(
      service.createReport(userId, {
        appVersion: '1.4.2',
        report: { event: 'timeout' },
      }),
    ).rejects.toMatchObject({
      errorCode: AppErrorCode.SERVICE_UNAVAILABLE,
    });

    const entries = await fs.readdir(storageDir, { recursive: true });
    const jsonFiles = entries.filter((entry) => entry.endsWith('.json'));
    expect(jsonFiles).toHaveLength(0);
  });
});
