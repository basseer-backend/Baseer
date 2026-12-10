import { Inject, Injectable } from '@nestjs/common';
import { AppErrorCode } from '../../common/constants/error-codes';
import { AppException } from '../../common/exceptions/app.exception';
import { OcrService } from '../ocr/ocr.service';
import { TaskModelRunsService, failureCode } from '../tasks/services/task-model-runs.service';
import type { IAiVoiceAgentClient } from '../voice/clients/ai-agent.interface';
import { Capabilities, InferenceError, InferenceRequest, InferenceResult } from './inference.types';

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
        return { identifier: 'ocr-document-reading-demo', invoke: () => this.ocr.processImage(imageBase64) };
      }
      default:
        throw new InferenceError('unsupported', AppErrorCode.BAD_REQUEST, false);
    }
  }

  infer<K extends keyof Capabilities>(request: Extract<InferenceRequest, { capability: K }>,
    attempt?: TaskAttempt): Promise<InferenceResult<Capabilities[K]['output']>>;
  async infer(request: InferenceRequest, attempt?: TaskAttempt): Promise<InferenceResult<Output>> {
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
      return { ok: true, result, runId, model: { identifier: adapter.identifier, version: null, versionSource: null } };
    } catch (error) {
      const fault = adapterError ?? error;
      const code = failureCode(fault);
      return { ok: false, code, reason: fault instanceof InferenceError ? fault.reason : 'execution',
        retryable: fault instanceof InferenceError ? fault.retryable : this.ocr.isRetryableError(fault) };
    }
  }
}
