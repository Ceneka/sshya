import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readUpdateCheck } from './check';
import { upgradeCommand } from './command';

const ENV_KEYS = ['SSHYA_DB', 'SSHYA_UPDATE_URL', 'SSHYA_JSON'] as const;
let savedEnv: Record<string, string | undefined>;
let tempDir: string;
let originalExitCode: number | string | undefined;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-upgrade-command-test-'));
  process.env.SSHYA_DB = path.join(tempDir, 'sshm.json');
  originalExitCode = process.exitCode;
  process.exitCode = 0;
});

afterEach(() => {
  process.exitCode = originalExitCode ?? 0;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const registryFetch = (latest: string): typeof fetch =>
  (async () => new Response(JSON.stringify({ latest }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })) as unknown as typeof fetch;

const failingFetch = (message = 'offline'): typeof fetch =>
  (async () => {
    throw new Error(message);
  }) as unknown as typeof fetch;

const captureJsonOutput = async (run: () => Promise<void>): Promise<any> => {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await run();
  } finally {
    process.stdout.write = originalWrite as typeof process.stdout.write;
  }
  return JSON.parse(chunks.join(''));
};

const captureConsole = async (run: () => Promise<void>): Promise<{ out: string; err: string }> => {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    err.push(args.map(String).join(' '));
  };
  try {
    await run();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return { out: out.join('\n'), err: err.join('\n') };
};

const npmEntry = '/usr/lib/node_modules/sshya/dist/index.js';
const npxEntry = '/home/u/.npm/_npx/abc/node_modules/sshya/dist/index.js';

const fakeSpawnSync = (result: { status?: number | null; error?: Error } = { status: 0 }) => {
  const calls: Array<{ command: string; args: string[]; options: unknown }> = [];
  const spawnImpl = ((command: string, args: string[], options: unknown) => {
    calls.push({ command, args, options });
    return result;
  }) as unknown as typeof import('child_process').spawnSync;
  return { calls, spawnImpl };
};

describe('sshya upgrade', () => {
  test('--check --json reports versions, install method, and command from the registry', async () => {
    const payload = await captureJsonOutput(() =>
      upgradeCommand({
        json: true,
        check: true,
        version: '0.10.0',
        entryPath: npmEntry,
        env: {},
        now: 1000,
        fetchImpl: registryFetch('0.11.0'),
      }));

    expect(payload).toEqual({
      ok: true,
      current: '0.10.0',
      latest: '0.11.0',
      updateAvailable: true,
      installMethod: 'npm',
      command: 'npm i -g sshya@latest',
    });
    expect(readUpdateCheck()).toMatchObject({ checkedAt: 1000, latest: '0.11.0' });
  });

  test('--json reports up to date without running anything', async () => {
    const payload = await captureJsonOutput(() =>
      upgradeCommand({
        json: true,
        yes: true,
        version: '0.10.0',
        entryPath: npmEntry,
        env: {},
        fetchImpl: registryFetch('0.10.0'),
      }));
    expect(payload).toEqual({
      ok: true,
      current: '0.10.0',
      latest: '0.10.0',
      updateAvailable: false,
      installMethod: 'npm',
      command: 'npm i -g sshya@latest',
    });
    expect(process.exitCode).toBe(0);
  });

  test('registry failure returns update_check_failed JSON and exit code 1', async () => {
    const payload = await captureJsonOutput(() =>
      upgradeCommand({
        json: true,
        version: '0.10.0',
        entryPath: npmEntry,
        env: {},
        now: 2000,
        fetchImpl: failingFetch('network down'),
      }));

    expect(payload).toMatchObject({
      ok: false,
      error: 'network down',
      errorKind: 'update_check_failed',
    });
    expect(payload.hint).toBeTruthy();
    expect(process.exitCode).toBe(1);
    expect(readUpdateCheck()).toMatchObject({ checkedAt: 2000, lastError: 'network down' });
  });

  test('human output reports up to date and does not spawn even with --yes', async () => {
    const { calls, spawnImpl } = fakeSpawnSync();
    const { out, err } = await captureConsole(() =>
      upgradeCommand({
        yes: true,
        version: '0.10.0',
        entryPath: npmEntry,
        env: {},
        fetchImpl: registryFetch('0.10.0'),
        spawnImpl,
      }));
    expect(err).toBe('');
    expect(out).toContain('up to date');
    expect(calls).toHaveLength(0);
  });

  test('--yes spawns the detected package manager command with inherited stdio', async () => {
    const { calls, spawnImpl } = fakeSpawnSync({ status: 0 });
    const { out } = await captureConsole(() =>
      upgradeCommand({
        yes: true,
        version: '0.10.0',
        entryPath: npmEntry,
        env: {},
        fetchImpl: registryFetch('0.11.0'),
        spawnImpl,
      }));
    expect(out).toContain('npm i -g sshya@latest');
    expect(calls).toEqual([{
      command: 'npm',
      args: ['i', '-g', 'sshya@latest'],
      options: { stdio: 'inherit' },
    }]);
    expect(process.exitCode).toBe(0);
  });

  test('a non-zero package manager exit code is passed through', async () => {
    const { calls, spawnImpl } = fakeSpawnSync({ status: 7 });
    await captureConsole(() =>
      upgradeCommand({
        yes: true,
        version: '0.10.0',
        entryPath: npmEntry,
        env: {},
        fetchImpl: registryFetch('0.11.0'),
        spawnImpl,
      }));
    expect(calls).toHaveLength(1);
    expect(process.exitCode).toBe(7);
  });

  test('npx/unknown installs do not run anything on --yes; they print advice and exit 0', async () => {
    const cases: Array<[string, string]> = [
      [npxEntry, 'restart the MCP server'],
      ['/$bunfs/root/sshya', 'Update: npm i -g sshya@latest'],
    ];
    for (const [entryPath, expected] of cases) {
      const { calls, spawnImpl } = fakeSpawnSync();
      process.exitCode = 0;
      const { out } = await captureConsole(() =>
        upgradeCommand({
          yes: true,
          version: '0.10.0',
          entryPath,
          env: {},
          fetchImpl: registryFetch('0.11.0'),
          spawnImpl,
        }));
      expect(calls).toHaveLength(0);
      expect(out).toContain(expected);
      expect(process.exitCode).toBe(0);
    }
  });

  test('--check does not run --yes even for auto-updatable installs', async () => {
    const { calls, spawnImpl } = fakeSpawnSync();
    const { out } = await captureConsole(() =>
      upgradeCommand({
        check: true,
        yes: true,
        version: '0.10.0',
        entryPath: npmEntry,
        env: {},
        fetchImpl: registryFetch('0.11.0'),
        spawnImpl,
      }));
    expect(calls).toHaveLength(0);
    expect(out).toContain('sshya upgrade --yes');
  });
});
