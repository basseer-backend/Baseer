import { ConfigService } from '@nestjs/config';
import { AppErrorCode } from '../../common/constants/error-codes';
import { InferenceError } from './inference.types';

const VALID_APP_ERROR_CODES = new Set<string>(Object.values(AppErrorCode));

const RETRYABLE_AI_ERRORS = new Set<AppErrorCode>([
  AppErrorCode.SERVICE_UNAVAILABLE,
  AppErrorCode.REQUEST_TIMEOUT,
  AppErrorCode.TOO_MANY_REQUESTS,
]);

export function ensureImageDataUri(imageBase64: string): string {
  const trimmed = imageBase64.trim();
  if (/^data:image\/(jpeg|jpg|png);base64,/i.test(trimmed)) {
    return trimmed;
  }
  const mime = trimmed.startsWith('iVBOR') ? 'image/png' : 'image/jpeg';
  return `data:${mime};base64,${trimmed}`;
}

export function resolveAiEndpoint(
  config: ConfigService,
  overrideUrlKey: string,
  defaultPath: string,
  overridePathKey?: string,
): string | undefined {
  const base =
    config.get<string>(overrideUrlKey)?.trim() ||
    config.get<string>('AI_SERVICE_URL')?.trim();

  if (!base) {
    return undefined;
  }

  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new Error(`Invalid URL in ${overrideUrlKey} / AI_SERVICE_URL`);
  }

  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(`Unsafe URL in ${overrideUrlKey} / AI_SERVICE_URL`);
  }

  const routePath =
    (overridePathKey ? config.get<string>(overridePathKey)?.trim() : undefined) ||
    defaultPath;

  if (!/^\/?[a-zA-Z0-9_/-]+$/.test(routePath)) {
    throw new Error(`Invalid AI route path: ${routePath}`);
  }

  url.pathname =
    url.pathname.replace(/\/+$/, '') + '/' + routePath.replace(/^\//, '');
  return url.href;
}

export function resolveAiTimeoutMs(
  config: ConfigService,
  key: string,
  fallbackMs: number,
): number {
  const raw = config.get<string>(key)?.trim();
  if (!raw) {
    return fallbackMs;
  }
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid timeout value in ${key}`);
  }
  return parsed;
}

export function mapAiErrorCode(rawCode: unknown, status: number): AppErrorCode {
  if (typeof rawCode === 'string' && VALID_APP_ERROR_CODES.has(rawCode)) {
    return rawCode as AppErrorCode;
  }
  if (status === 408 || status === 504) {
    return AppErrorCode.REQUEST_TIMEOUT;
  }
  if (status === 413) {
    return AppErrorCode.FILE_TOO_LARGE;
  }
  if (status === 429) {
    return AppErrorCode.TOO_MANY_REQUESTS;
  }
  if (status === 400 || status === 422) {
    return AppErrorCode.VALIDATION_FAILED;
  }
  return AppErrorCode.SERVICE_UNAVAILABLE;
}

export async function postAiInferenceJson<T>(options: {
  endpoint: string;
  body: Record<string, unknown>;
  timeoutMs: number;
  apiKey?: string;
}): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (options.apiKey) {
    headers['X-API-Key'] = options.apiKey;
  }

  let response: Response;
  try {
    response = await fetch(options.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(options.body),
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new InferenceError('timeout', AppErrorCode.REQUEST_TIMEOUT, true);
    }
    throw new InferenceError('connection', AppErrorCode.SERVICE_UNAVAILABLE, true);
  } finally {
    clearTimeout(timer);
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new InferenceError(
      'invalid_response',
      AppErrorCode.SERVICE_UNAVAILABLE,
      response.status >= 500,
    );
  }

  if (!response.ok) {
    const errObj =
      parsed && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>)
        : {};
    const code = mapAiErrorCode(errObj.errorCode, response.status);
    throw new InferenceError(
      'execution',
      code,
      RETRYABLE_AI_ERRORS.has(code),
    );
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (parsed as Record<string, unknown>).success !== true ||
    !(parsed as Record<string, unknown>).data ||
    typeof (parsed as Record<string, unknown>).data !== 'object'
  ) {
    throw new InferenceError(
      'invalid_response',
      AppErrorCode.SERVICE_UNAVAILABLE,
      false,
    );
  }

  return (parsed as { data: T }).data;
}
