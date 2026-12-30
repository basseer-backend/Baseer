import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppErrorCode } from '../../../common/constants/error-codes';
import { AppException } from '../../../common/exceptions/app.exception';
import {
  mapAiErrorCode,
  resolveAiEndpoint,
  resolveAiTimeoutMs,
} from '../../inference/ai-http.helper';
import {
  AudioTranscriptionRequest,
  ISpeechServiceClient,
  SpeechTranscriptionResult,
} from '../interfaces/speech-service-client.interface';

interface PythonTranscribeResponse {
  transcript?: unknown;
  language?: unknown;
  confidence?: unknown;
}

@Injectable()
export class HttpSpeechClient implements ISpeechServiceClient {
  private readonly endpoint?: string;
  private readonly timeoutMs: number;
  private readonly apiKey?: string;

  constructor(config: ConfigService) {
    this.endpoint = resolveAiEndpoint(
      config,
      'AI_SPEECH_URL',
      '/api/v1/audio/transcribe',
      'AI_SPEECH_TRANSCRIBE_PATH',
    );
    this.timeoutMs = resolveAiTimeoutMs(config, 'AI_SPEECH_TIMEOUT_MS', 10000);
    this.apiKey =
      config.get<string>('AI_SPEECH_API_KEY')?.trim() ||
      config.get<string>('AI_SERVICE_API_KEY')?.trim();
  }

  get isConfigured(): boolean {
    return Boolean(this.endpoint);
  }

  async transcribe(
    request: AudioTranscriptionRequest,
  ): Promise<SpeechTranscriptionResult> {
    if (!this.endpoint) {
      throw new AppException(
        AppErrorCode.SERVICE_UNAVAILABLE,
        'Speech-to-Text service URL is not configured.',
      );
    }

    const form = new FormData();
    const ext = request.mimeType.includes('wav') ? 'wav' : 'ogg';
    const blob = new Blob([new Uint8Array(request.audioBuffer)], {
      type: request.mimeType || 'audio/ogg',
    });
    form.append('audio', blob, `recording.${ext}`);

    if (request.language?.trim()) {
      form.append('language', request.language.trim());
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (request.correlationId) {
      headers['X-Correlation-ID'] = request.correlationId;
    }
    if (this.apiKey) {
      headers['X-API-Key'] = this.apiKey;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let response: Response;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        headers,
        body: form,
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new AppException(AppErrorCode.REQUEST_TIMEOUT);
      }
      throw new AppException(AppErrorCode.SERVICE_UNAVAILABLE);
    } finally {
      clearTimeout(timer);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new AppException(AppErrorCode.SERVICE_UNAVAILABLE);
    }

    if (!response.ok) {
      const errObj =
        parsed && typeof parsed === 'object'
          ? (parsed as Record<string, unknown>)
          : {};
      throw new AppException(mapAiErrorCode(errObj.errorCode, response.status));
    }

    const payload = (parsed ?? {}) as PythonTranscribeResponse;
    if (typeof payload.transcript !== 'string' || !payload.transcript.trim()) {
      throw new AppException(AppErrorCode.NO_SPEECH_DETECTED);
    }

    return {
      transcript: payload.transcript.trim(),
      detectedLanguage:
        typeof payload.language === 'string' && payload.language.trim()
          ? payload.language.trim()
          : request.language,
      confidence:
        typeof payload.confidence === 'number' && Number.isFinite(payload.confidence)
          ? payload.confidence
          : undefined,
      durationSeconds: request.durationSeconds,
    };
  }
}
