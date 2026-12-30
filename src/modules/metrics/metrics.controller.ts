import {
  Controller,
  Get,
  Header,
  Headers,
  Optional,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import { createHash, timingSafeEqual } from 'node:crypto';
import { AppErrorCode } from '../../common/constants/error-codes';
import { RateLimit } from '../../common/decorators/rate-limit.decorator';
import { AppException } from '../../common/exceptions/app.exception';
import { TokenBucketRateLimitGuard } from '../../common/guards/token-bucket-rate-limit.guard';
import {
  DEFAULT_METRICS_WINDOW_HOURS,
  MetricsSnapshot,
  RELEASE_REGEX,
} from './metrics.constants';
import { MetricsService } from './metrics.service';

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

@ApiExcludeController()
@Controller('internal')
export class MetricsController {
  constructor(
    private readonly metrics: MetricsService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  @Get('metrics')
  @Header('Cache-Control', 'no-store')
  @UseGuards(TokenBucketRateLimitGuard)
  @RateLimit({
    capacity: 10,
    refillRate: 0.5,
    cost: 1,
    keyPrefix: 'internal_metrics',
  })
  async getMetrics(
    @Headers('x-metrics-key') providedKey?: string,
    @Query('from') fromRaw?: string,
    @Query('to') toRaw?: string,
    @Query('release') releaseRaw?: string,
  ): Promise<MetricsSnapshot> {
    const expectedKey = (
      this.configService?.get<string>('METRICS_API_KEY') ??
      process.env.METRICS_API_KEY ??
      ''
    ).trim();

    if (!expectedKey) {
      throw new AppException(AppErrorCode.NOT_FOUND);
    }

    if (typeof providedKey !== 'string' || providedKey.length === 0) {
      throw new AppException(AppErrorCode.UNAUTHORIZED);
    }

    if (!timingSafeEqual(sha256(providedKey), sha256(expectedKey))) {
      throw new AppException(AppErrorCode.UNAUTHORIZED);
    }

    const now = new Date();
    const to = toRaw ? new Date(toRaw) : now;
    if (Number.isNaN(to.getTime())) {
      throw new AppException(AppErrorCode.VALIDATION_FAILED, undefined, [
        'Query parameter "to" must be a valid ISO date string.',
      ]);
    }

    const from = fromRaw
      ? new Date(fromRaw)
      : new Date(to.getTime() - DEFAULT_METRICS_WINDOW_HOURS * 3_600_000);
    if (Number.isNaN(from.getTime())) {
      throw new AppException(AppErrorCode.VALIDATION_FAILED, undefined, [
        'Query parameter "from" must be a valid ISO date string.',
      ]);
    }

    if (from.getTime() >= to.getTime()) {
      throw new AppException(AppErrorCode.VALIDATION_FAILED, undefined, [
        'Query parameter "from" must be earlier than "to".',
      ]);
    }

    const maxWindowMs = this.metrics.getRetentionDays() * 86_400_000;
    if (to.getTime() - from.getTime() > maxWindowMs) {
      throw new AppException(AppErrorCode.VALIDATION_FAILED, undefined, [
        'Requested window exceeds configured retention period.',
      ]);
    }

    let release: string | undefined;
    if (releaseRaw !== undefined && releaseRaw !== '') {
      if (!RELEASE_REGEX.test(releaseRaw)) {
        throw new AppException(AppErrorCode.VALIDATION_FAILED, undefined, [
          'Query parameter "release" contains invalid characters.',
        ]);
      }
      release = releaseRaw;
    }

    return this.metrics.getSnapshot({ from, to, release });
  }
}
