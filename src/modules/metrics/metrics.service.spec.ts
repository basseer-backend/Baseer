import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppErrorCode } from '../../common/constants/error-codes';
import {
  bucketForLatency,
  computePercentileBucket,
  emptyBuckets,
  sanitizeErrorCode,
  sanitizeMethod,
  sanitizeRelease,
  sanitizeRouteTemplate,
  sanitizeStatus,
  utcHourBucket,
} from './metrics.constants';
import { MetricsService } from './metrics.service';
import { InMemoryMetricsStore, RedisMetricsStore } from './metrics.store';

describe('MetricsService & aggregation', () => {
  const services: MetricsService[] = [];

  const createService = (
    store: InMemoryMetricsStore | RedisMetricsStore,
    env: Record<string, string> = {},
  ) => {
    const svc = new MetricsService(
      store,
      new ConfigService({
        METRICS_FLUSH_INTERVAL_MS: '60000',
        METRICS_RETENTION_DAYS: '14',
        APP_RELEASE: 'v1.2.3',
        ...env,
      }),
    );
    services.push(svc);
    return svc;
  };

  afterEach(async () => {
    while (services.length > 0) {
      await services.pop()!.onModuleDestroy();
    }
    vi.restoreAllMocks();
  });

  it('sanitizes labels to closed sets / strict patterns and maps unknown values to OTHER', () => {
    expect(sanitizeMethod('post')).toBe('POST');
    expect(sanitizeMethod('PROPFIND')).toBe('OTHER');
    expect(sanitizeRouteTemplate('/api/v1/tasks/:id')).toBe('/api/v1/tasks/:id');
    expect(sanitizeRouteTemplate(undefined)).toBe('UNMATCHED');
    expect(sanitizeRouteTemplate('/api/v1/tasks/123?token=secret')).toBe('OTHER');
    expect(sanitizeRouteTemplate('/api/v1/foo|bar')).toBe('OTHER');
    expect(sanitizeRouteTemplate('/' + 'a'.repeat(150))).toBe('OTHER');
    expect(sanitizeStatus(200)).toBe('200');
    expect(sanitizeStatus(999)).toBe('OTHER');
    expect(sanitizeErrorCode(undefined)).toBe('NONE');
    expect(sanitizeErrorCode(AppErrorCode.UNAUTHORIZED)).toBe('ERR_UNAUTHORIZED');
    expect(sanitizeErrorCode('ERR_ARBITRARY_SECRET')).toBe('OTHER');
    expect(sanitizeRelease('release-1.0_rc1')).toBe('release-1.0_rc1');
    expect(sanitizeRelease('bad release with spaces!')).toBe('unknown');
  });

  it('assigns latency buckets accurately at every boundary and computes upper-bound percentiles', () => {
    expect(bucketForLatency(0)).toBe('50');
    expect(bucketForLatency(50)).toBe('50');
    expect(bucketForLatency(50.1)).toBe('100');
    expect(bucketForLatency(100)).toBe('100');
    expect(bucketForLatency(250)).toBe('250');
    expect(bucketForLatency(500)).toBe('500');
    expect(bucketForLatency(1000)).toBe('1000');
    expect(bucketForLatency(2000)).toBe('2000');
    expect(bucketForLatency(5000)).toBe('5000');
    expect(bucketForLatency(5001)).toBe('inf');

    const buckets = emptyBuckets();
    buckets['50'] = 5;
    buckets['100'] = 5;
    buckets['500'] = 9;
    buckets['1000'] = 1;
    expect(computePercentileBucket(buckets, 20, 0.5)).toBe(100);
    expect(computePercentileBucket(buckets, 20, 0.95)).toBe(500);

    const overflow = emptyBuckets();
    overflow.inf = 1;
    expect(computePercentileBucket(overflow, 1, 0.95)).toBeNull();
  });

  it('enforces the distinct key cap per flush window and increments overflow', async () => {
    const store = new InMemoryMetricsStore();
    const svc = createService(store, { METRICS_MAX_KEYS: '5' });

    for (let i = 0; i < 6; i++) {
      svc.recordHttp({
        method: 'GET',
        routeTemplate: `/api/v1/route-${i}`,
        statusCode: 200,
        durationMs: 10,
      });
    }

    expect(svc.getOverflowCount()).toBeGreaterThan(0);
    const snap = await svc.getSnapshot();
    expect(snap.overflow).toBeGreaterThan(0);
    // Distinct route entries must stay capped below 6
    expect(snap.http.routes.length).toBeLessThan(6);
  });

  it('flushes batches to the store with the configured retention TTL and aggregates across reads', async () => {
    const store = new InMemoryMetricsStore();
    const svc = createService(store, { METRICS_RETENTION_DAYS: '7' });
    const hour = utcHourBucket(new Date());

    svc.recordHttp({
      method: 'POST',
      routeTemplate: '/api/v1/vision/describe',
      statusCode: 503,
      errorCode: AppErrorCode.SERVICE_UNAVAILABLE,
      durationMs: 120,
    });
    svc.recordHttp({
      method: 'POST',
      routeTemplate: '/api/v1/vision/describe',
      statusCode: 200,
      durationMs: 40,
    });
    await svc.flush();

    const stored = store.getBucket(hour);
    expect(stored).toBeDefined();
    expect(stored!.ttlSeconds).toBe(7 * 86_400);

    const snap = await svc.getSnapshot();
    expect(snap.releases).toEqual(['v1.2.3']);
    const route = snap.http.routes.find((r) => r.route === '/api/v1/vision/describe');
    expect(route).toMatchObject({
      method: 'POST',
      requests: 2,
      errors4xx: 0,
      errors5xx: 1,
      byStatus: { '200': 1, '503': 1 },
      byErrorCode: { ERR_SERVICE_UNAVAILABLE: 1 },
    });
    expect(route!.latency.avgMs).toBe(80);
    expect(route!.latency.p50_le_ms).toBe(50);
    expect(route!.latency.p95_le_ms).toBe(250);
  });

  it('swallows store flush errors silently and increments the dropped counter', async () => {
    const store = {
      incrementBatch: vi.fn().mockRejectedValue(new Error('redis down')),
      readHours: vi.fn().mockResolvedValue({}),
    };
    const svc = createService(store as unknown as InMemoryMetricsStore);
    svc.recordHttp({
      method: 'GET',
      routeTemplate: '/api/v1/health',
      statusCode: 200,
      durationMs: 5,
    });

    await expect(svc.flush()).resolves.toBeUndefined();
    expect(svc.getDroppedCount()).toBe(1);
    const snap = await svc.getSnapshot();
    expect(snap.dropped).toBe(1);
  });

  it('throws ERR_SERVICE_UNAVAILABLE when reading hours fails (including partial hour failure)', async () => {
    const store = {
      incrementBatch: vi.fn().mockResolvedValue(undefined),
      readHours: vi.fn().mockRejectedValue(new Error('redis down')),
    };
    const svc = createService(store as unknown as InMemoryMetricsStore);
    await expect(svc.getSnapshot()).rejects.toMatchObject({
      errorCode: AppErrorCode.SERVICE_UNAVAILABLE,
    });
    expect(svc.getDroppedCount()).toBe(0);

    // Partial failure inside RedisMetricsStore: hour 1 succeeds, hour 2 fails -> still rejects
    const evalScript = vi
      .fn()
      .mockResolvedValueOnce(['h|c|v1|GET|/api/v1/health|200|NONE', '5'])
      .mockRejectedValueOnce(new Error('redis timeout on hour 2'));
    const redisStore = new RedisMetricsStore({ evalScript } as never);
    const redisSvc = createService(redisStore);
    await expect(
      redisSvc.getSnapshot({
        from: new Date('2026-12-22T10:00:00Z'),
        to: new Date('2026-12-22T11:00:00Z'),
      }),
    ).rejects.toMatchObject({
      errorCode: AppErrorCode.SERVICE_UNAVAILABLE,
    });
  });

  it('never leaks tokens, user IDs, query strings, IPs, or path IDs into stored keys or snapshots', async () => {
    const store = new InMemoryMetricsStore();
    const svc = createService(store);
    const fakeToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.fake.sig';
    const fakeUser = 'user-secret-9988';
    const fakeQuery = 'secretQuery=abc123';
    const fakeIp = '203.0.113.42';
    const fakePathId = '550e8400-e29b-41d4-a716-446655440000';

    svc.recordHttp({
      method: 'GET',
      routeTemplate: `/api/v1/tasks/${fakePathId}?${fakeQuery}&user=${fakeUser}`,
      statusCode: 401,
      errorCode: fakeToken,
      durationMs: 12,
    });
    svc.recordHttp({
      method: fakeIp,
      routeTemplate: '/api/v1/tasks/:id',
      statusCode: 200,
      durationMs: 15,
    });
    await svc.flush();

    const rawDump = JSON.stringify({
      stored: store.getBucket(utcHourBucket(new Date())),
      snapshot: await svc.getSnapshot(),
    });
    for (const marker of [fakeToken, fakeUser, fakeQuery, fakeIp, fakePathId]) {
      expect(rawDump).not.toContain(marker);
    }
  });

  it('RedisMetricsStore flushes via one Lua HINCRBY+EXPIRE call and reads hashes back', async () => {
    const evalScript = vi
      .fn()
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(['h|c|v1|GET|/api/v1/health|200|NONE', '3']);
    const redisStore = new RedisMetricsStore({ evalScript } as never);

    await redisStore.incrementBatch(
      '2026122212',
      { 'h|c|v1|GET|/api/v1/health|200|NONE': 3 },
      14 * 86_400,
    );
    expect(evalScript).toHaveBeenCalledTimes(1);
    const [script, keys, args] = evalScript.mock.calls[0];
    expect(script).toContain('HINCRBY');
    expect(script).toContain('EXPIRE');
    expect(keys).toEqual(['baseer:metrics:v1:2026122212']);
    expect(args).toEqual([14 * 86_400, 'h|c|v1|GET|/api/v1/health|200|NONE', 3]);

    const read = await redisStore.readHours(['2026122212']);
    expect(read).toEqual({ 'h|c|v1|GET|/api/v1/health|200|NONE': 3 });
  });
});
