import { ChildProcess, execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';

const runFile = promisify(execFile);
const root = process.cwd();

export function requiredNumber(name: string, min: number, max: number): number {
  const value = Number(process.env[name]);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      `Set ${name} to an integer between ${min} and ${max} for the isolated E2E services.`,
    );
  }
  return value;
}

export function appEnvironment(
  directory: string,
  redis: { host: string; port: number; db: number; password?: string },
  upstream: number,
): NodeJS.ProcessEnv {
  return {
    // Keep the OS environment for Node and native dependencies, and supply app
    // settings explicitly so no developer or deployed service is contacted.
    SystemRoot: process.env.SystemRoot,
    PATH: process.env.PATH,
    TEMP: directory,
    TMP: directory,
    TMPDIR: directory,
    NODE_COMPILE_CACHE: resolve(directory, 'node-compile-cache'),
    NODE_ENV: 'test',
    PORT: '0',
    DB_HOST: '127.0.0.1',
    DB_PORT: String(requiredNumber('BASEER_E2E_DB_PORT', 1, 65535)),
    DB_USERNAME: 'baseer_test',
    DB_PASSWORD: process.env.BASEER_E2E_DB_PASSWORD || 'local-e2e-only',
    DB_DATABASE: 'baseer_e2e',
    DB_SYNCHRONIZE: 'false',
    DB_LOGGING: 'false',
    REDIS_HOST: redis.host,
    REDIS_PORT: String(redis.port),
    REDIS_DB: String(redis.db),
    REDIS_PASSWORD: redis.password ?? '',
    REDIS_KEY_PREFIX: `baseer:e2e:${randomUUID()}:`,
    OBSERVE_APP_KEY: '',
    OBSERVE_APP_SECRET: '',
    DELETION_HMAC_SECRET: randomBytes(32).toString('hex'),
    JWT_SECRET: randomBytes(32).toString('hex'),
    AI_VOICE_AGENT_URL: `http://127.0.0.1:${upstream}`,
    AI_VOICE_AGENT_MOCK_ENABLED: 'false',
    SPEECH_SERVICE_MOCK_ENABLED: 'false',
    BASEER_DEMO_RESULTS_ENABLED: 'false',
  };
}

export async function migrateDatabase(cwd: string, env: NodeJS.ProcessEnv) {
  try {
    await runFile(
      process.execPath,
      [
        resolve(root, 'node_modules/typeorm/cli.js'),
        'migration:run',
        '-d',
        resolve(root, 'dist/database/data-source.js'),
      ],
      { cwd, env, timeout: 25_000 },
    );
  } catch (error) {
    throw new Error('Could not apply migrations to the E2E database.', {
      cause: error,
    });
  }
}

export async function startApp(
  cwd: string,
  env: NodeJS.ProcessEnv,
  running: Set<ChildProcess>,
) {
  const child = spawn(process.execPath, ['--require', resolve(root, 'test/e2e-startup.cjs'), resolve(root, 'dist/main.js')], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.add(child);
  child.once('close', () => running.delete(child));

  let output = '';
  const port = await new Promise<number>((resolvePort, reject) => {
    const absoluteTimeout = setTimeout(() => reject(new Error(`E2E startup exceeded 120 seconds.\n${output}`)), 120_000);
    const startupTimeout = setTimeout(
      () => reject(new Error(`E2E app did not start.\n${output}`)),
      30_000,
    );
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
      const match =
        /Baseer Server running on: http:\/\/localhost:(\d+)\/api\/v1/.exec(
          output,
        );
      if (match) {
        clearTimeout(absoluteTimeout);
        clearTimeout(startupTimeout);
        resolvePort(Number(match[1]));
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('[e2e]')) startupTimeout.refresh();
      output += chunk.toString('utf8');
    });
    child.once('error', (error) => {
      clearTimeout(absoluteTimeout);
      clearTimeout(startupTimeout);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(absoluteTimeout);
      clearTimeout(startupTimeout);
      reject(new Error(`E2E app exited with code ${code}.\n${output}`));
    });
  });

  return { child, api: request(`http://127.0.0.1:${port}`) };
}

export async function stopApp(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid)
    return;
  const closed = once(child, 'close');
  child.kill();
  await closed;
}
