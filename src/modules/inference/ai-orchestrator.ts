import { Inject, Injectable, Optional } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import { AppErrorCode } from '../../common/constants/error-codes';
import { AppException } from '../../common/exceptions/app.exception';
import { MetricsService } from '../metrics/metrics.service';
import { OcrService } from '../ocr/ocr.service';
import { TaskModelRunsService, failureCode } from '../tasks/services/task-model-runs.service';
import type { IAiVoiceAgentClient } from '../voice/clients/ai-agent.interface';
import { Capabilities, InferenceError, InferenceRequest, InferenceResult } from './inference.types';

import { CURRENCY_PROVIDER, CurrencyProvider, currencyResult, isScore } from '../vision/currency-recognition';

import { SCENE_PROVIDER, SceneProvider, sceneResult } from '../vision/scene-description';

export const VOICE_INTENT_ADAPTER = Symbol('VOICE_INTENT_ADAPTER');
type TaskAttempt = { taskId: string; attemptId: string };
type Output = Capabilities[keyof Capabilities]['output'];

@Injectable()
export class AiOrchestrator implements IAiVoiceAgentClient {
  constructor(
    @Inject(VOICE_INTENT_ADAPTER)
    private readonly voice: IAiVoiceAgentClient & { assertConfigured?(): void },
    private readonly ocr: OcrService,
    private readonly runs: TaskModelRunsService,
    @Inject(CURRENCY_PROVIDER) private readonly currency: CurrencyProvider | null = null,
    @Inject(SCENE_PROVIDER) private readonly scene: SceneProvider | null = null,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  get runsLocally() { return this.voice.runsLocally === true; }

  // Compatibility boundary for the consent-checked voice command service.
  async classifyIntent(text: string, language?: string, correlationId?: string) {
    const outcome = await this.infer({ capability: 'voice_intent', input: { text, language, correlationId } });
    if (!outcome.ok) throw new AppException(outcome.code);
    return outcome.result;
  }

  private route(request: InferenceRequest): { identifier: string; invoke(): Promise<Output> } {
    switch (request.capability) {
      case 'voice_intent': {
        this.voice.assertConfigured?.();
        const { text, language, correlationId } = request.input;
        return { identifier: this.runsLocally ? 'voice-intent-mock' : 'voice-intent-agent',
          invoke: () => this.voice.classifyIntent(text, language, correlationId) };
      }
      case 'scene_description': {
        if (request.input.cloudAiConsent !== true) {
          throw new InferenceError('execution', AppErrorCode.CONSENT_REQUIRED, false);
        }
        const provider = this.scene;
        if (!provider) throw new InferenceError('unconfigured', AppErrorCode.SERVICE_UNAVAILABLE, false);
        return { identifier: 'vision-scene-description', invoke: async () => {
          try {
            return sceneResult(await provider.describe(request.input.imageBase64, 'ar-EG'));
          } catch (error) {
            if (error instanceof InferenceError) throw error;
            throw new InferenceError('execution', AppErrorCode.SERVICE_UNAVAILABLE, false);
          }
        } };
      }
      case 'currency_recognition': {
        const { imageBase64, language, cloudAiConsent } = request.input;
        if (cloudAiConsent !== true) throw new InferenceError('execution', AppErrorCode.CONSENT_REQUIRED, false);
        const provider = this.currency;
        if (!provider || !isScore(provider.minimumConfidence)) {
          throw new InferenceError('unconfigured', AppErrorCode.SERVICE_UNAVAILABLE, false);
        }
        return { identifier: 'vision-currency-recognition', invoke: async () =>
          currencyResult(await provider.predict(imageBase64), provider.minimumConfidence, language) };
      }
      case 'document_ocr': {
        const { imageBase64 } = request.input;
        try {
          this.ocr.validateImage(imageBase64);
        } catch (error) {
          if (error instanceof AppException && error.errorCode === AppErrorCode.SERVICE_UNAVAILABLE) {
            // Preserve the existing policy for jobs admitted before demo mode was disabled.
            throw new InferenceError('unconfigured', error.errorCode, this.ocr.isRetryableError(error));
          }
          throw error;
        }
        return {
          identifier: this.ocr.usesHttpClient ? 'ocr-document-reading' : 'ocr-document-reading-demo',
          invoke: () => this.ocr.processImage(imageBase64),
        };
      }
      default:
        throw new InferenceError('unsupported', AppErrorCode.BAD_REQUEST, false);
    }
  }

  infer<K extends keyof Capabilities>(request: Extract<InferenceRequest, { capability: K }>,
    attempt?: TaskAttempt): Promise<InferenceResult<Capabilities[K]['output']>>;
  async infer(request: InferenceRequest, attempt?: TaskAttempt): Promise<InferenceResult<Output>> {
    const startedAt = this.metrics ? performance.now() : 0;
    let adapterError: InferenceError | undefined;
    try {
      const adapter = this.route(request);
      const invoke = async () => {
        try { return await adapter.invoke(); }
        catch (error) {
          // Task 1 persists only the normalized app code. Retain the safe transport
          // category locally so the caller sees the same result with or without a task.
          if (error instanceof InferenceError) adapterError = error;
          throw error;
        }
      };
      const { result, runId } = attempt
        ? await this.runs.invoke(attempt.taskId, { modelKey: adapter.identifier, attemptId: attempt.attemptId }, invoke)
        : { result: await invoke(), runId: null };
      if (this.metrics) {
        try {
          const outcome =
            request.capability === 'currency_recognition' &&
            (result as { status?: unknown } | null)?.status === 'uncertain'
              ? 'uncertain'
              : 'ok';
          this.metrics.recordAi({
            capability: request.capability,
            outcome,
            durationMs: performance.now() - startedAt,
          });
        } catch {
          // Metrics must never affect inference results.
        }
      }
      return { ok: true, result, runId, model: { identifier: adapter.identifier, version: null, versionSource: null } };
    } catch (error) {
      const fault = adapterError ?? error;
      const code = failureCode(fault);
      const reason = fault instanceof InferenceError ? fault.reason : 'execution';
      if (this.metrics) {
        try {
          this.metrics.recordAi({
            capability: request.capability,
            outcome: 'error',
            reason,
            code,
            durationMs: performance.now() - startedAt,
          });
        } catch {
          // Metrics must never affect inference errors.
        }
      }
      return { ok: false, code, reason,
        retryable: fault instanceof InferenceError ? fault.retryable : this.ocr.isRetryableError(fault) };
    }
  }
}
