import { Inject, Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppErrorCode } from '../../common/constants/error-codes';
import { AppException } from '../../common/exceptions/app.exception';
import {
  AiCapabilityMetrics,
  DEFAULT_METRICS_FLUSH_INTERVAL_MS,
  DEFAULT_METRICS_MAX_KEYS,
  DEFAULT_METRICS_RETENTION_DAYS,
  DEFAULT_METRICS_WINDOW_HOURS,
  HttpRouteMetrics,
  LATENCY_BUCKET_KEYS,
  LatencyBucketKey,
  METRICS_STORE,
  MetricsSnapshot,
  bucketForLatency,
  computeLatencySummary,
  emptyBuckets,
  hourBucketsInWindow,
  sanitizeCapability,
  sanitizeErrorCode,
  sanitizeMethod,
  sanitizeOutcome,
  sanitizeReason,
  sanitizeRelease,
  sanitizeRouteTemplate,
  sanitizeStatus,
  utcHourBucket,
} from './metrics.constants';
import type { MetricsStore } from './metrics.store';

export interface RecordHttpInput {
  method?: string;
  routeTemplate?: string;
  statusCode: number;
  errorCode?: unknown;
  durationMs: number;
}

export interface RecordAiInput {
  capability: string;
  outcome: 'ok' | 'uncertain' | 'error';
  reason?: string;
  code?: string;
  durationMs: number;
}

@Injectable()
export class MetricsService implements OnModuleDestroy {
  private readonly enabled: boolean;
  private readonly flushIntervalMs: number;
  private readonly retentionDays: number;
  private readonly maxKeys: number;
  private readonly release: string;

  private pending = new Map<string, number>();
  private pendingHourBucket = utcHourBucket(new Date());
  private overflowCount = 0;
  private droppedCount = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushing = false;

  constructor(
    @Inject(METRICS_STORE) private readonly store: MetricsStore,
    @Optional() private readonly configService?: ConfigService,
  ) {
    const enabledRaw = this.readConfig('METRICS_ENABLED');
    this.enabled = enabledRaw !== 'false';
    this.flushIntervalMs = this.readPositiveInt(
      'METRICS_FLUSH_INTERVAL_MS',
      DEFAULT_METRICS_FLUSH_INTERVAL_MS,
    );
    this.retentionDays = this.readPositiveInt(
      'METRICS_RETENTION_DAYS',
      DEFAULT_METRICS_RETENTION_DAYS,
    );
    this.maxKeys = this.readPositiveInt(
      'METRICS_MAX_KEYS',
      DEFAULT_METRICS_MAX_KEYS,
    );
    this.release = sanitizeRelease(this.readConfig('APP_RELEASE'));

    if (this.enabled) {
      this.flushTimer = setInterval(() => {
        void this.flush();
      }, this.flushIntervalMs);
      if (this.flushTimer.unref) {
        this.flushTimer.unref();
      }
    }
  }

  getRetentionDays(): number {
    return this.retentionDays;
  }

  getRelease(): string {
    return this.release;
  }

  getDroppedCount(): number {
    return this.droppedCount;
  }

  getOverflowCount(): number {
    return this.overflowCount;
  }

  recordHttp(input: RecordHttpInput): void {
    if (!this.enabled) return;
    try {
      this.rollHourIfNeeded();
      const method = sanitizeMethod(input.method);
      const route = sanitizeRouteTemplate(input.routeTemplate);
      const status = sanitizeStatus(input.statusCode);
      const errorCode = sanitizeErrorCode(input.errorCode);
      const durationMs =
        Number.isFinite(input.durationMs) && input.durationMs >= 0
          ? Math.round(input.durationMs)
          : 0;
      const bucket = bucketForLatency(durationMs);

      this.incrementKey(`h|c|${this.release}|${method}|${route}|${status}|${errorCode}`, 1);
      this.incrementKey(`h|b|${this.release}|${method}|${route}|${bucket}`, 1);
      this.incrementKey(`h|s|${this.release}|${method}|${route}`, durationMs);
    } catch {
      // Metrics recording must never affect request handling.
    }
  }

