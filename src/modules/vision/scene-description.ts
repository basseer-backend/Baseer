import { InferenceError } from '../inference/inference.types';
import { AppErrorCode } from '../../common/constants/error-codes';
import type { SceneDescriptionDto } from './dto/scene-description.dto';

export const SCENE_PROVIDER = Symbol('SCENE_PROVIDER');

/** Internal adapter boundary. The public DTO does not specify a Python wire protocol. */
export interface SceneProvider {
  describe(imageBase64: string, language: 'ar-EG'): Promise<unknown>;
}

export function sceneResult(value: unknown): SceneDescriptionDto {
  const invalid = () => new InferenceError('invalid_response', AppErrorCode.SERVICE_UNAVAILABLE, false);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const { description, detectedObjects, confidence } = value as Record<string, unknown>;
  if (typeof description !== 'string' || !description.trim() ||
      !Array.isArray(detectedObjects) ||
      !detectedObjects.every(label => typeof label === 'string' && label.trim()) ||
      typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw invalid();
  }
  return { description, detectedObjects, confidence };
}
