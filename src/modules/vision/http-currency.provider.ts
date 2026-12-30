import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppErrorCode } from '../../common/constants/error-codes';
import {
  ensureImageDataUri,
  postAiInferenceJson,
  resolveAiEndpoint,
  resolveAiTimeoutMs,
} from '../inference/ai-http.helper';
import { InferenceError } from '../inference/inference.types';
import { CurrencyProvider, isScore } from './currency-recognition';

interface PythonCurrencyData {
  kind?: unknown;
  currency?: unknown;
  denomination?: unknown;
  confidence?: unknown;
  condition?: unknown;
}

@Injectable()
export class HttpCurrencyProvider implements CurrencyProvider {
  readonly minimumConfidence: number;
  private readonly endpoint?: string;
  private readonly timeoutMs: number;
  private readonly apiKey?: string;

  constructor(config: ConfigService) {
    this.endpoint = resolveAiEndpoint(
      config,
      'AI_CURRENCY_URL',
      '/v1/infer/currency_recognition',
      'AI_CURRENCY_PATH',
    );
    this.timeoutMs = resolveAiTimeoutMs(config, 'AI_CURRENCY_TIMEOUT_MS', 10000);
    this.apiKey =
      config.get<string>('AI_CURRENCY_API_KEY')?.trim() ||
      config.get<string>('AI_SERVICE_API_KEY')?.trim();

    const rawMin = config.get<string>('AI_CURRENCY_MIN_CONFIDENCE')?.trim();
    const parsedMin = rawMin ? Number(rawMin) : 0.6;
    this.minimumConfidence = isScore(parsedMin) ? parsedMin : 0.6;
  }

  get isConfigured(): boolean {
    return Boolean(this.endpoint);
  }

  async predict(imageBase64: string): Promise<unknown> {
    if (!this.endpoint) {
      throw new InferenceError(
        'unconfigured',
        AppErrorCode.SERVICE_UNAVAILABLE,
        false,
      );
    }

    try {
      const data = await postAiInferenceJson<PythonCurrencyData>({
        endpoint: this.endpoint,
        body: { imageBase64: ensureImageDataUri(imageBase64) },
        timeoutMs: this.timeoutMs,
        apiKey: this.apiKey,
      });

      if (
        data.kind === 'uncertain' ||
        data.kind === 'no_banknote' ||
        data.kind === 'unsupported'
      ) {
        return { kind: data.kind };
      }

      return {
        kind: 'candidate',
        currency: data.currency,
        denomination: data.denomination,
        confidence: data.confidence,
        condition: data.condition ?? null,
      };
    } catch (error) {
      if (
        error instanceof InferenceError &&
        error.errorCode === AppErrorCode.LOW_CONFIDENCE
      ) {
        return { kind: 'uncertain' };
      }
      throw error;
    }
  }
}