  recordAi(input: RecordAiInput): void {
    if (!this.enabled) return;
    try {
      this.rollHourIfNeeded();
      const capability = sanitizeCapability(input.capability);
      const outcome = sanitizeOutcome(input.outcome);
      const reason = outcome === 'error' ? sanitizeReason(input.reason) : 'NONE';
      const code = outcome === 'error' ? sanitizeErrorCode(input.code) : 'NONE';
      const durationMs =
        Number.isFinite(input.durationMs) && input.durationMs >= 0
          ? Math.round(input.durationMs)
          : 0;
      const bucket = bucketForLatency(durationMs);

      this.incrementKey(`a|c|${this.release}|${capability}|${outcome}|${reason}|${code}`, 1);
      this.incrementKey(`a|b|${this.release}|${capability}|${bucket}`, 1);
      this.incrementKey(`a|s|${this.release}|${capability}`, durationMs);
    } catch {
      // Metrics recording must never affect inference handling.
    }
  }

  async flush(): Promise<void> {
    if (!this.enabled || this.flushing || this.pending.size === 0) return;
    this.flushing = true;
    const hourBucket = this.pendingHourBucket;
    const batch = Object.fromEntries(this.pending.entries());
    this.pending = new Map<string, number>();
    this.pendingHourBucket = utcHourBucket(new Date());
    const ttlSeconds = this.retentionDays * 86_400;

    try {
      await this.store.incrementBatch(hourBucket, batch, ttlSeconds);
    } catch {
      this.droppedCount += 1;
    } finally {
      this.flushing = false;
    }
  }

  async getSnapshot(options: {
    from?: Date;
    to?: Date;
    release?: string;
  } = {}): Promise<MetricsSnapshot> {
    const now = new Date();
    const to = options.to ?? now;
    const from =
      options.from ??
      new Date(to.getTime() - DEFAULT_METRICS_WINDOW_HOURS * 3_600_000);
    const hours = hourBucketsInWindow(from, to);
    const filterRelease = options.release
      ? sanitizeRelease(options.release)
      : undefined;

    let combined: Record<string, number>;
    try {
      combined = await this.store.readHours(hours);
    } catch {
      throw new AppException(AppErrorCode.SERVICE_UNAVAILABLE);
    }

    if (hours.includes(this.pendingHourBucket)) {
      for (const [key, value] of this.pending.entries()) {
        combined[key] = (combined[key] ?? 0) + value;
      }
    }

    return this.buildSnapshot(combined, { from, to, hours, filterRelease });
  }

  async onModuleDestroy(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    try {
      await this.flush();
    } catch {
      // Best-effort flush on shutdown.
    }
  }

  private rollHourIfNeeded(): void {
    const currentHour = utcHourBucket(new Date());
    if (currentHour !== this.pendingHourBucket) {
      if (this.pending.size > 0 && !this.flushing) {
        void this.flush();
      } else {
        this.pendingHourBucket = currentHour;
      }
    }
  }

  private incrementKey(key: string, delta: number): void {
    const existing = this.pending.get(key);
    if (existing !== undefined) {
      this.pending.set(key, existing + delta);
      return;
    }
    if (this.pending.size >= this.maxKeys) {
      const overflowKey = `m|overflow|${this.release}`;
      this.overflowCount += 1;
      this.pending.set(overflowKey, (this.pending.get(overflowKey) ?? 0) + 1);
      return;
    }
    this.pending.set(key, delta);
  }

