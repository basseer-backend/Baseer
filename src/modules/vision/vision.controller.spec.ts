import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { VisionController } from './vision.controller';
import { AppErrorCode } from '../../common/constants/error-codes';

describe('VisionController', () => {
  beforeEach(() => {
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  let controller: VisionController;

  it('disables demo obstacle results in production even with the flag set', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => controller.detectObstacles({ imageBase64: 'valid-image' }))
      .toThrow(expect.objectContaining({ errorCode: AppErrorCode.SERVICE_UNAVAILABLE }));
  });

  beforeEach(() => {
    controller = new VisionController();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('should have JwtAuthGuard applied at controller class level', () => {
    const guardMetadata: any[] =
      Reflect.getMetadata('__guards__', VisionController) ?? [];
    const guardNames = guardMetadata.map((g: any) =>
      typeof g === 'function' ? g.name : g?.constructor?.name,
    );
    expect(guardNames).toContain('JwtAuthGuard');
  });

  describe('detectColor', () => {
    it('returns color result for valid input', () => {
      const result = controller.detectColor({ imageBase64: 'validimage==' });
      expect(result).toMatchObject({
        colorNameArabic: expect.any(String),
        colorNameEnglish: expect.any(String),
        hexCode: expect.stringMatching(/^#[0-9A-Fa-f]{6}$/),
        confidence: expect.any(Number),
      });
    });
  });

  describe('recognizeTrafficSign', () => {
    it('returns traffic sign result for valid input', () => {
      const result = controller.recognizeTrafficSign({ imageBase64: 'validimage==' });
      expect(result).toMatchObject({
        signName: expect.any(String),
        spokenMeaning: expect.any(String),
        confidence: expect.any(Number),
      });
    });
  });

  describe('detectFaceExpression', () => {
    it('returns face expression result for valid input', () => {
      const result = controller.detectFaceExpression({ imageBase64: 'validimage==' });
      expect(result).toMatchObject({
        expression: expect.any(String),
        spokenDescription: expect.any(String),
        confidence: expect.any(Number),
      });
    });
  });

  describe('detectObstacles', () => {
    it('returns obstacle result for valid input', () => {
      const result = controller.detectObstacles({ imageBase64: 'validimage==' });
      expect(result).toMatchObject({
        hazardDetected: expect.any(Boolean),
        hapticAlertPattern: expect.any(String),
        spokenWarning: expect.any(String),
        confidence: expect.any(Number),
      });
    });

    it('throws ERR_IMAGE_TOO_DARK for dark trigger', () => {
      expect(() => controller.detectObstacles({ imageBase64: 'dark' })).toThrowError(
        expect.objectContaining({ errorCode: 'ERR_IMAGE_TOO_DARK' }),
      );
    });
  });
});
