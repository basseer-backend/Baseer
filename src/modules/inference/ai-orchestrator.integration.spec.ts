import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { ConfigService } from '@nestjs/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DataSource } from 'typeorm';
import Redis from 'ioredis';
import { RedisService } from '../../common/redis/redis.service';
import { databaseEntities } from '../../database/entities';
import { TaskExecution } from '../../database/entities/task-execution.entity';
import { TaskModelRun } from '../../database/entities/task-model-run.entity';
import { User } from '../../database/entities/user.entity';
import { TaskExecutionRepository } from '../../database/repositories/task-execution.repository';
import { TaskModelRunRepository } from '../../database/repositories/task-model-run.repository';
import { TasksService } from '../tasks/tasks.service';
import { RedisTaskStoreService } from '../tasks/services/redis-task-store.service';
import { ModelRunReconciler } from '../tasks/services/model-run-reconciler.service';
import { TaskModelRunsService } from '../tasks/services/task-model-runs.service';
import { OcrService } from '../ocr/ocr.service';
import { HttpAiVoiceAgentClient } from '../voice/clients/http-ai-agent.client';
import { AiOrchestrator } from './ai-orchestrator';
import type { InferenceRequest } from './inference.types';

describe('AI inference routing over loopback HTTP', () => {
  const requests: { path?: string; body: string }[] = [];
  const input = { text: 'private-voice-command-197', language: 'ar-EG' };
  const request = { capability: 'voice_intent', input } as const;
  let aborted = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, body });
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{');
      res.on('close', () => { aborted++; });
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(307, { location: '/private' }).end();
      return;
    }
    if (req.url === '/broken') { res.socket!.destroy(); return; }
    if (req.url === '/error') { res.writeHead(503).end('private-provider-error'); return; }
    if (req.url === '/malformed') { res.end('private-provider-error'); return; }
    if (req.url === '/invalid') { res.end('{"confidence":1}'); return; }
    res.end(JSON.stringify({ intent: 'READ_DOCUMENT', confidence: 0.8, modelVersion: 'untrusted' }));
  });
  let url: string;
  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });

  const reserve = vi.fn();
  const mockRuns = new TaskModelRunsService({ reserve } as unknown as TaskModelRunRepository,
    { saveRunEnd: vi.fn(), acknowledgeRunEnd: vi.fn() });
  function router(path: string, timeout = '2000', runs = mockRuns) {
    const config = new ConfigService({ AI_VOICE_AGENT_URL: url, AI_VOICE_AGENT_CLASSIFY_PATH: path,
      AI_VOICE_AGENT_TIMEOUT_MS: timeout });
    return new AiOrchestrator(new HttpAiVoiceAgentClient(config), new OcrService(), runs);
  }

  it.each([
    ['error', 'upstream_http', true], ['redirect', 'upstream_http', false],
    ['invalid', 'invalid_response', false], ['malformed', 'invalid_response', false],
    ['broken', 'connection', true],
  ] as const)('classifies %s with one upstream call', async (path, reason, retryable) => {
    const before = requests.length;
    const result = await router(path).infer(request);
    expect(result).toEqual({ ok: false, code: 'ERR_SERVICE_UNAVAILABLE', reason, retryable });
    expect(requests.length - before).toBe(1);
  });

  it('aborts even after headers arrive', async () => {
    const before = requests.length;
    expect(await router('slow', '350').infer(request)).toEqual({
      ok: false, reason: 'timeout', code: 'ERR_REQUEST_TIMEOUT', retryable: true,
    });
    await vi.waitFor(() => expect(aborted).toBe(1));
    expect(requests.length - before).toBe(1);
  });

  it('rejects unsupported capability or absent settings before reservation and HTTP', async () => {
    const before = requests.length;
    const empty = new ConfigService({ AI_VOICE_AGENT_URL: '' });
    const routes = new AiOrchestrator(new HttpAiVoiceAgentClient(empty), new OcrService(), mockRuns);
    const task = { taskId: randomUUID(), attemptId: randomUUID() };
    expect(await routes.infer({ capability: 'missing', input } as unknown as InferenceRequest, task))
      .toMatchObject({ ok: false, reason: 'unsupported', retryable: false });
    expect(await routes.infer(request, task)).toMatchObject({ ok: false, reason: 'unconfigured', retryable: false });
    expect(reserve).not.toHaveBeenCalled();
    expect(requests.length).toBe(before);
  });

  it('rejects invalid server settings', () => {
    expect(() => router('intent', '42ms')).toThrow('AI_VOICE_AGENT_TIMEOUT_MS');
    expect(() => router('//other.host')).toThrow('AI_VOICE_AGENT_CLASSIFY_PATH');
    expect(() => new HttpAiVoiceAgentClient(new ConfigService({ AI_VOICE_AGENT_URL: 'file:///tmp' })))
      .toThrow('AI_VOICE_AGENT_URL');
  });

  it('returns only normalized results and registry metadata', async () => {
    expect(await router('intent/classify').infer(request)).toMatchObject({
      ok: true, result: { intent: 'READ_DOCUMENT', confidence: 0.8 },
      model: { identifier: 'voice-intent-agent', version: null, versionSource: null }, runId: null,
    });
    expect(requests.at(-1)).toEqual({ path: '/intent/classify', body: JSON.stringify(input) });
  });

  it.skipIf(!process.env.BASEER_TEST_POSTGRES_PORT || !process.env.BASEER_TEST_REDIS_PORT ||
    !(Number(process.env.BASEER_TEST_INFERENCE_REDIS_DB) > 0))('completes an internal inference task with one accepted PostgreSQL run', async () => {
    const db = await new DataSource({ type: 'postgres', entities: databaseEntities, synchronize: false,
      host: '127.0.0.1', port: Number(process.env.BASEER_TEST_POSTGRES_PORT), database: 'baseer_test',
      username: 'baseer_test', password: process.env.BASEER_TEST_POSTGRES_PASSWORD }).initialize();
    const redis = new Redis({ host: '127.0.0.1', port: Number(process.env.BASEER_TEST_REDIS_PORT),
      db: Number(process.env.BASEER_TEST_INFERENCE_REDIS_DB) });
    const prefix = `baseer:test:inference:${randomUUID()}:`;
    const store = new RedisTaskStoreService(new RedisService(redis), new ConfigService({ REDIS_KEY_PREFIX: prefix }));
    const repo = new TaskExecutionRepository(db.getRepository(TaskExecution));
    const tasks = new TasksService(repo, store);
    const runs = new TaskModelRunsService(new TaskModelRunRepository(db.getRepository(TaskModelRun)), store);
    const users = db.getRepository(User);
    let userId: string | undefined;
    let taskId: string | undefined;
    try {
      userId = (await users.save(users.create({ isGuest: true }))).id;
      const { task } = await tasks.createOrGet(userId, { taskType: 'VOICE_INTENT', clientTaskId: randomUUID() });
      taskId = task.id;
      await tasks.markProcessing(taskId);
      const before = requests.length;
      const attemptId = randomUUID();
      const outcome = await router('intent/classify', '2000', runs).infer(request, { taskId, attemptId });
      if (!outcome.ok || !outcome.runId) throw new Error('Expected recorded inference');
      await tasks.markCompleted(taskId, outcome.result, undefined, outcome.runId);
      await new ModelRunReconciler(store, runs, repo).reconcile();
      expect((await tasks.getForUser(userId, taskId)).status).toBe('COMPLETED');
      expect(requests.slice(before)).toEqual([{ path: '/intent/classify', body: JSON.stringify(input) }]);
      const rows = await db.getRepository(TaskModelRun).findBy({ taskExecutionId: taskId });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: attemptId, modelKey: 'voice-intent-agent', status: 'COMPLETED',
        errorCode: null, suppliedFinalAnswer: true, versionLabel: null, versionSource: null });
      expect(JSON.stringify(rows)).not.toContain(input.text);
      expect(JSON.stringify(rows)).not.toContain('READ_DOCUMENT');
    } finally {
      if (userId) await users.delete(userId);
      if (taskId) await redis.del(prefix + taskId, prefix + 'model-run-ends', prefix + 'model-run-winners');
      await redis.quit();
      await db.destroy();
    }
  });
});
