import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { AppErrorCode } from '../../common/constants/error-codes';
import { AppException } from '../../common/exceptions/app.exception';
import { DiagnosticReportRepository } from '../../database/repositories/diagnostic-report.repository';
import { UserPreferenceRepository } from '../../database/repositories/user-preference.repository';
import {
  DEFAULT_DIAGNOSTICS_STORAGE_DIR,
  DIAGNOSTIC_REPORT_RETENTION_DAYS,
  MAX_DIAGNOSTIC_REPORT_BYTES,
} from './diagnostics.constants';
import { CreateDiagnosticReportDto } from './dto/create-diagnostic-report.dto';
import { DiagnosticReportResponseDto } from './dto/diagnostic-report-response.dto';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

@Injectable()
export class DiagnosticsService {
  constructor(
    private readonly reports: DiagnosticReportRepository,
    private readonly preferences: UserPreferenceRepository,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  /**
   * Validates diagnostics consent, stores the serialized report payload,
   * and records privacy-safe metadata with a 14-day retention window.
   */
  async createReport(
    userId: string,
    dto: CreateDiagnosticReportDto,
  ): Promise<DiagnosticReportResponseDto> {
    const preference = await this.preferences.findByUserId(userId).catch(() => {
      throw new AppException(AppErrorCode.SERVICE_UNAVAILABLE);
    });

    if (preference?.diagnosticAnalyticsConsent !== true) {
      throw new AppException(AppErrorCode.CONSENT_REQUIRED);
    }

    const appVersion = dto.appVersion.trim();
    if (!appVersion) {
      throw new AppException(AppErrorCode.VALIDATION_FAILED);
    }

    const payload = {
      appVersion,
      ...(dto.platform ? { platform: dto.platform.trim() } : {}),
      report: dto.report,
    };

    const serialized = Buffer.from(JSON.stringify(payload), 'utf8');
    const sizeBytes = serialized.byteLength;

    if (sizeBytes <= 0) {
      throw new AppException(AppErrorCode.VALIDATION_FAILED);
    }
    if (sizeBytes > MAX_DIAGNOSTIC_REPORT_BYTES) {
      throw new AppException(AppErrorCode.FILE_TOO_LARGE);
    }

    const createdAt = new Date();
    const expiresAt = new Date(
      createdAt.getTime() + DIAGNOSTIC_REPORT_RETENTION_DAYS * MS_PER_DAY,
    );

    const objectKey = this.buildObjectKey(createdAt);
    const filePath = this.resolveStoragePath(objectKey);

    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, serialized);

    try {
      const saved = await this.reports.create({
        objectKey,
        appVersion,
        sizeBytes,
        createdAt,
        expiresAt,
      });

      return {
        id: saved.id,
        objectKey: saved.objectKey,
        appVersion: saved.appVersion,
        sizeBytes: saved.sizeBytes,
        createdAt: saved.createdAt.toISOString(),
        expiresAt: saved.expiresAt.toISOString(),
      };
    } catch (error) {
      await fs.unlink(filePath).catch(() => undefined);
      throw error;
    }
  }

  private buildObjectKey(date: Date): string {
    const yyyy = date.getUTCFullYear();
    const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(date.getUTCDate()).padStart(2, '0');
    return `diagnostics/${yyyy}/${mm}/${dd}/${randomUUID()}.json`;
  }

  private resolveStoragePath(objectKey: string): string {
    const configuredDir =
      this.configService?.get<string>('DIAGNOSTICS_STORAGE_DIR') ??
      process.env.DIAGNOSTICS_STORAGE_DIR ??
      DEFAULT_DIAGNOSTICS_STORAGE_DIR;
    const baseDir = path.resolve(configuredDir);
    const targetPath = path.resolve(baseDir, objectKey);
    if (!targetPath.startsWith(baseDir + path.sep)) {
      throw new AppException(AppErrorCode.BAD_REQUEST);
    }
    return targetPath;
  }
}
