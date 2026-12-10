import { AppErrorCode } from '../constants/error-codes';
import { AppException } from '../exceptions/app.exception';

export function requireDemoResults(): void {
  const { NODE_ENV, BASEER_DEMO_RESULTS_ENABLED } = process.env;
  if (
    BASEER_DEMO_RESULTS_ENABLED !== 'true' ||
    (NODE_ENV !== 'development' && NODE_ENV !== 'test')
  ) {
    throw new AppException(AppErrorCode.SERVICE_UNAVAILABLE);
  }
}
