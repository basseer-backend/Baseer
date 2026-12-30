import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TokenBucketRateLimitGuard } from '../../common/guards/token-bucket-rate-limit.guard';
import { DiagnosticReport } from '../../database/entities/diagnostic-report.entity';
import { DiagnosticReportRepository } from '../../database/repositories/diagnostic-report.repository';
import { PreferencesModule } from '../preferences/preferences.module';
import { DiagnosticsController } from './diagnostics.controller';
import { DiagnosticsService } from './diagnostics.service';

@Module({
  imports: [TypeOrmModule.forFeature([DiagnosticReport]), PreferencesModule],
  controllers: [DiagnosticsController],
  providers: [
    DiagnosticReportRepository,
    DiagnosticsService,
    TokenBucketRateLimitGuard,
  ],
  exports: [DiagnosticReportRepository, DiagnosticsService],
})
export class DiagnosticsModule {}
