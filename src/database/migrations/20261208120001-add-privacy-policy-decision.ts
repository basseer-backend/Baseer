import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddPrivacyPolicyDecision20261208120001 implements MigrationInterface {
  name = 'AddPrivacyPolicyDecision20261208120001';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE user_preferences ADD COLUMN privacy_policy_accepted boolean',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE user_preferences DROP COLUMN privacy_policy_accepted',
    );
  }
}
