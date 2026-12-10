import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { UserPreference } from '../../database/entities/user-preference.entity';
import { User } from '../../database/entities/user.entity';
import { UserPreferenceRepository } from '../../database/repositories/user-preference.repository';
import { UserRepository } from '../../database/repositories/user.repository';
import { AppException } from '../../common/exceptions/app.exception';
import { AppErrorCode } from '../../common/constants/error-codes';
import { UpdateUserPreferencesDto } from './dto/update-user-preferences.dto';
import { UserPreferencesResponseDto } from './dto/user-preferences-response.dto';
import {
  ConsentType,
  UpdateUserConsentsDto,
} from './dto/update-user-consents.dto';
import {
  UserConsentItemResponseDto,
  UserConsentsResponseDto,
} from './dto/user-consents-response.dto';

@Injectable()
export class PreferencesService {
  constructor(
    private readonly userPreferenceRepo: UserPreferenceRepository,
    private readonly userRepo: UserRepository,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Retrieves the current authenticated user's preferences.
   * Handles users who do not have saved preferences yet by returning the default configuration.
   */
  async getPreferences(userId: string): Promise<UserPreferencesResponseDto> {
    await this.assertUserExists(userId);

    const preference = await this.userPreferenceRepo.findByUserId(userId);

    if (!preference) {
      return this.buildDefaultPreferencesDto(userId);
    }

    return this.mapToPreferencesDto(preference);
  }

  /**
   * Creates or updates the authenticated user's preferences.
   * Supports partial updates while validating all constraints.
   */
  async updatePreferences(
    userId: string,
    dto: UpdateUserPreferencesDto,
  ): Promise<UserPreferencesResponseDto> {
    return this.dataSource.transaction(async (manager) => {
      const preference = await this.loadPreferencesForUpdate(manager, userId);
      if (dto.speechRate !== undefined) {
        preference.speechRate = dto.speechRate.toFixed(2);
      }
      preference.highContrastEnabled = dto.highContrastEnabled ?? preference.highContrastEnabled;
      preference.hapticEnabled = dto.hapticEnabled ?? preference.hapticEnabled;
      preference.hapticIntensity = dto.hapticIntensity ?? preference.hapticIntensity;
      preference.voiceWakeWordEnabled = dto.voiceWakeWordEnabled ?? preference.voiceWakeWordEnabled;
      preference.updatedAt = new Date();

      const saved = await manager.save(UserPreference, preference);
      return this.mapToPreferencesDto(saved);
    });
  }

  /**
   * Retrieves the authenticated user's consent records.
   */
  async getConsents(userId: string): Promise<UserConsentsResponseDto> {
    await this.assertUserExists(userId);

    const preference = await this.userPreferenceRepo.findByUserId(userId);

    return this.mapToConsentsDto(preference);
  }

  /**
   * Saves one or multiple consent choices in an atomic database transaction.
   *
   * Core Policy Version Rules:
   * 1. Every consent record is tied to its explicit policyVersion.
   * 2. When a new policyVersion is submitted, acceptance is NOT inherited from previous versions.
   * 3. Database check constraint ck_user_preferences_consent_record is strictly satisfied:
   *    (NOT cloudAiConsent AND NOT diagnosticAnalyticsConsent) OR (consentPolicyVersion IS NOT NULL AND consentUpdatedAt IS NOT NULL)
   */
  async updateConsents(
    userId: string,
    dto: UpdateUserConsentsDto,
  ): Promise<UserConsentsResponseDto> {
    if (!dto.consents || dto.consents.length === 0) {
      throw new AppException(
        AppErrorCode.VALIDATION_FAILED,
        'قائمة الموافقات لا يمكن أن تكون فارغة',
      );
    }

    // Verify all consents in batch reference the same target policy version
    const distinctVersions = Array.from(
      new Set(dto.consents.map((c) => c.policyVersion.trim())),
    );
    if (!distinctVersions[0]) {
      throw new AppException(AppErrorCode.VALIDATION_FAILED, 'policyVersion cannot be blank.');
    }
    if (distinctVersions.length > 1) {
      throw new AppException(
        AppErrorCode.VALIDATION_FAILED,
        'جميع بنود الموافقة في نفس الطلب يجب أن تنتمي لنفس إصدار السياسة (policyVersion)',
      );
    }

    // Verify no duplicate consent categories in the same batch
    const consentTypes = dto.consents.map((c) => c.consentType);
    if (new Set(consentTypes).size !== consentTypes.length) {
      throw new AppException(
        AppErrorCode.VALIDATION_FAILED,
        'لا يمكن تكرار نفس بند الموافقة أكثر من مرة في نفس الطلب',
      );
    }

    const targetPolicyVersion = distinctVersions[0];

    return this.dataSource.transaction(async (manager) => {
      const preference = await this.loadPreferencesForUpdate(manager, userId);

      // Policy Version Transition:
      // If the incoming policy version is different from the currently saved version,
      // reset existing consents to false so new policy versions never automatically inherit old acceptances.
      if (preference.consentPolicyVersion !== targetPolicyVersion) {
        preference.cloudAiConsent = false;
        preference.diagnosticAnalyticsConsent = false;
        preference.privacyPolicyAccepted = null;
      }

      // Apply each consent item in the batch
      for (const item of dto.consents) {
        if (item.consentType === ConsentType.CLOUD_AI) {
          preference.cloudAiConsent = item.accepted;
        } else if (item.consentType === ConsentType.DIAGNOSTICS) {
          preference.diagnosticAnalyticsConsent = item.accepted;
        } else if (item.consentType === ConsentType.PRIVACY_POLICY) {
          preference.privacyPolicyAccepted = item.accepted;
        }
      }

      const now = new Date();
      preference.consentPolicyVersion = targetPolicyVersion;
      preference.consentUpdatedAt = now;
      preference.updatedAt = now;

      // Persist in transaction
      const saved = await manager.save(UserPreference, preference);
      return this.mapToConsentsDto(saved);
    });
  }

  private async loadPreferencesForUpdate(
    manager: EntityManager,
    userId: string,
  ): Promise<UserPreference> {
    // Serialize preference writes per user, including when the preference row does not exist.
    const user = await manager.findOne(User, {
      where: { id: userId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!user) {
      throw new AppException(AppErrorCode.NOT_FOUND);
    }

    return await manager.findOne(UserPreference, { where: { userId } }) ??
      manager.create(UserPreference, {
        userId,
        speechRate: '1.00',
        highContrastEnabled: false,
        hapticEnabled: true,
        hapticIntensity: 'medium',
        voiceWakeWordEnabled: false,
        cloudAiConsent: false,
        diagnosticAnalyticsConsent: false,
        privacyPolicyAccepted: null,
        consentPolicyVersion: null,
        consentUpdatedAt: null,
      });
  }

  private mapToConsentsDto(
    preference: UserPreference | null,
  ): UserConsentsResponseDto {
    const policyVersion = preference?.consentPolicyVersion ?? null;
    const updatedAt = policyVersion
      ? preference?.consentUpdatedAt?.toISOString() ?? null
      : null;
    const privacyDecision = policyVersion ? preference?.privacyPolicyAccepted : null;
    const privacyDecisionKnown = typeof privacyDecision === 'boolean';
    const consents: UserConsentItemResponseDto[] = [
      {
        consentType: ConsentType.CLOUD_AI,
        accepted: Boolean(policyVersion && preference?.cloudAiConsent),
        policyVersion,
        updatedAt,
      },
      {
        consentType: ConsentType.DIAGNOSTICS,
        accepted: Boolean(policyVersion && preference?.diagnosticAnalyticsConsent),
        policyVersion,
        updatedAt,
      },
      {
        consentType: ConsentType.PRIVACY_POLICY,
        accepted: privacyDecision === true,
        policyVersion: privacyDecisionKnown ? policyVersion : null,
        updatedAt: privacyDecisionKnown ? updatedAt : null,
      },
    ];
    return { policyVersion, updatedAt, consents };
  }

  private async assertUserExists(userId: string): Promise<void> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppException(
        AppErrorCode.NOT_FOUND,
        'المستخدم المطلوب غير موجود في النظام',
      );
    }
  }

  private mapToPreferencesDto(
    entity: UserPreference,
  ): UserPreferencesResponseDto {
    return {
      userId: entity.userId,
      speechRate: Number(entity.speechRate),
      highContrastEnabled: entity.highContrastEnabled,
      hapticEnabled: entity.hapticEnabled,
      hapticIntensity: entity.hapticIntensity,
      voiceWakeWordEnabled: entity.voiceWakeWordEnabled,
      updatedAt: entity.updatedAt ? entity.updatedAt.toISOString() : new Date().toISOString(),
    };
  }

  private buildDefaultPreferencesDto(
    userId: string,
  ): UserPreferencesResponseDto {
    return {
      userId,
      speechRate: 1.0,
      highContrastEnabled: false,
      hapticEnabled: true,
      hapticIntensity: 'medium',
      voiceWakeWordEnabled: false,
      updatedAt: new Date().toISOString(),
    };
  }
}
