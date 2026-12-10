import { MigrationInterface, QueryRunner } from 'typeorm';

export class LogModelInvocations20261209120001 implements MigrationInterface {
  name = 'LogModelInvocations20261209120001';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE task_model_runs
        ALTER COLUMN model_version_id DROP NOT NULL,
        ADD COLUMN model_key varchar(96),
        ADD COLUMN version_label varchar(96),
        ADD COLUMN version_source varchar(10),
        ADD COLUMN supplied_final_answer boolean NOT NULL DEFAULT false,
        ADD CONSTRAINT ck_task_model_runs_version_source CHECK (
          (version_label IS NULL AND version_source IS NULL)
          OR (version_label IS NOT NULL AND version_source IS NOT NULL
              AND version_source IN ('provider', 'configured'))
        ),
        ADD CONSTRAINT ck_task_model_runs_final_answer CHECK (
          NOT supplied_final_answer OR status = 'COMPLETED'
        );

      DROP INDEX uq_task_model_runs_primary;
      CREATE UNIQUE INDEX uq_task_model_runs_final_answer
        ON task_model_runs (task_execution_id) WHERE supplied_final_answer;

      COMMENT ON COLUMN task_model_runs.run_role IS
        'Invocation role, primary or fallback. Retries may share the same role.';
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // PostgreSQL will reject a rollback if new rows violate the original schema.
    await queryRunner.query(`
      DROP INDEX uq_task_model_runs_final_answer;
      CREATE UNIQUE INDEX uq_task_model_runs_primary
        ON task_model_runs (task_execution_id) WHERE run_role = 'primary';

      ALTER TABLE task_model_runs
        ALTER COLUMN model_version_id SET NOT NULL,
        DROP CONSTRAINT ck_task_model_runs_final_answer,
        DROP CONSTRAINT ck_task_model_runs_version_source,
        DROP COLUMN supplied_final_answer,
        DROP COLUMN version_source,
        DROP COLUMN version_label,
        DROP COLUMN model_key;

      COMMENT ON COLUMN task_model_runs.run_role IS
        'Role of the run which is primary or fallback and each task has at most one primary run';
    `);
  }
}
