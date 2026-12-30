import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppErrorCode, ERROR_HTTP_STATUS } from '../../common/constants/error-codes';
import {
  AiCapabilityMetrics,
  DEFAULT_METRICS_ERROR_RATE_DELTA,
  DEFAULT_METRICS_MIN_SAMPLES,
  HttpRouteMetrics,
  MetricsSnapshot,
  bucketIndexFromUpperBound,
} from './metrics.constants';

export interface CompareOptions {
  minSamples?: number;
  errorRateDelta?: number;
}

export interface HttpRouteComparison {
  key: string;
  method: string;
  route: string;
  beforeRequests: number;
  afterRequests: number;
  before5xxRate: number;
  after5xxRate: number;
  before4xx: number;
  after4xx: number;
  beforeP95LeMs: number | null;
  afterP95LeMs: number | null;
  newServerErrorCodes: string[];
  newClientErrorCodes: string[];
  flagged: boolean;
  reasons: string[];
}

export interface AiCapabilityComparison {
  capability: string;
  beforeRequests: number;
  afterRequests: number;
  beforeErrorRate: number;
  afterErrorRate: number;
  beforeUnconfigured: number;
  afterUnconfigured: number;
  beforeP95LeMs: number | null;
  afterP95LeMs: number | null;
  newErrorCodes: string[];
  flagged: boolean;
  reasons: string[];
}

export interface ComparisonReport {
  minSamples: number;
  errorRateDelta: number;
  beforeDropped: number;
  afterDropped: number;
  http: HttpRouteComparison[];
  ai: AiCapabilityComparison[];
  flaggedCount: number;
}

export function totalRequestsInSnapshot(snapshot: MetricsSnapshot): number {
  const httpTotal = (snapshot.http.routes ?? []).reduce(
    (sum, r) => sum + (Number.isFinite(r.requests) ? r.requests : 0),
    0,
  );
  const aiTotal = (snapshot.ai.capabilities ?? []).reduce(
    (sum, c) => sum + (Number.isFinite(c.requests) ? c.requests : 0),
    0,
  );
  return httpTotal + aiTotal;
}

export function decodeSnapshotBuffer(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buf.subarray(2));
  }
  return buf.toString('utf8');
}

export function readSnapshotFile(filePath: string): unknown {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new Error(`Snapshot file not found: "${filePath}"`);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read snapshot file "${filePath}": ${msg}`);
  }

  const text = decodeSnapshotBuffer(buf).replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in snapshot file "${filePath}": ${msg}`);
  }
}

export function unwrapSnapshot(input: unknown): MetricsSnapshot {
  if (!input || typeof input !== 'object') {
    throw new Error('Invalid metrics snapshot input.');
  }
  const obj = input as Record<string, unknown>;
  if ('data' in obj && obj.data && typeof obj.data === 'object') {
    return unwrapSnapshot(obj.data);
  }
  if (!obj.http || !obj.ai || typeof obj.http !== 'object' || typeof obj.ai !== 'object') {
    throw new Error('Snapshot must contain "http" and "ai" sections.');
  }
  return obj as unknown as MetricsSnapshot;
}

function isServerErrorCode(code: string): boolean {
  const status = ERROR_HTTP_STATUS[code as AppErrorCode];
  if (typeof status === 'number') {
    return status >= 500;
  }
  return true;
}

function aiErrorCountExcludingUnconfigured(cap: AiCapabilityMetrics | undefined): number {
  if (!cap) return 0;
  const unconfigured = cap.byReason?.unconfigured ?? cap.unconfigured ?? 0;
  return Math.max(0, (cap.errors ?? 0) - unconfigured);
}

