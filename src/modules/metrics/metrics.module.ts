import { Global, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { TokenBucketRateLimitGuard } from '../../common/guards/token-bucket-rate-limit.guard';
import { HttpMetricsMiddleware } from './http-metrics.middleware';
import { METRICS_STORE } from './metrics.constants';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';
import { RedisMetricsStore } from './metrics.store';

@Global()
@Module({
  controllers: [MetricsController],
  providers: [
    RedisMetricsStore,
    { provide: METRICS_STORE, useExisting: RedisMetricsStore },
    MetricsService,
    HttpMetricsMiddleware,
    TokenBucketRateLimitGuard,
  ],
  exports: [MetricsService, METRICS_STORE],
})
export class MetricsModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(HttpMetricsMiddleware).forRoutes('{*path}');
  }
}
