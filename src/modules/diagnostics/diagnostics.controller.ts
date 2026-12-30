import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppErrorCode } from '../../common/constants/error-codes';
import { CurrentUserId } from '../../common/decorators/current-user.decorator';
import { RateLimit } from '../../common/decorators/rate-limit.decorator';
import {
  ApiCreatedEnvelope,
  ApiErrorExamples,
} from '../../common/decorators/swagger.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { TokenBucketRateLimitGuard } from '../../common/guards/token-bucket-rate-limit.guard';
import { DiagnosticsService } from './diagnostics.service';
import { CreateDiagnosticReportDto } from './dto/create-diagnostic-report.dto';
import { DiagnosticReportResponseDto } from './dto/diagnostic-report-response.dto';

@ApiTags('Diagnostics')
@ApiBearerAuth('JWT')
@UseGuards(JwtAuthGuard, TokenBucketRateLimitGuard)
@Controller('diagnostics')
export class DiagnosticsController {
  constructor(private readonly diagnosticsService: DiagnosticsService) {}

  @Post('reports')
  @HttpCode(HttpStatus.CREATED)
  @RateLimit({
    capacity: 5,
    refillRate: 0.1,
    cost: 1,
    keyPrefix: 'diagnostics_report',
  })
  @ApiOperation({
    operationId: 'DiagnosticsController_createReport',
    summary: 'Submit a privacy-safe diagnostic report',
    description:
      'Stores a diagnostic payload after verifying stored diagnostics consent, generates a storage object key, and persists metadata with a 14-day retention window.',
  })
  @ApiCreatedEnvelope(DiagnosticReportResponseDto)
  @ApiErrorExamples(
    AppErrorCode.UNAUTHORIZED,
    AppErrorCode.CONSENT_REQUIRED,
    AppErrorCode.VALIDATION_FAILED,
    AppErrorCode.FILE_TOO_LARGE,
    AppErrorCode.TOO_MANY_REQUESTS,
    AppErrorCode.SERVICE_UNAVAILABLE,
  )
  async createReport(
    @Body() dto: CreateDiagnosticReportDto,
    @CurrentUserId() userId: string,
  ): Promise<DiagnosticReportResponseDto> {
    return this.diagnosticsService.createReport(userId, dto);
  }
}
