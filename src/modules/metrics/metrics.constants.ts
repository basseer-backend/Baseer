import { AppErrorCode } from '../../common/constants/error-codes';

export const METRICS_STORE = Symbol('METRICS_STORE');
export const METRICS_KEY_PREFIX = 'baseer:metrics:v1:';
export const DEFAULT_METRICS_FLUSH_INTERVAL_MS = 10_000;
export const DEFAULT_METRICS_RETENTION_DAYS = 14;
export const DEFAULT_METRICS_MAX_KEYS = 2_000;
export const DEFAULT_METRICS_WINDOW_HOURS = 24;
export const DEFAULT_METRICS_MIN_SAMPLES = 30;
export const DEFAULT_METRICS_ERROR_RATE_DELTA = 0.02;

export const LATENCY_BUCKETS_MS = [50, 100, 250, 500, 1000, 2000, 5000] as const;
export const LATENCY_BUCKET_KEYS = ['50', '100', '250', '500', '1000', '2000', '5000', 'inf'] as const;
export type LatencyBucketKey = (typeof LATENCY_BUCKET_KEYS)[number];

export const RELEASE_REGEX = /^[A-Za-z0-9._-]{1,40}$/;
export const ROUTE_TEMPLATE_REGEX = /^(?:\/[A-Za-z0-9._:~-]*)+$/;
export const MAX_ROUTE_TEMPLATE_LENGTH = 120;

export const ALLOWED_HTTP_METHODS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

export const ALLOWED_AI_CAPABILITIES = new Set([
  'scene_description',
  'currency_recognition',
  'voice_intent',
  'document_ocr',
]);

export const ALLOWED_AI_OUTCOMES = new Set(['ok', 'uncertain', 'error']);

export const ALLOWED_FAILURE_REASONS = new Set([
  'unsupported',
  'unconfigured',
  'timeout',
  'connection',
  'upstream_http',
  'invalid_response',
  'execution',
]);

export const ALLOWED_ERROR_CODES = new Set<string>(Object.values(AppErrorCode));

export function sanitizeRelease(raw?: string | null): string {
  if (typeof raw !== 'string') return 'unknown';
  const trimmed = raw.trim();
  return RELEASE_REGEX.test(trimmed) ? trimmed : 'unknown';
}

export function sanitizeMethod(raw?: string | null): string {
  if (typeof raw !== 'string') return 'OTHER';
  const upper = raw.trim().toUpperCase();
  return ALLOWED_HTTP_METHODS.has(upper) ? upper : 'OTHER';
}

export function sanitizeRouteTemplate(raw?: string | null): string {
  if (typeof raw !== 'string') return 'UNMATCHED';
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'UNMATCHED') return 'UNMATCHED';
  if (trimmed === 'OTHER') return 'OTHER';
  if (trimmed.length > MAX_ROUTE_TEMPLATE_LENGTH) return 'OTHER';
  if (trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('|')) {
    return 'OTHER';
  }
  const normalized = trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
  return ROUTE_TEMPLATE_REGEX.test(normalized) ? normalized : 'OTHER';
}

export function sanitizeStatus(status: number): string {
  if (Number.isInteger(status) && status >= 100 && status <= 599) {
    return String(status);
  }
  return 'OTHER';
}

export function sanitizeErrorCode(raw?: unknown): string {
  if (raw === undefined || raw === null || raw === '') return 'NONE';
  if (typeof raw === 'string' && ALLOWED_ERROR_CODES.has(raw)) return raw;
  return 'OTHER';
}

export function sanitizeCapability(raw?: string | null): string {
  if (typeof raw !== 'string') return 'OTHER';
  return ALLOWED_AI_CAPABILITIES.has(raw) ? raw : 'OTHER';
}

export function sanitizeOutcome(raw?: string | null): string {
  if (typeof raw !== 'string') return 'OTHER';
  return ALLOWED_AI_OUTCOMES.has(raw) ? raw : 'OTHER';
}

export function sanitizeReason(raw?: string | null): string {
  if (raw === undefined || raw === null || raw === '') return 'NONE';
  if (typeof raw === 'string' && ALLOWED_FAILURE_REASONS.has(raw)) return raw;
  return 'OTHER';
}

export function bucketForLatency(durationMs: number): LatencyBucketKey {
  const value = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  for (const bound of LATENCY_BUCKETS_MS) {
    if (value <= bound) return String(bound) as LatencyBucketKey;
  }
  return 'inf';
}

export function bucketUpperBoundMs(bucket: LatencyBucketKey): number | null {
  return bucket === 'inf' ? null : Number(bucket);
}

export function bucketIndexFromUpperBound(leMs: number | null): number {
  if (leMs === null) return LATENCY_BUCKET_KEYS.length - 1;
  const idx = LATENCY_BUCKETS_MS.findIndex((b) => b === leMs);
  return idx === -1 ? LATENCY_BUCKET_KEYS.length - 1 : idx;
}

export function utcHourBucket(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const h = String(date.getUTCHours()).padStart(2, '0');
  return `${y}${m}${d}${h}`;
}

export function hourBucketsInWindow(from: Date, to: Date): string[] {
  const start = new Date(
    Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), from.getUTCHours()),
  );
  const endMs = to.getTime();
  const buckets: string[] = [];
  for (let t = start.getTime(); t <= endMs; t += 3_600_000) {
    buckets.push(utcHourBucket(new Date(t)));
  }
  return buckets;
}

export interface LatencySummary {
  count: number;
  sumMs: number;
  avgMs: number;
  p50_le_ms: number | null;
  p95_le_ms: number | null;
  buckets: Record<LatencyBucketKey, number>;
}

export function emptyBuckets(): Record<LatencyBucketKey, number> {
  return {
    '50': 0,
    '100': 0,
    '250': 0,
    '500': 0,
    '1000': 0,
    '2000': 0,
    '5000': 0,
    inf: 0,
  };
}

export function computePercentileBucket(
  buckets: Record<LatencyBucketKey, number>,
  count: number,
  percentile: number,
): number | null {
  if (count <= 0) return null;
  const target = Math.ceil(count * percentile);
  let cumulative = 0;
  for (const key of LATENCY_BUCKET_KEYS) {
    cumulative += buckets[key] || 0;
    if (cumulative >= target) {
      return bucketUpperBoundMs(key);
    }
  }
  return null;
}

export function computeLatencySummary(
  buckets: Record<LatencyBucketKey, number>,
  sumMs: number,
  count: number,
): LatencySummary {
  return {
    count,
    sumMs,
    avgMs: count > 0 ? Math.round((sumMs / count) * 100) / 100 : 0,
    p50_le_ms: computePercentileBucket(buckets, count, 0.5),
    p95_le_ms: computePercentileBucket(buckets, count, 0.95),
    buckets,
  };
}

export interface HttpRouteMetrics {
  method: string;
  route: string;
  requests: number;
  errors4xx: number;
  errors5xx: number;
  byStatus: Record<string, number>;
  byErrorCode: Record<string, number>;
  latency: LatencySummary;
}

export interface AiCapabilityMetrics {
  capability: string;
  requests: number;
  ok: number;
  uncertain: number;
  errors: number;
  unconfigured: number;
  byReason: Record<string, number>;
  byCode: Record<string, number>;
  latency: LatencySummary;
}

export interface MetricsSnapshot {
  window: {
    from: string;
    to: string;
    hours: string[];
  };
  generatedAt: string;
  releases: string[];
  http: {
    routes: HttpRouteMetrics[];
  };
  ai: {
    capabilities: AiCapabilityMetrics[];
  };
  dropped: number;
  overflow: number;
}
