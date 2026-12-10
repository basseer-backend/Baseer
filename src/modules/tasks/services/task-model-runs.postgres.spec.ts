import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../../../common/redis/redis.service';
import { RedisTaskStoreService } from './redis-task-store.service';
import { ModelRunReconciler } from './model-run-reconciler.service';
import { TaskExecutionRepository } from '../../../database/repositories/task-execution.repository';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppErrorCode } from '../../../common/constants/error-codes';
import { databaseEntities } from '../../../database/entities';
import { TaskExecution } from '../../../database/entities/task-execution.entity';
import { TaskModelRun } from '../../../database/entities/task-model-run.entity';
import { User } from '../../../database/entities/user.entity';
import { TaskModelRunRepository } from '../../../database/repositories/task-model-run.repository';
import { TaskStatus } from '../enums/task-status.enum';
import { TaskModelRunsService } from './task-model-runs.service';

const port = process.env.BASEER_TEST_POSTGRES_PORT;

describe.skipIf(!port)('model invocation records in isolated PostgreSQL', () => {
  let db: DataSource;
  let service: TaskModelRunsService;
  let userId: string;
  let taskId: string;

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
    const users = db.getRepository(User);
    userId = (await users.save(users.create({ isGuest: true }))).id;
    const tasks = db.getRepository(TaskExecution);
    taskId = (await tasks.save(tasks.create({
      userId,
      requestId: randomUUID(),
      clientTaskId: randomUUID(),
      taskType: 'OCR_DOCUMENT',
    }))).id;
    service = new TaskModelRunsService(new TaskModelRunRepository(db.getRepository(TaskModelRun)), { saveRunEnd: vi.fn(), acknowledgeRunEnd: vi.fn() });
  });

  afterAll(async () => {
    if (db?.isInitialized) {
      try {
        if (userId) await db.getRepository(User).delete(userId);
      } finally {
        await db.destroy();
      }
    }
  });

  it.skipIf(!process.env.BASEER_TEST_REDIS_PORT || !Number(process.env.BASEER_TEST_REDIS_DB)).each(['winner-first', 'end-first'])(
    'recovers every measured end and only the accepted winner (%s)', async (order) => {
      const client = new Redis({ host: '127.0.0.1', port: Number(process.env.BASEER_TEST_REDIS_PORT),
        db: Number(process.env.BASEER_TEST_REDIS_DB) });
      const prefix = `baseer:test:receipt:${randomUUID()}:`;
      const store = new RedisTaskStoreService(new RedisService(client), new ConfigService({ REDIS_KEY_PREFIX: prefix }));
      const tasks = db.getRepository(TaskExecution);
      const task = await tasks.save(tasks.create({ userId, requestId: randomUUID(),
        clientTaskId: randomUUID(), taskType: 'OCR_DOCUMENT' }));
      const repo = new TaskModelRunRepository(db.getRepository(TaskModelRun));
      const runs = new TaskModelRunsService(repo, store);
      const recovery = new ModelRunReconciler(store, runs, new TaskExecutionRepository(tasks));
      const input = 'PRIVATE-OCR-INPUT-4762';
      const output = 'PRIVATE-OCR-OUTPUT-8311';
      const secret = 'sk-proj-test-SECRET-8492';
      const call = vi.fn(async (report: (value: unknown) => void) => {
        await new Promise(resolve => setTimeout(resolve, 12));
        report('provider-v4.2');
        return { extractedText: output, transcript: input, token: secret };
      });
      const timeoutId = randomUUID();
      const timedOut = vi.fn(async () => { throw new DOMException(input, 'TimeoutError'); });
      const endKey = prefix + 'model-run-ends';
      try {
        const reservation = { id: randomUUID(), taskExecutionId: task.id, modelKey: 'ocr-document-reading-demo',
          runRole: 'primary', status: TaskStatus.PENDING, versionLabel: null, versionSource: null };
        await repo.reserve(reservation); // crash before calling adapter
        await expect(runs.invoke(task.id, { modelKey: 'ocr-document-reading-demo', attemptId: reservation.id }, call))
          .rejects.toThrow(AppErrorCode.SERVICE_UNAVAILABLE);
        expect(call).not.toHaveBeenCalled();
        await store.createTask({ ...task, status: TaskStatus.PROCESSING, result: null,
          createdAt: new Date().toISOString(), completedAt: null });
        const writes = vi.spyOn(repo, 'updateMany');
        for (let i = 0; i < 3; i++) writes.mockRejectedValueOnce(new Error('DB unavailable'));
        const first = await runs.invoke(task.id, { modelKey: 'ocr-document-reading-demo',
          configuredVersion: 'local-v1', trustedVersions: ['provider-v4.2', 'local-v1'] }, call);
        await expect(runs.invoke(task.id, { modelKey: 'ocr-document-reading-demo', attemptId: timeoutId }, timedOut))
          .rejects.toThrow(AppErrorCode.REQUEST_TIMEOUT);
        const other = await runs.invoke(task.id, { modelKey: 'ocr-document-reading-demo' }, call);
        const rawEnds = await client.hgetall(endKey);
        expect(Object.keys(rawEnds).sort()).toEqual([first.runId, other.runId, timeoutId].sort());
        for (const raw of Object.values(rawEnds)) {
          expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['taskId', 'runId', 'startedAt', 'completedAt',
            'processingTimeMs', 'status', 'errorCode', 'versionLabel', 'versionSource'].sort());
          for (const value of [input, output, secret, userId]) expect(raw).not.toContain(value);
        }
        expect(JSON.parse(rawEnds[first.runId])).toMatchObject({ status: TaskStatus.COMPLETED,
          versionLabel: 'provider-v4.2', versionSource: 'provider', errorCode: null });
        expect(JSON.parse(rawEnds[first.runId]).processingTimeMs).toBeGreaterThan(0);
        expect(JSON.parse(rawEnds[timeoutId])).toMatchObject({ status: TaskStatus.FAILED,
          errorCode: AppErrorCode.REQUEST_TIMEOUT, versionSource: null, versionLabel: null });
        expect((await repo.findById(first.runId))?.status).toBe(TaskStatus.PENDING);
        await recovery.reconcileWinners();
        expect(await repo.count({ where: { taskExecutionId: task.id, suppliedFinalAnswer: true } })).toBe(0);
        const [accepted, duplicate] = await Promise.all([
          store.completeWithResult(task.id, first.result, 10, first.runId),
          store.completeWithResult(task.id, other.result, 20, other.runId),
        ]);
        expect(accepted.modelRunId).toBe(first.runId);
        expect(duplicate.modelRunId).toBe(accepted.modelRunId);
        await client.del(prefix + task.id); // metadata receipt must outlive polling
        vi.spyOn(store, 'scanWinnerReceipts').mockRejectedValueOnce(new Error('Redis unavailable'));
        await expect(recovery.reconcileWinners()).rejects.toThrow();
        expect(await repo.count({ where: { taskExecutionId: task.id, suppliedFinalAnswer: true } })).toBe(0);
        if (order === 'winner-first') await recovery.reconcileWinners();
        // Simulate interruption after a successful DB update but before Redis acknowledgement.
        vi.spyOn(store, 'acknowledgeRunEnd').mockRejectedValueOnce(new Error('Interrupted'));
        await recovery.reconcileRunEnds();
        expect(await client.hlen(endKey)).toBe(1);
        if (order === 'end-first') await recovery.reconcileWinners();
        await Promise.all([recovery.reconcile(), recovery.reconcile()]);
        await recovery.reconcile();
        expect(await repo.findById(accepted.modelRunId!)).toMatchObject({
          status: TaskStatus.COMPLETED, suppliedFinalAnswer: true });
        expect(await repo.count({ where: { taskExecutionId: task.id, suppliedFinalAnswer: true } })).toBe(1);
        await expect(runs.markFinalAnswer(task.id, randomUUID())).rejects.toThrow('could not be reconciled');
        await expect(runs.markFinalAnswer(task.id, other.runId, new Date())).rejects.toThrow();
        expect(await repo.findById(reservation.id)).toMatchObject({ status: TaskStatus.PENDING, suppliedFinalAnswer: false });
        expect(call).toHaveBeenCalledTimes(2);
        expect(timedOut).toHaveBeenCalledTimes(1);
        expect(await client.exists(endKey)).toBe(0);
        for (const [id, raw] of Object.entries(rawEnds)) {
          const e = JSON.parse(raw);
          const [row] = await db.query('SELECT * FROM task_model_runs WHERE id = $1 AND task_execution_id = $2', [id, task.id]);
          expect(row).toMatchObject({ status: e.status, error_code: e.errorCode, version_label: e.versionLabel,
            version_source: e.versionSource, processing_time_ms: e.processingTimeMs, created_at: new Date(e.startedAt),
            completed_at: new Date(e.completedAt), supplied_final_answer: id === first.runId });
          for (const value of [input, output, secret, userId]) expect(JSON.stringify(row)).not.toContain(value);
        }
        expect(await client.exists(prefix + 'model-run-winners')).toBe(0);
      } finally {
        await client.del(prefix + task.id, prefix + 'model-run-winners', endKey);
        await client.quit();
        await tasks.delete(task.id);
      }
    });

  it('stores only allowed metadata for failures, timeouts and a successful fallback', async () => {
    const prompt = 'PRIVATE INPUT for test 4762';
    const answer = 'PRIVATE ANSWER for test 3758';
    const providerError = Object.assign(new Error(prompt), { code: 'ECONNRESET' });
    const timeout = new DOMException(prompt, 'TimeoutError');
    const primary = { modelKey: 'ocr-document-reading-demo', trustedVersions: ['local-v2', 'sk-proj-sensitive-test-458291'], configuredVersion: 'local-v2' };

    const failingAdapter = async (input: string) => {
      expect(input).toBe(prompt);
      throw providerError;
    };
    await expect(service.invoke(taskId, primary, async (reportVersion) => {
      reportVersion(prompt);
      reportVersion('sk-proj-sensitive-test-458291');
      return failingAdapter(prompt);
    })).rejects.toThrow(AppErrorCode.SERVICE_UNAVAILABLE);
    await expect(service.invoke(taskId, { modelKey: 'ocr-document-reading-demo' }, async () => {
      throw timeout;
    })).rejects.toThrow(AppErrorCode.REQUEST_TIMEOUT);
    const successfulAdapter = async (input: string) => {
      expect(input).toBe(prompt);
      return { extractedText: answer, providerPayload: { transcript: prompt } };
    };
    const successful = await service.invoke(taskId, {
      modelKey: 'ocr-document-reading-demo', trustedVersions: ['local-v1', 'provider-v3.2'], configuredVersion: 'local-v1', role: 'fallback',
    }, async (reportVersion) => {
      const response = await successfulAdapter(prompt);
      reportVersion('provider-v3.2');
      return response;
    });
    expect(successful.result.extractedText).toBe(answer);
    expect(successful.runId).not.toBeNull();
    await service.markFinalAnswer(taskId, successful.runId!);

    const rows: TaskModelRun[] = await db.getRepository(TaskModelRun)
      .findBy({ taskExecutionId: taskId });
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        modelKey: 'ocr-document-reading-demo', status: TaskStatus.FAILED, versionLabel: 'local-v2',
        versionSource: 'configured', errorCode: AppErrorCode.SERVICE_UNAVAILABLE,
        suppliedFinalAnswer: false,
      }),
      expect.objectContaining({
        modelKey: 'ocr-document-reading-demo', status: TaskStatus.FAILED, versionLabel: null,
        versionSource: null, errorCode: AppErrorCode.REQUEST_TIMEOUT,
        suppliedFinalAnswer: false,
      }),
      expect.objectContaining({
        id: successful.runId, modelKey: 'ocr-document-reading-demo', runRole: 'fallback',
        status: TaskStatus.COMPLETED, versionLabel: 'provider-v3.2',
        versionSource: 'provider', errorCode: null, suppliedFinalAnswer: true,
      }),
    ]));
    for (const row of rows) {
      expect(row.createdAt).toBeInstanceOf(Date);
      expect(row.processingTimeMs).toBeGreaterThanOrEqual(0);
      expect(row.completedAt!.getTime() - row.createdAt.getTime()).toBe(row.processingTimeMs);
      expect(row.confidence).toBeNull();
    }
    const stored = await db.query('SELECT * FROM task_model_runs WHERE task_execution_id = $1', [taskId]);
    for (const privateValue of [prompt, answer, userId, 'sk-proj-sensitive-test-458291']) {
      expect(JSON.stringify(stored)).not.toContain(privateValue);
    }
    await db.getRepository(TaskExecution).delete(taskId);
    expect(await db.getRepository(TaskModelRun).countBy({ taskExecutionId: taskId })).toBe(0);
  });
});
