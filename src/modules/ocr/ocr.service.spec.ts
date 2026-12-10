import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OcrService } from './ocr.service';
import { AppErrorCode } from '../../common/constants/error-codes';
import { AppException } from '../../common/exceptions/app.exception';

describe('OcrService', () => {
  beforeEach(() => {
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  let service: OcrService;

  beforeEach(() => {
    service = new OcrService();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('readDocumentSync', () => {
    it('returns valid OcrResultDto for a normal base64 image', () => {
      const result = service.readDocumentSync('data:image/jpeg;base64,sample');
      expect(result).toMatchObject({
        detectedLanguage: 'en',
        extractedText:
          'Panadol Extra 500mg - Take 2 tablets every 8 hours after meals.',
        arabicSimplifiedText:
          'بنادول إكسترا 500 مجم - قرصين كل 8 ساعات بعد الأكل',
        confidence: 0.96,
      });
    });

    it('throws ERR_IMAGE_BLURRY for blurry trigger', () => {
      expect(() => service.readDocumentSync('blurry')).toThrowError(
        expect.objectContaining({ errorCode: AppErrorCode.IMAGE_BLURRY }),
      );
    });

    it('throws ERR_IMAGE_TOO_DARK for dark trigger', () => {
      expect(() => service.readDocumentSync('dark')).toThrowError(
        expect.objectContaining({ errorCode: AppErrorCode.IMAGE_TOO_DARK }),
      );
    });

    it('throws ERR_NO_TEXT_DETECTED for notext trigger', () => {
      expect(() => service.readDocumentSync('notext')).toThrowError(
        expect.objectContaining({ errorCode: AppErrorCode.NO_TEXT_DETECTED }),
      );
    });

    it('throws ERR_UNSUPPORTED_IMAGE_FORMAT for unsupported trigger', () => {
      expect(() => service.readDocumentSync('unsupported')).toThrowError(
        expect.objectContaining({
          errorCode: AppErrorCode.UNSUPPORTED_IMAGE_FORMAT,
        }),
      );
    });

    it('throws ERR_FILE_TOO_LARGE for toolarge trigger', () => {
      expect(() => service.readDocumentSync('toolarge')).toThrowError(
        expect.objectContaining({ errorCode: AppErrorCode.FILE_TOO_LARGE }),
      );
    });

    it('throws ERR_LOW_CONFIDENCE for lowconfidence trigger', () => {
      expect(() => service.readDocumentSync('lowconfidence')).toThrowError(
        expect.objectContaining({ errorCode: AppErrorCode.LOW_CONFIDENCE }),
      );
    });

    it('throws ERR_REQUEST_TIMEOUT for timeout trigger', () => {
      expect(() => service.readDocumentSync('timeout')).toThrowError(
        expect.objectContaining({ errorCode: AppErrorCode.REQUEST_TIMEOUT }),
      );
    });

    it('throws ERR_SERVICE_UNAVAILABLE for transient_failure trigger', () => {
      expect(() => service.readDocumentSync('transient_failure')).toThrowError(
        expect.objectContaining({ errorCode: AppErrorCode.SERVICE_UNAVAILABLE }),
      );
    });
  });

  describe('isRetryableError', () => {
    it('returns false for permanent deterministic input errors', () => {
      expect(
        service.isRetryableError(new AppException(AppErrorCode.IMAGE_BLURRY)),
      ).toBe(false);
      expect(
        service.isRetryableError(
          new AppException(AppErrorCode.NO_TEXT_DETECTED),
        ),
      ).toBe(false);
      expect(
        service.isRetryableError(
          new AppException(AppErrorCode.VALIDATION_FAILED),
        ),
      ).toBe(false);
      expect(
        service.isRetryableError(
          new AppException(AppErrorCode.FILE_TOO_LARGE),
        ),
      ).toBe(false);
      expect(
        service.isRetryableError(
          new AppException(AppErrorCode.UNSUPPORTED_IMAGE_FORMAT),
        ),
      ).toBe(false);
    });

    it('returns true for transient infrastructure and network errors', () => {
      expect(
        service.isRetryableError(
          new AppException(AppErrorCode.REQUEST_TIMEOUT),
        ),
      ).toBe(true);
      expect(
        service.isRetryableError(
          new AppException(AppErrorCode.SERVICE_UNAVAILABLE),
        ),
      ).toBe(true);
      expect(service.isRetryableError({ code: 'ECONNRESET' })).toBe(true);
      expect(service.isRetryableError({ code: 'ETIMEDOUT' })).toBe(true);
    });
  });
});
