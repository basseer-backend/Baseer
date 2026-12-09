import { AppErrorCode } from '../../../common/constants/error-codes';
import { InferenceError } from '../../inference/inference.types';

export interface BaseAiHttpClientConfig {
  endpoint?: string;
  apiKey?: string;
  timeoutMs: number;
}

export abstract class BaseAiHttpClient {
  constructor(private readonly config: BaseAiHttpClientConfig) {}

  assertConfigured(): void {
    if (!this.config.endpoint) {
      throw new InferenceError('unconfigured', AppErrorCode.SERVICE_UNAVAILABLE, false);
    }
  }

  protected async postJson(body: unknown, correlationId?: string): Promise<unknown> {
    this.assertConfigured();
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (this.config.apiKey) {
      headers.Authorization = `Bearer ${this.config.apiKey}`;
      headers['X-API-Key'] = this.config.apiKey;
    }
    if (correlationId) headers['X-Correlation-ID'] = correlationId;

    const signal = AbortSignal.timeout(this.config.timeoutMs);
    try {
      const response = await fetch(this.config.endpoint!, {
        method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'manual',
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new InferenceError('upstream_http', AppErrorCode.SERVICE_UNAVAILABLE,
          response.status >= 500 || response.status === 429 || response.status === 408);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof InferenceError) throw error;
      if (signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
        throw new InferenceError('timeout', AppErrorCode.REQUEST_TIMEOUT, true);
      }
      if (error instanceof SyntaxError) {
        throw new InferenceError('invalid_response', AppErrorCode.SERVICE_UNAVAILABLE, false);
      }
      throw new InferenceError('connection', AppErrorCode.SERVICE_UNAVAILABLE, true);
    }
  }
}
