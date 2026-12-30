import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppErrorCode } from '../../common/constants/error-codes';
import {
  ensureImageDataUri,
  postAiInferenceJson,
  resolveAiEndpoint,
  resolveAiTimeoutMs,
} from '../inference/ai-http.helper';
import { InferenceError } from '../inference/inference.types';
import { OcrResultDto } from './dto/ocr-result.dto';

interface PythonOcrData {
  detectedLanguage?: unknown;
  extractedText?: unknown;
  arabicSimplifiedText?: unknown;
  confidence?: unknown;
}

@Injectable()
export class HttpOcrClient {
  private readonly endpoint?: string;
  private readonly timeoutMs: number;
  private readonly apiKey?: string;

  constructor(@Optional() config?: ConfigService) {
    if (config) {
      this.endpoint = resolveAiEndpoint(
        config,
        'AI_OCR_URL',
        '/v1/infer/ocr',
        'AI_OCR_PATH',
      );
      this.timeoutMs = resolveAiTimeoutMs(config, 'AI_OCR_TIMEOUT_MS', 30000);
      this.apiKey =
        config.get<string>('AI_OCR_API_KEY')?.trim() ||
        config.get<string>('AI_SERVICE_API_KEY')?.trim();
    } else {
      this.timeoutMs = 30000;
    }
  }

  get isConfigured(): boolean {
    return Boolean(this.endpoint);
  }

  async processImage(imageBase64: string): Promise<OcrResultDto> {
    if (!this.endpoint) {
      throw new InferenceError(
        'unconfigured',
        AppErrorCode.SERVICE_UNAVAILABLE,
        false,
      );
    }

    const data = await postAiInferenceJson<PythonOcrData>({
      endpoint: this.endpoint,
      body: { imageBase64: ensureImageDataUri(imageBase64) },
      timeoutMs: this.timeoutMs,
      apiKey: this.apiKey,
    });

    if (
      typeof data.detectedLanguage !== 'string' ||
      typeof data.extractedText !== 'string' ||
      typeof data.arabicSimplifiedText !== 'string' ||
      typeof data.confidence !== 'number' ||
      !Number.isFinite(data.confidence) ||
      data.confidence < 0 ||
      data.confidence > 1
    ) {
      throw new InferenceError(
        'invalid_response',
        AppErrorCode.SERVICE_UNAVAILABLE,
        false,
      );
    }

    return {
      detectedLanguage: data.detectedLanguage,
      extractedText: data.extractedText,
      arabicSimplifiedText: data.arabicSimplifiedText,
      confidence: data.confidence,
    };
  }
}
