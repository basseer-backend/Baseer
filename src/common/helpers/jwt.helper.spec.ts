import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  signAccessToken,
  signRefreshToken,
  validateJwtSigningKeys,
  verifyAccessToken,
  verifyRefreshToken,
} from './jwt.helper';

describe('JWT signing configuration', () => {
  const sharedKey = 'shared-jwt-key-for-tests-over-32-bytes';
  const accessKey = 'access-jwt-key-for-tests-over-32-bytes';
  const refreshKey = 'refresh-jwt-key-for-tests-over-32-bytes';

  beforeEach(() => {
    vi.stubEnv('JWT_SECRET', undefined);
    vi.stubEnv('JWT_ACCESS_SECRET', undefined);
    vi.stubEnv('JWT_REFRESH_SECRET', undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('requires configured signing keys', () => {
    expect(validateJwtSigningKeys).toThrow('Set JWT_ACCESS_SECRET or JWT_SECRET.');
    vi.stubEnv('JWT_ACCESS_SECRET', accessKey);
    expect(validateJwtSigningKeys).toThrow('Set JWT_REFRESH_SECRET or JWT_SECRET.');
  });

  it.each([
    '   ',
    'your_jwt_secret',
    'baseer-assistive-ai-default-secret-key-32-chars-long',
    'baseer-assistive-ai-default-refresh-secret-key-32-chars-long',
  ])('rejects an unusable shared signing key', (key) => {
    vi.stubEnv('JWT_SECRET', key);
    expect(validateJwtSigningKeys).toThrow(/JWT_SECRET must be a non-placeholder/);
  });

  it('rejects an explicitly blank dedicated key even when the shared key is set', () => {
    vi.stubEnv('JWT_SECRET', sharedKey);
    vi.stubEnv('JWT_REFRESH_SECRET', ' ');
    expect(validateJwtSigningKeys).toThrow(/JWT_REFRESH_SECRET must be a non-placeholder/);
  });

  it('uses the configured dedicated access key consistently when a shared key is also set', () => {
    vi.stubEnv('JWT_SECRET', sharedKey);
    vi.stubEnv('JWT_ACCESS_SECRET', accessKey);
    vi.stubEnv('JWT_REFRESH_SECRET', refreshKey);
    expect(validateJwtSigningKeys).not.toThrow();

    const accessToken = signAccessToken({ sub: 'user-1' });
    expect(verifyAccessToken(accessToken)).toMatchObject({ sub: 'user-1', type: 'access' });
    expect(verifyRefreshToken(signRefreshToken({ sub: 'user-1' }))).toMatchObject({
      sub: 'user-1', type: 'refresh', jti: expect.any(String),
    });
  });
});