  private buildSnapshot(
    totals: Record<string, number>,
    ctx: { from: Date; to: Date; hours: string[]; filterRelease?: string },
  ): MetricsSnapshot {
    const releasesSet = new Set<string>();
    const httpMap = new Map<
      string,
      {
        method: string;
        route: string;
        requests: number;
        errors4xx: number;
        errors5xx: number;
        byStatus: Record<string, number>;
        byErrorCode: Record<string, number>;
        buckets: Record<LatencyBucketKey, number>;
        sumMs: number;
      }
    >();
    const aiMap = new Map<
      string,
      {
        capability: string;
        requests: number;
        ok: number;
        uncertain: number;
        errors: number;
        unconfigured: number;
        byReason: Record<string, number>;
        byCode: Record<string, number>;
        buckets: Record<LatencyBucketKey, number>;
        sumMs: number;
      }
    >();

    let overflow = 0;

    for (const [key, value] of Object.entries(totals)) {
      if (!Number.isFinite(value) || value === 0) continue;
      const parts = key.split('|');
      const kind = parts[0];

      if (kind === 'm' && parts[1] === 'overflow') {
        const rel = parts[2] ?? 'unknown';
        releasesSet.add(rel);
        if (!ctx.filterRelease || ctx.filterRelease === rel) {
          overflow += value;
        }
        continue;
      }

      const rel = parts[2] ?? 'unknown';
      releasesSet.add(rel);
      if (ctx.filterRelease && ctx.filterRelease !== rel) continue;

      if (kind === 'h') {
        const subtype = parts[1];
        const method = parts[3] ?? 'OTHER';
        const route = parts[4] ?? 'OTHER';
        const routeKey = `${method} ${route}`;
        let entry = httpMap.get(routeKey);
        if (!entry) {
          entry = {
            method,
            route,
            requests: 0,
            errors4xx: 0,
            errors5xx: 0,
            byStatus: {},
            byErrorCode: {},
            buckets: emptyBuckets(),
            sumMs: 0,
          };
          httpMap.set(routeKey, entry);
        }
        if (subtype === 'c') {
          const status = parts[5] ?? 'OTHER';
          const errorCode = parts[6] ?? 'NONE';
          entry.requests += value;
          entry.byStatus[status] = (entry.byStatus[status] ?? 0) + value;
          if (status.startsWith('4')) entry.errors4xx += value;
          if (status.startsWith('5')) entry.errors5xx += value;
          if (errorCode !== 'NONE') {
            entry.byErrorCode[errorCode] = (entry.byErrorCode[errorCode] ?? 0) + value;
          }
        } else if (subtype === 'b') {
          const bucket = parts[5] as LatencyBucketKey;
          if ((LATENCY_BUCKET_KEYS as readonly string[]).includes(bucket)) {
            entry.buckets[bucket] = (entry.buckets[bucket] ?? 0) + value;
          }
        } else if (subtype === 's') {
          entry.sumMs += value;
        }
      } else if (kind === 'a') {
        const subtype = parts[1];
        const capability = parts[3] ?? 'OTHER';
        let entry = aiMap.get(capability);
        if (!entry) {
          entry = {
            capability,
            requests: 0,
            ok: 0,
            uncertain: 0,
            errors: 0,
            unconfigured: 0,
            byReason: {},
            byCode: {},
            buckets: emptyBuckets(),
            sumMs: 0,
          };
          aiMap.set(capability, entry);
        }
        if (subtype === 'c') {
          const outcome = parts[4] ?? 'OTHER';
          const reason = parts[5] ?? 'NONE';
          const code = parts[6] ?? 'NONE';
          entry.requests += value;
          if (outcome === 'ok') entry.ok += value;
          else if (outcome === 'uncertain') entry.uncertain += value;
          else if (outcome === 'error') {
            entry.errors += value;
            if (reason === 'unconfigured') entry.unconfigured += value;
            if (reason !== 'NONE') {
              entry.byReason[reason] = (entry.byReason[reason] ?? 0) + value;
            }
            if (code !== 'NONE') {
              entry.byCode[code] = (entry.byCode[code] ?? 0) + value;
            }
          }
        } else if (subtype === 'b') {
          const bucket = parts[4] as LatencyBucketKey;
          if ((LATENCY_BUCKET_KEYS as readonly string[]).includes(bucket)) {
            entry.buckets[bucket] = (entry.buckets[bucket] ?? 0) + value;
          }
        } else if (subtype === 's') {
          entry.sumMs += value;
        }
      }
    }

    const routes: HttpRouteMetrics[] = Array.from(httpMap.values())
      .sort((a, b) => a.route.localeCompare(b.route) || a.method.localeCompare(b.method))
      .map((e) => ({
        method: e.method,
        route: e.route,
        requests: e.requests,
        errors4xx: e.errors4xx,
        errors5xx: e.errors5xx,
        byStatus: e.byStatus,
        byErrorCode: e.byErrorCode,
        latency: computeLatencySummary(e.buckets, e.sumMs, e.requests),
      }));

    const capabilities: AiCapabilityMetrics[] = Array.from(aiMap.values())
      .sort((a, b) => a.capability.localeCompare(b.capability))
      .map((e) => ({
        capability: e.capability,
        requests: e.requests,
        ok: e.ok,
        uncertain: e.uncertain,
        errors: e.errors,
        unconfigured: e.unconfigured,
        byReason: e.byReason,
        byCode: e.byCode,
        latency: computeLatencySummary(e.buckets, e.sumMs, e.requests),
      }));

    return {
      window: {
        from: ctx.from.toISOString(),
        to: ctx.to.toISOString(),
        hours: ctx.hours,
      },
      generatedAt: new Date().toISOString(),
      releases: Array.from(releasesSet).sort(),
      http: { routes },
      ai: { capabilities },
      dropped: this.droppedCount,
      overflow,
    };
  }

  private readConfig(key: string): string | undefined {
    return this.configService?.get<string>(key) ?? process.env[key];
  }

  private readPositiveInt(key: string, fallback: number): number {
    const raw = this.readConfig(key);
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      const parsed = Number(raw.trim());
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
    return fallback;
  }
}
