import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AppErrorCode } from '../../common/constants/error-codes';
import { MetricsSnapshot, emptyBuckets } from './metrics.constants';
import { compareSnapshots, formatComparisonReport, runCli, unwrapSnapshot } from './metrics-compare';

function makeSnapshot(overrides: Partial<MetricsSnapshot> = {}): MetricsSnapshot {
  return {
    window: { from: '2026-12-21T00:00:00Z', to: '2026-12-22T00:00:00Z', hours: [] },
    generatedAt: '2026-12-22T00:00:00Z',
    releases: ['v1'],
    http: { routes: [] },
    ai: { capabilities: [] },
    dropped: 0,
    overflow: 0,
    ...overrides,
  };
}

describe('metrics-compare', { timeout: 30000 }, () => {
  it('unwraps both raw snapshots and standard success envelopes', () => {
    const snap = makeSnapshot();
    expect(unwrapSnapshot(snap)).toEqual(snap);
    expect(unwrapSnapshot({ success: true, statusCode: 200, data: snap })).toEqual(snap);
  });

  it('flags 5xx rate regression >= 2pp, p95 bucket jump, and new server errorCode when samples >= minSamples', () => {
    const before = makeSnapshot({
      http: {
        routes: [
          {
            method: 'POST',
            route: '/api/v1/vision/describe',
            requests: 100,
            errors4xx: 2,
            errors5xx: 1,
            byStatus: { '200': 97, '401': 2, '503': 1 },
            byErrorCode: { ERR_UNAUTHORIZED: 2, ERR_SERVICE_UNAVAILABLE: 1 },
            latency: { count: 100, sumMs: 8000, avgMs: 80, p50_le_ms: 100, p95_le_ms: 250, buckets: emptyBuckets() },
          },
        ],
      },
    });
    const after = makeSnapshot({
      http: {
        routes: [
          {
            method: 'POST',
            route: '/api/v1/vision/describe',
            requests: 100,
            errors4xx: 10,
            errors5xx: 5,
            byStatus: { '200': 85, '401': 10, '504': 5 },
            byErrorCode: { ERR_UNAUTHORIZED: 10, ERR_REQUEST_TIMEOUT: 5 },
            latency: { count: 100, sumMs: 30000, avgMs: 300, p50_le_ms: 250, p95_le_ms: 500, buckets: emptyBuckets() },
          },
        ],
      },
    });

    const report = compareSnapshots(before, after, { minSamples: 30, errorRateDelta: 0.02 });
    expect(report.flaggedCount).toBe(1);
    expect(report.http[0].flagged).toBe(true);
    expect(report.http[0].reasons.length).toBe(3);
    expect(formatComparisonReport(report)).toContain('REGRESSION');
  });

  it('ignores 4xx spikes, small samples below minSamples, and AI unconfigured errors', () => {
    const before = makeSnapshot({
      http: {
        routes: [
          {
            method: 'GET',
            route: '/api/v1/tasks/:id',
            requests: 50,
            errors4xx: 0,
            errors5xx: 0,
            byStatus: { '200': 50 },
            byErrorCode: {},
            latency: { count: 50, sumMs: 1000, avgMs: 20, p50_le_ms: 50, p95_le_ms: 100, buckets: emptyBuckets() },
          },
          {
            method: 'GET',
            route: '/api/v1/low-sample',
            requests: 10,
            errors4xx: 0,
            errors5xx: 0,
            byStatus: { '200': 10 },
            byErrorCode: {},
            latency: { count: 10, sumMs: 200, avgMs: 20, p50_le_ms: 50, p95_le_ms: 50, buckets: emptyBuckets() },
          },
        ],
      },
      ai: {
        capabilities: [
          {
            capability: 'scene_description',
            requests: 40,
            ok: 0,
            uncertain: 0,
            errors: 40,
            unconfigured: 40,
            byReason: { unconfigured: 40 },
            byCode: { [AppErrorCode.SERVICE_UNAVAILABLE]: 40 },
            latency: { count: 40, sumMs: 40, avgMs: 1, p50_le_ms: 50, p95_le_ms: 50, buckets: emptyBuckets() },
          },
        ],
      },
    });
    const after = makeSnapshot({
      http: {
        routes: [
          {
            method: 'GET',
            route: '/api/v1/tasks/:id',
            requests: 50,
            errors4xx: 25,
            errors5xx: 0,
            byStatus: { '200': 25, '404': 25 },
            byErrorCode: { [AppErrorCode.NOT_FOUND]: 25 },
            latency: { count: 50, sumMs: 1000, avgMs: 20, p50_le_ms: 50, p95_le_ms: 100, buckets: emptyBuckets() },
          },
          {
            method: 'GET',
            route: '/api/v1/low-sample',
            requests: 10,
            errors4xx: 0,
            errors5xx: 10,
            byStatus: { '503': 10 },
            byErrorCode: { [AppErrorCode.SERVICE_UNAVAILABLE]: 10 },
            latency: { count: 10, sumMs: 20000, avgMs: 2000, p50_le_ms: 2000, p95_le_ms: 5000, buckets: emptyBuckets() },
          },
        ],
      },
      ai: {
        capabilities: [
          {
            capability: 'scene_description',
            requests: 80,
            ok: 0,
            uncertain: 0,
            errors: 80,
            unconfigured: 80,
            byReason: { unconfigured: 80 },
            byCode: { [AppErrorCode.SERVICE_UNAVAILABLE]: 80 },
            latency: { count: 80, sumMs: 80, avgMs: 1, p50_le_ms: 50, p95_le_ms: 50, buckets: emptyBuckets() },
          },
        ],
      },
    });

    const report = compareSnapshots(before, after, { minSamples: 30, errorRateDelta: 0.02 });
    expect(report.flaggedCount).toBe(0);
    const tasksRoute = report.http.find((r) => r.route === '/api/v1/tasks/:id')!;
    expect(tasksRoute.newClientErrorCodes).toEqual([AppErrorCode.NOT_FOUND]);
    expect(report.ai[0].afterUnconfigured).toBe(80);
  });

  it('runCli returns exit code 0 when clean, 1 on regression, and 2 on usage/invalid errors (in-process)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baseer-metrics-runcli-'));
    try {
      const okSnap = makeSnapshot({
        http: {
          routes: [
            {
              method: 'GET',
              route: '/api/v1/health',
              requests: 40,
              errors4xx: 0,
              errors5xx: 0,
              byStatus: { '200': 40 },
              byErrorCode: {},
              latency: { count: 40, sumMs: 400, avgMs: 10, p50_le_ms: 50, p95_le_ms: 50, buckets: emptyBuckets() },
            },
          ],
        },
      });
      const badSnap = makeSnapshot({
        http: {
          routes: [
            {
              method: 'GET',
              route: '/api/v1/health',
              requests: 40,
              errors4xx: 0,
              errors5xx: 4,
              byStatus: { '200': 36, '503': 4 },
              byErrorCode: { [AppErrorCode.SERVICE_UNAVAILABLE]: 4 },
              latency: { count: 40, sumMs: 400, avgMs: 10, p50_le_ms: 50, p95_le_ms: 50, buckets: emptyBuckets() },
            },
          ],
        },
      });

      const f1 = path.join(tmpDir, 'before.json');
      const f2 = path.join(tmpDir, 'after-ok.json');
      const f3 = path.join(tmpDir, 'after-bad.json');
      fs.writeFileSync(f1, JSON.stringify({ success: true, data: okSnap }), 'utf8');
      fs.writeFileSync(f2, JSON.stringify(okSnap), 'utf8');
      fs.writeFileSync(f3, JSON.stringify({ success: true, data: badSnap }), 'utf8');

      const out: string[] = [];
      const err: string[] = [];
      const io = {
        stdout: (m: string) => out.push(m),
        stderr: (m: string) => err.push(m),
        env: {},
        cwd: tmpDir,
      };

      expect(runCli(['before.json', 'after-ok.json'], io)).toBe(0);
      expect(out.at(-1)).toContain('OK (no regressions flagged).');

      expect(runCli(['before.json', 'after-bad.json'], io)).toBe(1);
      expect(out.at(-1)).toContain('REGRESSION');

      // Usage error (missing args)
      expect(runCli(['only-one.json'], io)).toBe(2);
      expect(err.at(-1)).toContain('Usage:');

      // Invalid flag
      expect(runCli(['before.json', 'after-ok.json', '--min-samples=0'], io)).toBe(2);
      expect(err.at(-1)).toContain('Invalid --min-samples');

      // Missing file
      expect(runCli(['missing.json', 'after-ok.json'], io)).toBe(2);
      expect(err.at(-1)).toContain('missing.json');

      // Garbage JSON file
      const garbagePath = path.join(tmpDir, 'garbage.json');
      fs.writeFileSync(garbagePath, '{not-valid-json', 'utf8');
      expect(runCli(['garbage.json', 'after-ok.json'], io)).toBe(2);
      expect(err.at(-1)).toContain('garbage.json');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refuses empty (0-request) and dropped>0 snapshots by default, allows dropped with --allow-dropped', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baseer-metrics-guards-'));
    try {
      const okSnap = makeSnapshot({
        http: {
          routes: [
            {
              method: 'GET',
              route: '/api/v1/health',
              requests: 40,
              errors4xx: 0,
              errors5xx: 0,
              byStatus: { '200': 40 },
              byErrorCode: {},
              latency: { count: 40, sumMs: 400, avgMs: 10, p50_le_ms: 50, p95_le_ms: 50, buckets: emptyBuckets() },
            },
          ],
        },
      });
      const emptySnap = makeSnapshot({ dropped: 0 });
      const droppedSnap = makeSnapshot({
        dropped: 3,
        http: okSnap.http,
      });

      fs.writeFileSync(path.join(tmpDir, 'ok.json'), JSON.stringify(okSnap), 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'empty.json'), JSON.stringify(emptySnap), 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'dropped.json'), JSON.stringify(droppedSnap), 'utf8');

      const out: string[] = [];
      const err: string[] = [];
      const io = {
        stdout: (m: string) => out.push(m),
        stderr: (m: string) => err.push(m),
        env: {},
        cwd: tmpDir,
      };

      expect(runCli(['empty.json', 'ok.json'], io)).toBe(2);
      expect(err.at(-1)).toContain('0 total requests');

      expect(runCli(['ok.json', 'empty.json', '--allow-dropped'], io)).toBe(2);
      expect(err.at(-1)).toContain('0 total requests');

      expect(runCli(['ok.json', 'dropped.json'], io)).toBe(2);
      expect(err.at(-1)).toContain('dropped');
      expect(err.at(-1)).toContain('after=3');

      expect(runCli(['ok.json', 'dropped.json', '--allow-dropped'], io)).toBe(0);
      expect(out.at(-1)).toContain('dropped: before=0, after=3');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reads PowerShell-encoded snapshots (UTF-8 BOM, UTF-16LE, UTF-16BE)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baseer-metrics-bom-'));
    try {
      const snap = makeSnapshot({
        http: {
          routes: [
            {
              method: 'GET',
              route: '/api/v1/health',
              requests: 40,
              errors4xx: 0,
              errors5xx: 0,
              byStatus: { '200': 40 },
              byErrorCode: {},
              latency: { count: 40, sumMs: 400, avgMs: 10, p50_le_ms: 50, p95_le_ms: 50, buckets: emptyBuckets() },
            },
          ],
        },
      });
      const json = JSON.stringify({ success: true, data: snap });

      // UTF-8 BOM (PowerShell 5.1 Out-File -Encoding utf8)
      const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json, 'utf8')]);
      fs.writeFileSync(path.join(tmpDir, 'utf8-bom.json'), utf8Bom);

      // UTF-16LE BOM (PowerShell 5.1 redirection ">")
      const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, 'utf16le')]);
      fs.writeFileSync(path.join(tmpDir, 'utf16le.json'), utf16Le);

      // UTF-16BE BOM
      const leBody = Buffer.from(json, 'utf16le');
      const beBody = Buffer.alloc(leBody.length);
      for (let i = 0; i < leBody.length; i += 2) {
        beBody[i] = leBody[i + 1];
        beBody[i + 1] = leBody[i];
      }
      const utf16Be = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
      fs.writeFileSync(path.join(tmpDir, 'utf16be.json'), utf16Be);

      const out: string[] = [];
      const err: string[] = [];
      const io = {
        stdout: (m: string) => out.push(m),
        stderr: (m: string) => err.push(m),
        env: {},
        cwd: tmpDir,
      };

      expect(runCli(['utf8-bom.json', 'utf16le.json'], io)).toBe(0);
      expect(out.at(-1)).toContain('OK (no regressions flagged).');

      expect(runCli(['utf16le.json', 'utf16be.json'], io)).toBe(0);
      expect(out.at(-1)).toContain('OK (no regressions flagged).');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  const rootDir = path.resolve(__dirname, '../../..');
  const distFile = path.join(rootDir, 'dist/modules/metrics/metrics-compare.js');
  const distExists = fs.existsSync(distFile);

  it.skipIf(!distExists)(
    'CLI smoke test: node scripts/metrics-compare.js exits 0 when clean and 1 when a regression is flagged (requires npm run build)',
    { timeout: 60000 },
    () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baseer-metrics-cli-'));
      try {
        const okSnap = makeSnapshot({
          http: {
            routes: [
              {
                method: 'GET',
                route: '/api/v1/health',
                requests: 40,
                errors4xx: 0,
                errors5xx: 0,
                byStatus: { '200': 40 },
                byErrorCode: {},
                latency: { count: 40, sumMs: 400, avgMs: 10, p50_le_ms: 50, p95_le_ms: 50, buckets: emptyBuckets() },
              },
            ],
          },
        });
        const badSnap = makeSnapshot({
          http: {
            routes: [
              {
                method: 'GET',
                route: '/api/v1/health',
                requests: 40,
                errors4xx: 0,
                errors5xx: 4,
                byStatus: { '200': 36, '503': 4 },
                byErrorCode: { [AppErrorCode.SERVICE_UNAVAILABLE]: 4 },
                latency: { count: 40, sumMs: 400, avgMs: 10, p50_le_ms: 50, p95_le_ms: 50, buckets: emptyBuckets() },
              },
            ],
          },
        });

        const f1 = path.join(tmpDir, 'before.json');
        const f2 = path.join(tmpDir, 'after-ok.json');
        const f3 = path.join(tmpDir, 'after-bad.json');
        fs.writeFileSync(f1, JSON.stringify({ success: true, data: okSnap }), 'utf8');
        fs.writeFileSync(f2, JSON.stringify(okSnap), 'utf8');
        fs.writeFileSync(f3, JSON.stringify({ success: true, data: badSnap }), 'utf8');

        const cli = path.join(rootDir, 'scripts/metrics-compare.js');
        const clean = spawnSync(process.execPath, [cli, f1, f2], { encoding: 'utf8' });
        expect(clean.status).toBe(0);

        const regressed = spawnSync(process.execPath, [cli, f1, f3], { encoding: 'utf8' });
        expect(regressed.status).toBe(1);
        expect(regressed.stdout).toContain('REGRESSION');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
