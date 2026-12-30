import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppErrorCode } from '../../common/constants/error-codes';
import { AiOrchestrator } from '../inference/ai-orchestrator';
import { FailureReason, InferenceError } from '../inference/inference.types';
import { OcrService } from '../ocr/ocr.service';
import { TaskModelRunsService } from '../tasks/services/task-model-runs.service';
import { MetricsService } from './metrics.service';
import { InMemoryMetricsStore } from './metrics.store';

describe('AiOrchestrator metrics instrumentation', () => {
  const services: MetricsService[] = [];

  const createMetrics = () => {
    const store = new InMemoryMetricsStore();
    const svc = new MetricsService(
      store,
      new ConfigService({ METRICS_FLUSH_INTERVAL_MS: '60000', APP_RELEASE: 'v1.0.0' }),
    );
    services.push(svc);
    return { svc, store };
  };

  afterEach(async () => {
    while (services.length > 0) {
      await services.pop()!.onModuleDestroy();
    }
  });

  it('records ok, currency uncertain, and every FailureReason accurately', async () => {
    const { svc } = createMetrics();
    const okScene = {
      describe: vi.fn().mockResolvedValue({
        description: 'أمامك باب',
        detectedObjects: ['door'],
        confidence: 0.9,
      }),
    };
    const uncertainCurrency = {
      minimumConfidence: 0.9,
      predict: vi.fn().mockResolvedValue({ kind: 'uncertain' }),
    };
    const orch = new AiOrchestrator(
      { classifyIntent: vi.fn() },
      new OcrService(),
      { invoke: vi.fn() } as unknown as TaskModelRunsService,
      uncertainCurrency,
      okScene,
      svc,
    );

    const r1 = await orch.infer({
      capability: 'scene_description',
      input: { imageBase64: 'abc', cloudAiConsent: true },
    });
    expect(r1.ok).toBe(true);

    const r2 = await orch.infer({
      capability: 'currency_recognition',
      input: { imageBase64: 'abc', language: 'ar-EG', cloudAiConsent: true },
    });
    expect(r2.ok).toBe(true);

    const reasons: FailureReason[] = [
      'unsupported',
      'unconfigured',
      'timeout',
      'connection',
      'upstream_http',
      'invalid_response',
      'execution',
    ];
    for (const reason of reasons) {
      const failingScene = {
        describe: vi.fn().mockRejectedValue(
          new InferenceError(
            reason,
            reason === 'timeout' ? AppErrorCode.REQUEST_TIMEOUT : AppErrorCode.SERVICE_UNAVAILABLE,
            false,
          ),
        ),
      };
      const failOrch = new AiOrchestrator(
        { classifyIntent: vi.fn() },
        new OcrService(),
        { invoke: vi.fn() } as unknown as TaskModelRunsService,
        null,
        failingScene,
        svc,
      );
      const res = await failOrch.infer({
        capability: 'scene_description',
        input: { imageBase64: 'abc', cloudAiConsent: true },
      });
      expect(res.ok).toBe(false);
    }

    const snap = await svc.getSnapshot();
    const sceneCap = snap.ai.capabilities.find((c) => c.capability === 'scene_description')!;
    expect(sceneCap.requests).toBe(8);
    expect(sceneCap.ok).toBe(1);
    expect(sceneCap.errors).toBe(7);
    expect(sceneCap.unconfigured).toBe(1);
    for (const reason of reasons) {
      expect(sceneCap.byReason[reason]).toBe(1);
    }

    const currCap = snap.ai.capabilities.find((c) => c.capability === 'currency_recognition')!;
    expect(currCap.requests).toBe(1);
    expect(currCap.ok).toBe(0);
    expect(currCap.uncertain).toBe(1);
  });

  it('returns identical results with no recorder and when the recorder throws', async () => {
    const req = {
      capability: 'scene_description' as const,
      input: { imageBase64: 'abc', cloudAiConsent: true },
    };
    const throwingMetrics = {
      recordAi: vi.fn(() => {
        throw new Error('metrics boom');
      }),
    } as unknown as MetricsService;

    const withoutMetrics = new AiOrchestrator(
      { classifyIntent: vi.fn() },
      new OcrService(),
      { invoke: vi.fn() } as unknown as TaskModelRunsService,
      null,
      null,
    );
    const withThrowing = new AiOrchestrator(
      { classifyIntent: vi.fn() },
      new OcrService(),
      { invoke: vi.fn() } as unknown as TaskModelRunsService,
      null,
      null,
      throwingMetrics,
    );

    const a = await withoutMetrics.infer(req);
    const b = await withThrowing.infer(req);
    expect(b).toEqual(a);
    expect(throwingMetrics.recordAi).toHaveBeenCalledTimes(1);
  });
});
