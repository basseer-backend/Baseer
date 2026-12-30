import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BaseAiHttpClient } from './base-ai-http.client';
import {
  AiAgentClassificationRequest,
  AiAgentEntities,
  AiIntentClassificationResult,
  IAiVoiceAgentClient,
  RawAiAgentResponse,
} from './ai-agent.interface';
import { InferenceError } from '../../inference/inference.types';
import { AppErrorCode } from '../../../common/constants/error-codes';
import { VoiceIntent } from '../../../common/enums';

@Injectable()
export class HttpAiVoiceAgentClient
  extends BaseAiHttpClient
  implements IAiVoiceAgentClient
{
  constructor(config: ConfigService) {
    const explicitBase = config.get<string>('AI_VOICE_AGENT_URL') ?? config.get<string>('AI_AGENT_URL');
    const base = explicitBase ?? config.get<string>('AI_SERVICE_URL');
    const rawTimeout = config.get<string>('AI_VOICE_AGENT_TIMEOUT_MS') ?? config.get<string>('AI_AGENT_TIMEOUT_MS') ?? '4000';
    const timeoutMs = Number(rawTimeout);
    if (!/^\d+$/.test(rawTimeout) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
      throw new Error('Invalid AI_VOICE_AGENT_TIMEOUT_MS');
    }
    const defaultClassifyPath = explicitBase ? 'intent/classify' : 'api/v1/intent/classify';
    const path = config.get<string>('AI_VOICE_AGENT_CLASSIFY_PATH') ?? defaultClassifyPath;
    if (!/^\/?[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(path)) throw new Error('Invalid AI_VOICE_AGENT_CLASSIFY_PATH');
    let endpoint: string | undefined;
    if (base?.trim()) {
      let url: URL;
      try { url = new URL(base); } catch { throw new Error('Invalid AI_VOICE_AGENT_URL'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('Invalid AI_VOICE_AGENT_URL');
      }
      url.pathname = url.pathname.replace(/\/+$/, '') + '/' + path.replace(/^\//, '');
      endpoint = url.href;
    }
    super({ endpoint, timeoutMs, apiKey: config.get<string>('AI_VOICE_AGENT_API_KEY') ?? config.get<string>('AI_AGENT_API_KEY') });
  }

  /**
   * Calls external AI Agent microservice over HTTP and enforces strict runtime validation.
   */
  async classifyIntent(
    text: string,
    language = 'ar-EG',
    correlationId?: string,
  ): Promise<AiIntentClassificationResult> {
    const requestPayload: AiAgentClassificationRequest = {
      text: text.trim(),
      language,
      correlationId,
    };

    const rawResponse = await this.postJson(requestPayload, correlationId);
    return this.validateRuntimeResponse(rawResponse);
  }

  /**
   * Strict runtime validation of AI response before exposing it to internal services.
   * Prevents corrupted, unexpected, or poisoned data from propagating into Baseer business logic.
   */
  validateRuntimeResponse(
    raw: unknown,
  ): AiIntentClassificationResult {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new InferenceError('invalid_response', AppErrorCode.SERVICE_UNAVAILABLE, false);
    }

    const payload = raw as RawAiAgentResponse;

    // 1. Intent validation: must be a non-empty string
    if (typeof payload.intent !== 'string' || payload.intent.trim() === '') {
      throw new InferenceError('invalid_response', AppErrorCode.SERVICE_UNAVAILABLE, false);
    }
    const normalizedIntent = payload.intent.trim().toUpperCase();
    const canonicalIntents = Object.values(VoiceIntent) as string[];
    const isCanonical = canonicalIntents.includes(normalizedIntent);
    const finalIntent = isCanonical || normalizedIntent === 'UNKNOWN' ? normalizedIntent : 'UNKNOWN';

    // 2. Confidence validation: must be a finite number between 0 and 1, or strictly null
    let normalizedConfidence: number | null = null;
    if (
      typeof payload.confidence === 'number' &&
      Number.isFinite(payload.confidence) &&
      payload.confidence >= 0 &&
      payload.confidence <= 1
    ) {
      normalizedConfidence = payload.confidence;
    }

    // 3. Requires clarification validation: strictly boolean
    const requiresClarification =
      typeof payload.requiresClarification === 'boolean'
        ? payload.requiresClarification
        : false;

    // 4. Entities validation: must be an object with string keys
    const entities: AiAgentEntities = Object.create(null);
    if (
      payload.entities &&
      typeof payload.entities === 'object' &&
      !Array.isArray(payload.entities)
    ) {
      const rawEntities = payload.entities as Record<string, unknown>;
      for (const [key, value] of Object.entries(rawEntities)) {
        if (
          typeof value === 'string' ||
          typeof value === 'number' ||
          typeof value === 'boolean' ||
          (Array.isArray(value) && value.every((v) => typeof v === 'string'))
        ) {
          entities[key] = value as string | number | boolean | string[];
        }
      }
    }

    // 5. Suggested response validation
    const suggestedResponse =
      typeof payload.suggestedResponse === 'string' &&
      payload.suggestedResponse.trim().length > 0
        ? payload.suggestedResponse.trim()
        : null;

    // 6. isSupported validation: strictly false if not canonical Baseer intent
    const isSupported =
      isCanonical &&
      (typeof payload.isSupported === 'boolean'
        ? payload.isSupported
        : finalIntent !== 'UNKNOWN');

    return {
      intent: finalIntent,
      confidence: normalizedConfidence,
      entities,
      requiresClarification,
      suggestedResponse,
      isSupported,
    };
  }
}