export function compareSnapshots(
  beforeInput: unknown,
  afterInput: unknown,
  options: CompareOptions = {},
): ComparisonReport {
  const before = unwrapSnapshot(beforeInput);
  const after = unwrapSnapshot(afterInput);
  const minSamples = options.minSamples ?? DEFAULT_METRICS_MIN_SAMPLES;
  const errorRateDelta = options.errorRateDelta ?? DEFAULT_METRICS_ERROR_RATE_DELTA;

  const beforeHttp = new Map<string, HttpRouteMetrics>();
  for (const r of before.http.routes ?? []) beforeHttp.set(`${r.method} ${r.route}`, r);
  const afterHttp = new Map<string, HttpRouteMetrics>();
  for (const r of after.http.routes ?? []) afterHttp.set(`${r.method} ${r.route}`, r);

  const httpKeys = Array.from(new Set([...beforeHttp.keys(), ...afterHttp.keys()])).sort();
  const httpComparisons: HttpRouteComparison[] = httpKeys.map((key) => {
    const b = beforeHttp.get(key);
    const a = afterHttp.get(key);
    const [method, ...rest] = key.split(' ');
    const route = rest.join(' ');
    const beforeRequests = b?.requests ?? 0;
    const afterRequests = a?.requests ?? 0;
    const before5xxRate = beforeRequests > 0 ? (b?.errors5xx ?? 0) / beforeRequests : 0;
    const after5xxRate = afterRequests > 0 ? (a?.errors5xx ?? 0) / afterRequests : 0;
    const beforeP95LeMs = b?.latency?.p95_le_ms ?? null;
    const afterP95LeMs = a?.latency?.p95_le_ms ?? null;

    const beforeCodes = new Set(Object.keys(b?.byErrorCode ?? {}));
    const afterCodes = Object.keys(a?.byErrorCode ?? {}).filter((c) => !beforeCodes.has(c)).sort();
    const newServerErrorCodes = afterCodes.filter(isServerErrorCode);
    const newClientErrorCodes = afterCodes.filter((c) => !isServerErrorCode(c));

    const reasons: string[] = [];
    const hasEnoughSamples = beforeRequests >= minSamples && afterRequests >= minSamples;
    if (hasEnoughSamples) {
      if (after5xxRate - before5xxRate >= errorRateDelta) {
        reasons.push(
          `5xx rate +${((after5xxRate - before5xxRate) * 100).toFixed(2)}pp`,
        );
      }
      if (
        beforeP95LeMs !== null &&
        afterP95LeMs !== null &&
        bucketIndexFromUpperBound(afterP95LeMs) > bucketIndexFromUpperBound(beforeP95LeMs)
      ) {
        reasons.push(`p95_le_ms ${beforeP95LeMs} -> ${afterP95LeMs}`);
      } else if (
        b?.latency?.count &&
        a?.latency?.count &&
        beforeP95LeMs !== null &&
        afterP95LeMs === null
      ) {
        reasons.push(`p95_le_ms ${beforeP95LeMs} -> +Inf`);
      }
      if (newServerErrorCodes.length > 0) {
        reasons.push(`new errorCode: ${newServerErrorCodes.join(', ')}`);
      }
    }

    return {
      key,
      method,
      route,
      beforeRequests,
      afterRequests,
      before5xxRate,
      after5xxRate,
      before4xx: b?.errors4xx ?? 0,
      after4xx: a?.errors4xx ?? 0,
      beforeP95LeMs,
      afterP95LeMs,
      newServerErrorCodes,
      newClientErrorCodes,
      flagged: reasons.length > 0,
      reasons,
    };
  });

  const beforeAi = new Map<string, AiCapabilityMetrics>();
  for (const c of before.ai.capabilities ?? []) beforeAi.set(c.capability, c);
  const afterAi = new Map<string, AiCapabilityMetrics>();
  for (const c of after.ai.capabilities ?? []) afterAi.set(c.capability, c);

  const aiKeys = Array.from(new Set([...beforeAi.keys(), ...afterAi.keys()])).sort();
  const aiComparisons: AiCapabilityComparison[] = aiKeys.map((capability) => {
    const b = beforeAi.get(capability);
    const a = afterAi.get(capability);
    const beforeRequests = b?.requests ?? 0;
    const afterRequests = a?.requests ?? 0;
    const beforeUnconfigured = b?.byReason?.unconfigured ?? b?.unconfigured ?? 0;
    const afterUnconfigured = a?.byReason?.unconfigured ?? a?.unconfigured ?? 0;
    const beforeErrorRate =
      beforeRequests > 0 ? aiErrorCountExcludingUnconfigured(b) / beforeRequests : 0;
    const afterErrorRate =
      afterRequests > 0 ? aiErrorCountExcludingUnconfigured(a) / afterRequests : 0;
    const beforeP95LeMs = b?.latency?.p95_le_ms ?? null;
    const afterP95LeMs = a?.latency?.p95_le_ms ?? null;

    const beforeCodes = new Set(Object.keys(b?.byCode ?? {}));
    const onlyUnconfiguredAdded =
      aiErrorCountExcludingUnconfigured(a) === 0 && afterUnconfigured > 0;
    const newErrorCodes = onlyUnconfiguredAdded
      ? []
      : Object.keys(a?.byCode ?? {})
          .filter((c) => !beforeCodes.has(c))
          .filter((c) => {
            // Exclude ERR_SERVICE_UNAVAILABLE when all errors in "after" are unconfigured
            if (c === AppErrorCode.SERVICE_UNAVAILABLE) {
              return aiErrorCountExcludingUnconfigured(a) > 0;
            }
            return true;
          })
          .sort();

    const reasons: string[] = [];
    const hasEnoughSamples = beforeRequests >= minSamples && afterRequests >= minSamples;
    if (hasEnoughSamples) {
      if (afterErrorRate - beforeErrorRate >= errorRateDelta) {
        reasons.push(
          `error rate +${((afterErrorRate - beforeErrorRate) * 100).toFixed(2)}pp`,
        );
      }
      if (
        beforeP95LeMs !== null &&
        afterP95LeMs !== null &&
        bucketIndexFromUpperBound(afterP95LeMs) > bucketIndexFromUpperBound(beforeP95LeMs)
      ) {
        reasons.push(`p95_le_ms ${beforeP95LeMs} -> ${afterP95LeMs}`);
      } else if (
        b?.latency?.count &&
        a?.latency?.count &&
        beforeP95LeMs !== null &&
        afterP95LeMs === null
      ) {
        reasons.push(`p95_le_ms ${beforeP95LeMs} -> +Inf`);
      }
      if (newErrorCodes.length > 0) {
        reasons.push(`new code: ${newErrorCodes.join(', ')}`);
      }
    }

    return {
      capability,
      beforeRequests,
      afterRequests,
      beforeErrorRate,
      afterErrorRate,
      beforeUnconfigured,
      afterUnconfigured,
      beforeP95LeMs,
      afterP95LeMs,
      newErrorCodes,
      flagged: reasons.length > 0,
      reasons,
    };
  });

  const flaggedCount =
    httpComparisons.filter((r) => r.flagged).length +
    aiComparisons.filter((c) => c.flagged).length;

  return {
    minSamples,
    errorRateDelta,
    beforeDropped: before.dropped ?? 0,
    afterDropped: after.dropped ?? 0,
    http: httpComparisons,
    ai: aiComparisons,
    flaggedCount,
  };
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(2)}%`;
}

function fmtP95(value: number | null, requests: number): string {
  if (requests <= 0) return 'n/a';
  return value === null ? '+Inf' : `<=${value}ms`;
}

export function formatComparisonReport(report: ComparisonReport): string {
  const lines: string[] = [
    `Metrics comparison (minSamples=${report.minSamples}, errorRateDelta=${(report.errorRateDelta * 100).toFixed(2)}pp, dropped: before=${report.beforeDropped}, after=${report.afterDropped})`,
    '',
    'HTTP routes:',
  ];

  if (report.http.length === 0) {
    lines.push('  (none)');
  } else {
    for (const r of report.http) {
      const flag = r.flagged ? ` [REGRESSION: ${r.reasons.join('; ')}]` : '';
      lines.push(
        `  ${r.key}: req ${r.beforeRequests} -> ${r.afterRequests} | 5xx ${fmtPct(r.before5xxRate)} -> ${fmtPct(r.after5xxRate)} | 4xx ${r.before4xx} -> ${r.after4xx} | p95 ${fmtP95(r.beforeP95LeMs, r.beforeRequests)} -> ${fmtP95(r.afterP95LeMs, r.afterRequests)}${flag}`,
      );
    }
  }

  lines.push('', 'AI capabilities:');
  if (report.ai.length === 0) {
    lines.push('  (none)');
  } else {
    for (const c of report.ai) {
      const flag = c.flagged ? ` [REGRESSION: ${c.reasons.join('; ')}]` : '';
      lines.push(
        `  ${c.capability}: req ${c.beforeRequests} -> ${c.afterRequests} | err(excl. unconfigured) ${fmtPct(c.beforeErrorRate)} -> ${fmtPct(c.afterErrorRate)} | unconfigured ${c.beforeUnconfigured} -> ${c.afterUnconfigured} | p95 ${fmtP95(c.beforeP95LeMs, c.beforeRequests)} -> ${fmtP95(c.afterP95LeMs, c.afterRequests)}${flag}`,
      );
    }
  }

  lines.push(
    '',
    report.flaggedCount > 0
      ? `Result: ${report.flaggedCount} regression(s) flagged.`
      : 'Result: OK (no regressions flagged).',
  );
  return lines.join('\n');
}

export interface CliIo {
  stdout?: (message: string) => void;
  stderr?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

interface ParsedCliArgs {
  files: string[];
  minSamples: number;
  errorRateDelta: number;
  allowDropped: boolean;
}

export function parseCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedCliArgs {
  const files: string[] = [];
  let minSamples = parseInt(env.METRICS_MIN_SAMPLES || '', 10);
  if (!Number.isFinite(minSamples) || minSamples < 1) {
    minSamples = DEFAULT_METRICS_MIN_SAMPLES;
  }
  let errorRateDelta = parseFloat(env.METRICS_ERROR_RATE_DELTA || '');
  if (!Number.isFinite(errorRateDelta) || errorRateDelta < 0) {
    errorRateDelta = DEFAULT_METRICS_ERROR_RATE_DELTA;
  }
  let allowDropped = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--allow-dropped') {
      allowDropped = true;
    } else if (arg.startsWith('--min-samples=')) {
      const val = parseInt(arg.slice('--min-samples='.length), 10);
      if (!Number.isFinite(val) || val < 1) {
        throw new Error('Invalid --min-samples value; expected a positive integer.');
      }
      minSamples = val;
    } else if (arg === '--min-samples' && argv[i + 1]) {
      const val = parseInt(argv[++i], 10);
      if (!Number.isFinite(val) || val < 1) {
        throw new Error('Invalid --min-samples value; expected a positive integer.');
      }
      minSamples = val;
    } else if (arg.startsWith('--error-rate-delta=')) {
      const val = parseFloat(arg.slice('--error-rate-delta='.length));
      if (!Number.isFinite(val) || val < 0) {
        throw new Error('Invalid --error-rate-delta value; expected a non-negative number.');
      }
      errorRateDelta = val;
    } else if (arg === '--error-rate-delta' && argv[i + 1]) {
      const val = parseFloat(argv[++i]);
      if (!Number.isFinite(val) || val < 0) {
        throw new Error('Invalid --error-rate-delta value; expected a non-negative number.');
      }
      errorRateDelta = val;
    } else if (!arg.startsWith('-')) {
      files.push(arg);
    }
  }

  return { files, minSamples, errorRateDelta, allowDropped };
}

export function runCli(argv: string[], io: CliIo = {}): number {
  const stdout = io.stdout ?? ((msg: string) => console.log(msg));
  const stderr = io.stderr ?? ((msg: string) => console.error(msg));
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();

  try {
    const { files, minSamples, errorRateDelta, allowDropped } = parseCliArgs(argv, env);
    if (files.length !== 2) {
      stderr(
        'Usage: npm run metrics:compare -- <before.json> <after.json> [--min-samples=30] [--error-rate-delta=0.02] [--allow-dropped]',
      );
      return 2;
    }

    const beforePath = path.resolve(cwd, files[0]);
    const afterPath = path.resolve(cwd, files[1]);
    const before = unwrapSnapshot(readSnapshotFile(beforePath));
    const after = unwrapSnapshot(readSnapshotFile(afterPath));

    const beforeDropped = before.dropped ?? 0;
    const afterDropped = after.dropped ?? 0;
    const beforeTotal = totalRequestsInSnapshot(before);
    const afterTotal = totalRequestsInSnapshot(after);

    if (beforeTotal === 0) {
      stderr(
        `Refusing to compare: snapshot "${beforePath}" has 0 total requests (dropped=${beforeDropped}).`,
      );
      return 2;
    }
    if (afterTotal === 0) {
      stderr(
        `Refusing to compare: snapshot "${afterPath}" has 0 total requests (dropped=${afterDropped}).`,
      );
      return 2;
    }
    if ((beforeDropped > 0 || afterDropped > 0) && !allowDropped) {
      stderr(
        `Refusing to compare: dropped metrics detected (before=${beforeDropped}, after=${afterDropped}). Pass --allow-dropped to override.`,
      );
      return 2;
    }

    const report = compareSnapshots(before, after, { minSamples, errorRateDelta });
    stdout(formatComparisonReport(report));
    return report.flaggedCount > 0 ? 1 : 0;
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 2;
  }
}
