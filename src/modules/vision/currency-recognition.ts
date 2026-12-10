import { InferenceError } from '../inference/inference.types';
import { AppErrorCode } from '../../common/constants/error-codes';
import { CurrencyResultDto, EgyptianBanknote } from './dto/currency-result.dto';

export const CURRENCY_PROVIDER = Symbol('CURRENCY_PROVIDER');

/** Internal adapter boundary. No Python wire format or calibrated threshold is assumed. */
export interface CurrencyProvider {
  readonly minimumConfidence: number;
  predict(imageBase64: string): Promise<unknown>;
}

export type CurrencyLanguage = 'ar-EG' | 'en-US';

const messages = {
  'ar-EG': {
    uncertain: 'لم أتمكن من تحديد فئة الورقة بثقة. جرّب تصويرها بإضاءة أفضل مع إظهارها بالكامل.',
    notice: 'الخدمة تقدّر فئة الورقة من الصورة ولا تتحقق من أصالتها.',
    amount: (value: number) => `الفئة المقدّرة: ${value} جنيه مصري.`,
  },
  'en-US': {
    uncertain: 'I could not identify the denomination confidently. Try better lighting and show the whole banknote.',
    notice: 'This feature estimates the banknote denomination from the image. It cannot verify whether the banknote is genuine.',
    amount: (value: number) => `Estimated denomination: ${value} Egyptian pounds.`,
  },
};

export function currencyResult(raw: unknown, minimumConfidence: number, language: CurrencyLanguage): CurrencyResultDto {
  if (!isScore(minimumConfidence)) throw new InferenceError('unconfigured', AppErrorCode.SERVICE_UNAVAILABLE, false);
  const invalid = () => new InferenceError('invalid_response', AppErrorCode.SERVICE_UNAVAILABLE, false);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid();
  const { kind, currency, denomination, confidence, condition } = raw as Record<string, unknown>;
  const copy = messages[language];
  const uncertain: CurrencyResultDto = {
    status: 'uncertain', denomination: null, currency: null,
    spokenAnnouncement: copy.uncertain + ' ' + copy.notice,
    condition: null, confidence: null, disclaimer: copy.notice,
  };
  if (kind === 'no_banknote' || kind === 'unsupported' || kind === 'uncertain') return uncertain;
  if (kind !== 'candidate' || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) ||
      typeof denomination !== 'number' || !Number.isFinite(denomination) || denomination <= 0 || !isScore(confidence)) throw invalid();
  if (currency !== 'EGP' || !Object.values(EgyptianBanknote).includes(denomination) || confidence < minimumConfidence) return uncertain;
  return {
    status: 'recognized', denomination, currency,
    spokenAnnouncement: copy.amount(denomination) + ' ' + copy.notice,
    // Never pass provider prose (including authenticity claims) through to the client.
    condition: condition === 'New Banknote' ? condition : null,
    confidence, disclaimer: copy.notice,
  };
}

export function isScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}
