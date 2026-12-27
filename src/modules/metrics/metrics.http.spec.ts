import {
  CanActivate,
  Controller,
  Get,
  INestApplication,
  MiddlewareConsumer,
  Module,
  NestModule,
  NotFoundException,
  Param,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { AppErrorCode } from '../../common/constants/error-codes';
import { AppException } from '../../common/exceptions/app.exception';
import { HttpExceptionFilter } from '../../common/filters/http-exception.filter';
import { TokenBucketRateLimitGuard } from '../../common/guards/token-bucket-rate-limit.guard';
import { TransformInterceptor } from '../../common/interceptors/transform.interceptor';
import { HttpMetricsMiddleware } from './http-metrics.middleware';
import { METRICS_STORE } from './metrics.constants';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';
import { InMemoryMetricsStore } from './metrics.store';

class DenyGuard implements CanActivate {
  canActivate(): boolean {
    throw new AppException(AppErrorCode.UNAUTHORIZED);
  }
}

@Controller('probe')
class ProbeController {
  @Get('ok')
  ok() {
    return { status: 'ok' };
  }

  @Get('items/:id')
  item(@Param('id') id: string) {
    return { id };
  }

  @Get('fail')
  fail() {
    throw new AppException(AppErrorCode.SERVICE_UNAVAILABLE);
  }

  @Get('guarded')
  @UseGuards(DenyGuard)
  guarded() {
    return { secret: true };
  }
}

function buildTestModule(withMetrics: boolean, store: InMemoryMetricsStore, config: ConfigService) {
  @Module({
    controllers: [ProbeController, ...(withMetrics ? [MetricsController] : [])],
    providers: withMetrics
      ? [
          { provide: METRICS_STORE, useValue: store },
          { provide: ConfigService, useValue: config },
          MetricsService,
          HttpMetricsMiddleware,
          TokenBucketRateLimitGuard,
        ]
      : [],
  })
  class TestAppModule implements NestModule {
    configure(consumer: MiddlewareConsumer) {
      if (withMetrics) {
        consumer.apply(HttpMetricsMiddleware).forRoutes('{*path}');
      }
    }
  }
  return TestAppModule;
}

describe('HttpMetricsMiddleware & MetricsController (Nest + supertest)', { timeout: 30000 }, () => {
  const apiKey = `metrics-test-key-${randomUUID()}`;
  const store = new InMemoryMetricsStore();
  let metricsConfig: Record<string, string | undefined>;
  let app: INestApplication;
  let plainApp: INestApplication;
  let metricsService: MetricsService;

  const initApp = async (withMetrics: boolean) => {
    const config = {
      get: (k: string) => metricsConfig[k],
    } as unknown as ConfigService;
    const mod = await Test.createTestingModule({
      imports: [buildTestModule(withMetrics, store, config)],
    }).compile();
    const instance = mod.createNestApplication();
    instance.setGlobalPrefix('api/v1');
    const filter = new HttpExceptionFilter();
    instance.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    instance.useGlobalInterceptors(new TransformInterceptor());
    instance.useGlobalFilters(filter);
    // Match src/main.ts where Swagger UI is mounted at /api-docs outside the api/v1 prefix
    instance.use('/api-docs', (_req: unknown, res: { json: (v: unknown) => void }) => {
      res.json({ docs: true });
    });
    await instance.init();
    // Mount catch-all 404 after app.init() just like src/main.ts
    instance.use((req: unknown, res: unknown) => {
      const r = req as { method: string; url: string };
      filter.catch(new NotFoundException(`Cannot ${r.method} ${r.url}`), {
        switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
      } as never);
    });
    return { instance, mod };
  };

  beforeAll(async () => {
    metricsConfig = {
      METRICS_API_KEY: apiKey,
      METRICS_FLUSH_INTERVAL_MS: '60000',
      METRICS_RETENTION_DAYS: '14',
      APP_RELEASE: 'v2.0.0',
    };
    const withMetrics = await initApp(true);
    app = withMetrics.instance;
    metricsService = withMetrics.mod.get(MetricsService);

    const withoutMetrics = await initApp(false);
    plainApp = withoutMetrics.instance;

    // Warm up both apps (including the internal metrics endpoint)
    await request(app.getHttpServer()).get('/api/v1/probe/ok').expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/internal/metrics')
      .set('X-Metrics-Key', apiKey)
      .expect(200);
    await request(plainApp.getHttpServer()).get('/api/v1/probe/ok').expect(200);
  }, 30000);

  afterAll(async () => {
    TokenBucketRateLimitGuard.resetForTesting();
    await app?.close();
    await plainApp?.close();
  }, 30000);

  beforeEach(() => {
    store.clear();
    TokenBucketRateLimitGuard.resetForTesting();
    metricsConfig.METRICS_API_KEY = apiKey;
  });

  it('records template routes, error codes, guard 401s, unmatched routes, and skips metrics/api-docs', async () => {
    await metricsService.flush();
    store.clear();

    await request(app.getHttpServer()).get('/api/v1/probe/ok').expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/probe/items/550e8400-e29b-41d4-a716-446655440000?token=secret-jwt')
      .set('Authorization', 'Bearer secret-jwt-header')
      .set('X-Forwarded-For', '198.51.100.77')
      .expect(200);
    await request(app.getHttpServer()).get('/api/v1/probe/fail').expect(503);
    await request(app.getHttpServer()).get('/api/v1/probe/guarded').expect(401);
    await request(app.getHttpServer()).get('/api/v1/does-not-exist/abc123').expect(404);
    await request(app.getHttpServer()).get('/api-docs').expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/internal/metrics')
      .set('X-Metrics-Key', apiKey)
      .expect(200);

    await metricsService.flush();
    const snap = await metricsService.getSnapshot();
    const serialized = JSON.stringify(snap);

    // Privacy check
    for (const secret of [
      '550e8400-e29b-41d4-a716-446655440000',
      'secret-jwt',
      '198.51.100.77',
      'does-not-exist',
      'abc123',
      apiKey,
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const byKey = new Map(snap.http.routes.map((r) => [`${r.method} ${r.route}`, r]));
    expect(byKey.get('GET /api/v1/probe/ok')?.requests).toBe(1);
    expect(byKey.get('GET /api/v1/probe/items/:id')?.requests).toBe(1);
    expect(byKey.get('GET /api/v1/probe/fail')?.byErrorCode).toMatchObject({
      ERR_SERVICE_UNAVAILABLE: 1,
    });
    expect(byKey.get('GET /api/v1/probe/guarded')?.byErrorCode).toMatchObject({
      ERR_UNAUTHORIZED: 1,
    });
    expect(byKey.get('GET UNMATCHED')?.byStatus).toMatchObject({ '404': 1 });
    expect(byKey.has('GET /api/v1/internal/metrics')).toBe(false);
    expect(byKey.has('GET /api-docs')).toBe(false);
  });

  it('produces identical response status and payload with and without the middleware', async () => {
    for (const path of ['/api/v1/probe/ok', '/api/v1/probe/items/42', '/api/v1/probe/fail', '/api/v1/probe/guarded']) {
      const a = await request(app.getHttpServer()).get(path);
      const b = await request(plainApp.getHttpServer()).get(path);
      expect(a.status).toBe(b.status);
      expect(a.body.success).toBe(b.body.success);
      expect(a.body.statusCode).toBe(b.body.statusCode);
      expect(a.body.errorCode).toBe(b.body.errorCode);
      expect(a.body.data).toEqual(b.body.data);
      expect(a.body.message).toBe(b.body.message);
    }
  });

  it('protects GET /api/v1/internal/metrics: 404 when unset, 401 when missing/wrong, 200 with Cache-Control: no-store when valid', async () => {
    metricsConfig.METRICS_API_KEY = '';
    const disabled = await request(app.getHttpServer())
      .get('/api/v1/internal/metrics')
      .set('X-Metrics-Key', apiKey)
      .expect(404);
    expect(disabled.body.errorCode).toBe(AppErrorCode.NOT_FOUND);

    metricsConfig.METRICS_API_KEY = apiKey;
    const missing = await request(app.getHttpServer())
      .get('/api/v1/internal/metrics')
      .expect(401);
    expect(missing.body.errorCode).toBe(AppErrorCode.UNAUTHORIZED);

    const wrong = await request(app.getHttpServer())
      .get('/api/v1/internal/metrics')
      .set('X-Metrics-Key', 'wrong-key')
      .expect(401);
    expect(wrong.body.errorCode).toBe(AppErrorCode.UNAUTHORIZED);

    const ok = await request(app.getHttpServer())
      .get('/api/v1/internal/metrics')
      .set('X-Metrics-Key', apiKey)
      .expect(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.body.success).toBe(true);
    expect(ok.body.data.http).toBeDefined();
    expect(ok.body.data.ai).toBeDefined();
  });

  it('validates from/to/release query parameters and rejects windows beyond retention', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/internal/metrics?from=not-a-date')
      .set('X-Metrics-Key', apiKey)
      .expect(400);

    await request(app.getHttpServer())
      .get('/api/v1/internal/metrics?from=2026-12-22T12:00:00Z&to=2026-12-22T11:00:00Z')
      .set('X-Metrics-Key', apiKey)
      .expect(400);

    await request(app.getHttpServer())
      .get('/api/v1/internal/metrics?from=2026-11-01T00:00:00Z&to=2026-12-22T00:00:00Z')
      .set('X-Metrics-Key', apiKey)
      .expect(400);

    await request(app.getHttpServer())
      .get('/api/v1/internal/metrics?release=bad%20release!')
      .set('X-Metrics-Key', apiKey)
      .expect(400);
  });

  it('returns 503 ERR_SERVICE_UNAVAILABLE when store read fails while normal endpoints stay healthy', async () => {
    const readSpy = vi.spyOn(store, 'readHours').mockRejectedValueOnce(new Error('redis down'));
    try {
      const res = await request(app.getHttpServer())
        .get('/api/v1/internal/metrics')
        .set('X-Metrics-Key', apiKey)
        .expect(503);
      expect(res.body.success).toBe(false);
      expect(res.body.errorCode).toBe(AppErrorCode.SERVICE_UNAVAILABLE);
      expect(res.body.data).toBeUndefined();

      // Normal endpoints still behave identically while the metrics store is failing
      const flushSpy = vi.spyOn(store, 'incrementBatch').mockRejectedValueOnce(new Error('redis down'));
      try {
        const ok = await request(app.getHttpServer()).get('/api/v1/probe/ok').expect(200);
        const plain = await request(plainApp.getHttpServer()).get('/api/v1/probe/ok').expect(200);
        expect(ok.body.data).toEqual(plain.body.data);
        expect(ok.body.statusCode).toBe(plain.body.statusCode);
        await metricsService.flush();
      } finally {
        flushSpy.mockRestore();
      }
    } finally {
      readSpy.mockRestore();
    }
  });

  it('registers middleware without LegacyRouteConverter warnings', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn');
    let warnCheckApp: INestApplication | undefined;
    try {
      const cfg = { get: () => undefined } as unknown as ConfigService;
      const mod = await Test.createTestingModule({
        imports: [buildTestModule(true, new InMemoryMetricsStore(), cfg)],
      }).compile();
      warnCheckApp = mod.createNestApplication();
      warnCheckApp.setGlobalPrefix('api/v1');
      await warnCheckApp.init();

      const warnings = warnSpy.mock.calls.map((args) => args.map(String).join(' '));
      expect(warnings.some((w) => w.includes('LegacyRouteConverter'))).toBe(false);
      expect(warnings.some((w) => w.includes('Unsupported route path'))).toBe(false);
    } finally {
      await warnCheckApp?.close();
      warnSpy.mockRestore();
    }
  });

  it('excludes /api/v1/internal/metrics from Swagger/OpenAPI output', () => {
    const doc = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('Test').setVersion('1.0').build(),
    );
    const paths = Object.keys(doc.paths);
    expect(paths.some((p) => p.includes('internal/metrics'))).toBe(false);
  });
});
