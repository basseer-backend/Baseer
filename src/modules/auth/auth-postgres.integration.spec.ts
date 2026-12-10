import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DataSource } from 'typeorm';
import { AppErrorCode } from '../../common/constants/error-codes';
import { verifyRefreshToken } from '../../common/helpers/jwt.helper';
import { databaseEntities } from '../../database/entities';
import { AuthSession } from '../../database/entities/auth-session.entity';
import { User } from '../../database/entities/user.entity';
import { UserPreference } from '../../database/entities/user-preference.entity';
import { AuthSessionRepository } from '../../database/repositories/auth-session.repository';
import { UserRepository } from '../../database/repositories/user.repository';
import { UserPreferenceRepository } from '../../database/repositories/user-preference.repository';
import { ConsentType } from '../preferences/dto/update-user-consents.dto';
import { PreferencesService } from '../preferences/preferences.service';
import { AuthService } from './auth.service';

const port = process.env.BASEER_TEST_POSTGRES_PORT;

describe.skipIf(!port)('Auth and consent with isolated PostgreSQL', () => {
  let db: DataSource;
  let auth: AuthService;
  let sessions: AuthSessionRepository;
  let preferences: PreferencesService;
  const testUsers: string[] = [];

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      host: '127.0.0.1',
      port: Number(port),
      username: 'baseer_test',
      password: process.env.BASEER_TEST_POSTGRES_PASSWORD,
      database: 'baseer_test',
      entities: databaseEntities,
      synchronize: false,
    }).initialize();
    const users = new UserRepository(db.getRepository(User));
    sessions = new AuthSessionRepository(db.getRepository(AuthSession));
    auth = new AuthService(users, sessions, db);
    preferences = new PreferencesService(
      new UserPreferenceRepository(db.getRepository(UserPreference)),
      users,
      db,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    if (db?.isInitialized) {
      try {
        if (testUsers.length) await db.getRepository(User).delete(testUsers);
      } finally {
        await db.destroy();
      }
    }
  });

  async function openGuestSession() {
    vi.stubEnv('JWT_SECRET', 'isolated-postgres-integration-test-key');
    vi.stubEnv('JWT_ACCESS_SECRET', undefined);
    vi.stubEnv('JWT_REFRESH_SECRET', undefined);
    const guest = await auth.guest({});
    testUsers.push(guest.user.id);
    return guest;
  }

  it('rotates a token immediately even when the JWT timestamps match', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const { tokens } = await openGuestSession();
    const replacement = await auth.refresh({ refreshToken: tokens.refreshToken });
    const originalClaims = verifyRefreshToken(tokens.refreshToken);
    const replacementClaims = verifyRefreshToken(replacement.refreshToken);
    expect(replacementClaims.iat).toBe(originalClaims.iat);
    expect(replacementClaims.jti).toEqual(expect.any(String));
    expect(replacementClaims.jti).not.toBe(originalClaims.jti);
  });

  it('issues exactly one replacement when both requests see the same unrotated row', async () => {
    const { user, tokens } = await openGuestSession();
    const realFind = sessions.findByRefreshTokenHash.bind(sessions);
    let arrivals = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(sessions, 'findByRefreshTokenHash').mockImplementation(async (hash) => {
      const session = await realFind(hash);
      if (++arrivals === 2) release();
      await bothRead;
      return session;
    });

    const dto = { refreshToken: tokens.refreshToken };
    const results = await Promise.allSettled([auth.refresh(dto), auth.refresh(dto)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { errorCode: AppErrorCode.UNAUTHORIZED },
    });
    const rows = await db.getRepository(AuthSession).findBy({ userId: user.id });
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.rotatedAt === null && row.revokedAt === null)).toHaveLength(1);
  });

  it('persists explicit decisions and clears them on a new policy version', async () => {
    const { user } = await openGuestSession();
    const readPrivacy = async () => (await preferences.getConsents(user.id)).consents
      .find((item) => item.consentType === ConsentType.PRIVACY_POLICY);

    for (const accepted of [true, false]) {
      await preferences.updateConsents(user.id, {
        consents: [{ consentType: ConsentType.PRIVACY_POLICY, accepted, policyVersion: '1.0' }],
      });
      expect(await readPrivacy()).toMatchObject({ accepted, policyVersion: '1.0' });
    }

    await preferences.updateConsents(user.id, {
      consents: [{ consentType: ConsentType.CLOUD_AI, accepted: true, policyVersion: '2.0' }],
    });
    expect(await readPrivacy()).toMatchObject({ accepted: false, policyVersion: null, updatedAt: null });
    const row = await db.getRepository(UserPreference).findOneByOrFail({ userId: user.id });
    expect(row.privacyPolicyAccepted).toBeNull();
    expect(row.consentPolicyVersion).toBe('2.0');
  });
});
