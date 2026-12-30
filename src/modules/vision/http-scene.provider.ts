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
import { SceneProvider } from './scene-description';

interface PythonSceneData {
  description?: unknown;
  detectedObjects?: unknown;
  confidence?: unknown;
  status?: unknown;
}

@Injectable()
export class HttpSceneProvider implements SceneProvider {
  private readonly endpoint?: string;
  private readonly timeoutMs: number;
  private readonly apiKey?: string;

  constructor(config: ConfigService) {
    this.endpoint = resolveAiEndpoint(
      config,
      'AI_SCENE_URL',
      '/v1/infer/scene_description',
      'AI_SCENE_PATH',
    );
    this.timeoutMs = resolveAiTimeoutMs(config, 'AI_SCENE_TIMEOUT_MS', 10000);
    this.apiKey =
      config.get<string>('AI_SCENE_API_KEY')?.trim() ||
      config.get<string>('AI_SERVICE_API_KEY')?.trim();
  }

  get isConfigured(): boolean {
    return Boolean(this.endpoint);
  }

  async describe(imageBase64: string, _language: 'ar-EG'): Promise<unknown> {
    if (!this.endpoint) {
      throw new InferenceError(
        'unconfigured',
        AppErrorCode.SERVICE_UNAVAILABLE,
        false,
      );
    }

    const data = await postAiInferenceJson<PythonSceneData>({
      endpoint: this.endpoint,
      body: { imageBase64: ensureImageDataUri(imageBase64) },
      timeoutMs: this.timeoutMs,
      apiKey: this.apiKey,
    });

    if (data.status === 'bad_photo') {
      throw new InferenceError('execution', AppErrorCode.IMAGE_BLURRY, false);
    }
    if (data.status === 'not_sure') {
      throw new InferenceError('execution', AppErrorCode.LOW_CONFIDENCE, false);
    }

    return data;
  }
}
