import { AppErrorCode } from '../../common/constants/error-codes';
import { AppException } from '../../common/exceptions/app.exception';
import type { OcrResultDto } from '../ocr/dto/ocr-result.dto';
import type { AiAgentClassificationRequest, AiIntentClassificationResult } from '../voice/clients/ai-agent.interface';

import type { CurrencyLanguage } from '../vision/currency-recognition';
import type { CurrencyResultDto } from '../vision/dto/currency-result.dto';

import type { SceneDescriptionDto } from '../vision/dto/scene-description.dto';

export interface Capabilities {
  scene_description: { input: { imageBase64: string; cloudAiConsent: boolean }; output: SceneDescriptionDto };
  currency_recognition: { input: { imageBase64: string; language: CurrencyLanguage; cloudAiConsent: boolean }; output: CurrencyResultDto };
  voice_intent: { input: AiAgentClassificationRequest; output: AiIntentClassificationResult };
  document_ocr: { input: { imageBase64: string }; output: OcrResultDto };
}

export type InferenceRequest = {
  [K in keyof Capabilities]: { capability: K; input: Capabilities[K]['input'] }
}[keyof Capabilities];

export type FailureReason = 'unsupported' | 'unconfigured' | 'timeout' | 'connection'
  | 'upstream_http' | 'invalid_response' | 'execution';

export class InferenceError extends AppException {
  constructor(readonly reason: FailureReason, code: AppErrorCode, readonly retryable: boolean) {
    super(code);
  }
}

export type InferenceResult<T> =
  | { ok: true; result: T; model: { identifier: string; version: string | null;
      versionSource: 'configured' | 'provider' | null }; runId: string | null }
  | { ok: false; reason: FailureReason; code: AppErrorCode; retryable: boolean };
