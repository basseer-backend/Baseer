import * as crypto from 'crypto';

export interface JwtPayload {
  sub?: string;
  userId?: string;
  isGuest?: boolean;
  type?: 'access' | 'refresh';
  familyId?: string;
  jti?: string;
  iat?: number;
  exp?: number;
  [key: string]: any;
}

const JWT_KEY_NAMES = ['JWT_SECRET', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'] as const;
type JwtKeyName = (typeof JWT_KEY_NAMES)[number];

const PLACEHOLDER_KEYS = new Set([
  'your_jwt_secret',
  'your_jwt_access_secret',
  'your_jwt_refresh_secret',
  'baseer-assistive-ai-default-secret-key-32-chars-long',
  'baseer-assistive-ai-default-refresh-secret-key-32-chars-long',
  'undefined-refresh-salt-key-99',
]);

function readSigningKey(name: JwtKeyName): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;

  const key = raw.trim();
  if (Buffer.byteLength(key) < 32 || PLACEHOLDER_KEYS.has(key.toLowerCase())) {
    throw new Error(`${name} must be a non-placeholder JWT signing key of at least 32 bytes.`);
  }
  return key;
}

export function getJwtAccessSecret(): string {
  const key = readSigningKey('JWT_ACCESS_SECRET') ?? readSigningKey('JWT_SECRET');
  if (!key) throw new Error('Set JWT_ACCESS_SECRET or JWT_SECRET.');
  return key;
}

export function getJwtRefreshSecret(): string {
  const dedicatedKey = readSigningKey('JWT_REFRESH_SECRET');
  if (dedicatedKey) return dedicatedKey;

  const sharedKey = readSigningKey('JWT_SECRET');
  if (!sharedKey) throw new Error('Set JWT_REFRESH_SECRET or JWT_SECRET.');
  // Keep existing refresh tokens valid when the shared key is already configured.
  return sharedKey + '-refresh-salt-key-99';
}

export function validateJwtSigningKeys(): void {
  for (const name of JWT_KEY_NAMES) readSigningKey(name);
  getJwtAccessSecret();
  getJwtRefreshSecret();
}

export function getJwtAccessExpiresIn(): number {
  const val = process.env.JWT_ACCESS_EXPIRES_IN?.trim() || process.env.JWT_EXPIRES_IN?.trim();
  if (val) {
    const parsed = parseInt(val, 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return 900; // 15 minutes default for access tokens
}

export function getJwtRefreshExpiresIn(): number {
  const val = process.env.JWT_REFRESH_EXPIRES_IN?.trim();
  if (val) {
    const parsed = parseInt(val, 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return 7 * 24 * 60 * 60; // 7 days default for refresh tokens
}

/**
 * Computes a standard SHA-256 hex digest of a token string.
 * Output is guaranteed to be a 64-character lowercase hex string matching ck_auth_sessions_hash_format.
 */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token.trim()).digest('hex').toLowerCase();
}

/**
 * Signs a payload into a standard HMAC-SHA256 (HS256) JSON Web Token.
 * Pure Node.js crypto implementation with zero external dependencies.
 */
export function signJwt(
  payload: JwtPayload,
  secret: string = getJwtAccessSecret(),
  expiresInSeconds: number = 86400,
): string {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const fullPayload: JwtPayload = {
    ...payload,
    sub: payload.sub || payload.userId || '',
    iat: payload.iat ?? now,
    exp: payload.exp ?? now + expiresInSeconds,
  };

  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const data = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(data)
    .digest('base64url');

  return `${data}.${signature}`;
}

/**
 * Verifies a JWT's structure, HMAC-SHA256 signature, and expiration timestamp.
 * Returns the decoded payload or throws an Error.
 */
export function verifyJwt(
  token: string,
  secret: string = getJwtAccessSecret(),
): JwtPayload {
  if (!token || typeof token !== 'string') {
    throw new Error('Token is missing or empty');
  }

  const parts = token.trim().split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT: must consist of 3 segments');
  }

  const [encodedHeader, encodedPayload, signature] = parts;
  const data = `${encodedHeader}.${encodedPayload}`;
  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(data)
    .digest('base64url');

  const sigBuffer = Buffer.from(signature);
  const expBuffer = Buffer.from(expectedSignature);

  if (
    sigBuffer.length !== expBuffer.length ||
    !crypto.timingSafeEqual(sigBuffer, expBuffer)
  ) {
    throw new Error('Invalid JWT signature');
  }

  const jsonString = Buffer.from(encodedPayload, 'base64url').toString('utf-8');
  const payload: JwtPayload = JSON.parse(jsonString);

  const now = Math.floor(Date.now() / 1000);
  if (payload.exp !== undefined && payload.exp < now) {
    throw new Error('JWT token has expired');
  }

  return payload;
}

/**
 * Helper to issue an Access Token.
 */
export function signAccessToken(
  payload: Omit<JwtPayload, 'type'>,
  expiresInSeconds: number = getJwtAccessExpiresIn(),
): string {
  return signJwt(
    { ...payload, type: 'access' },
    getJwtAccessSecret(),
    expiresInSeconds,
  );
}

/**
 * Helper to issue a Refresh Token.
 */
export function signRefreshToken(
  payload: Omit<JwtPayload, 'type'>,
  expiresInSeconds: number = getJwtRefreshExpiresIn(),
): string {
  return signJwt(
    { ...payload, type: 'refresh', jti: crypto.randomUUID() },
    getJwtRefreshSecret(),
    expiresInSeconds,
  );
}

/**
 * Helper to verify an Access Token.
 */
export function verifyAccessToken(token: string): JwtPayload {
  const payload = verifyJwt(token, getJwtAccessSecret());
  if (payload.type && payload.type !== 'access') {
    throw new Error('Token is not an access token');
  }
  return payload;
}

/**
 * Helper to verify a Refresh Token.
 */
export function verifyRefreshToken(token: string): JwtPayload {
  const payload = verifyJwt(token, getJwtRefreshSecret());
  if (payload.type !== 'refresh') {
    throw new Error('Token is not a refresh token');
  }
  return payload;
}
