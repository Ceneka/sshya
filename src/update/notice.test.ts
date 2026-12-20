import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  UPDATE_ATTEMPT_BACKOFF_MS,
  UPDATE_CHECK_TTL_MS,
  clearUpdateCheck,
  getUpdateCheckPath,
  readUpdateCheck,
  writeUpdateCheck,
  type UpdateCheckState,
} from './check';
import {
  UPDATE_CHECK_COMMAND,
  backgroundUpdateCheckCommand,
  isCompiledBunEntry,
  notifyUpdateForCli,
  shouldRequestCliRefresh,
  shouldShowCliNotice,
  spawnBackgroundUpdateCheck,
} from './notice';

const ENV_KEYS = [
  'SSHYA_DB',
  'SSHYA_UPDATE_CHECK',
  'NO_UPDATE_NOTIFIER',
  'CI',
  'SSHYA_UPDATE_URL',
  'SSHYA_JSON',
] as const;
let savedEnv: Record<string, string | undefined>;
let tempDir: string;
let originalFetch: typeof fetch;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-update-notice-test-'));
  process.env.SSHYA_DB = path.join(tempDir, 'sshm.json');
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '');
const npmEntry = '/usr/lib/node_modules/sshya/dist/index.js';

const fakeSpawn = () => {
  const calls: Array<{ command: string; args: string[]; options: unknown }> = [];
  const spawnImpl = ((command: string, args: string[], options: unknown) => {
    calls.push({ command, args, options });
    return {
      on() {
        return this;
      },
      unref() {
        return this;
      },
    };
  }) as unknown as typeof spawn;
  return { calls, spawnImpl };
};

describe('CLI notice gates', () => {
  const now = 1_000_000_000;
  const base = {
    state: { checkedAt: now, latest: '0.11.0' } as UpdateCheckState,
    current: '0.10.0',
    now,
    stderrTTY: true,
    stdoutTTY: true,
    json: false,
    disabled: false,
  };

  test('shows only for an enabled human TTY with a newer cached version', () => {
    expect(shouldShowCliNotice(base)).toBe(true);
    expect(shouldShowCliNotice({ ...base, stderrTTY: false })).toBe(false);
    expect(shouldShowCliNotice({ ...base, stdoutTTY: false })).toBe(false);
    expect(shouldShowCliNotice({ ...base, json: true })).toBe(false);
    expect(shouldShowCliNotice({ ...base, disabled: true })).toBe(false);
    expect(shouldShowCliNotice({ ...base, state: { checkedAt: now, latest: '0.10.0' } })).toBe(false);
    expect(shouldShowCliNotice({ ...base, state: { checkedAt: now, latest: '0.11.0-beta.1' } })).toBe(false);
    expect(shouldShowCliNotice({ ...base, state: { checkedAt: now } })).toBe(false);
  });

  test('per-version 24 h notice throttle', () => {
    expect(shouldShowCliNotice({
      ...base,
      state: {
        ...base.state,
        cliNotifiedAt: now - 1_000,
        cliNotifiedVersion: '0.11.0',
      },
    })).toBe(false);
    expect(shouldShowCliNotice({
      ...base,
      state: {
        ...base.state,
        cliNotifiedAt: now - UPDATE_CHECK_TTL_MS,
        cliNotifiedVersion: '0.11.0',
      },
    })).toBe(true);
    expect(shouldShowCliNotice({
      ...base,
      state: {
        ...base.state,
        cliNotifiedAt: now - 1_000,
        cliNotifiedVersion: '0.10.5',
      },
    })).toBe(true);
    expect(shouldShowCliNotice({
      ...base,
      state: { ...base.state, cliNotifiedVersion: '0.10.9' },
    })).toBe(true);
  });

  test('refresh spawn gate respects TTL, attempt backoff, TTY, JSON, and disable', () => {
    const empty = { ...base, state: {} as UpdateCheckState };
    expect(shouldRequestCliRefresh(empty)).toBe(true);
    expect(shouldRequestCliRefresh({ ...empty, stderrTTY: false })).toBe(false);
    expect(shouldRequestCliRefresh({ ...empty, stdoutTTY: false })).toBe(false);
    expect(shouldRequestCliRefresh({ ...empty, json: true })).toBe(false);
    expect(shouldRequestCliRefresh({ ...empty, disabled: true })).toBe(false);
    expect(shouldRequestCliRefresh({ ...empty, state: { checkedAt: now - 1_000 } })).toBe(false);
    expect(shouldRequestCliRefresh({ ...empty, state: { checkedAt: now - UPDATE_CHECK_TTL_MS } })).toBe(true);
    expect(shouldRequestCliRefresh({
      ...empty,
      state: { lastAttemptAt: now - UPDATE_ATTEMPT_BACKOFF_MS + 1 },
    })).toBe(false);
    expect(shouldRequestCliRefresh({
      ...empty,
      state: { lastAttemptAt: now - UPDATE_ATTEMPT_BACKOFF_MS },
    })).toBe(true);
  });
});

describe('notifyUpdateForCli', () => {
  const now = 2_000_000_000;
  const baseOptions = {
    entryPath: npmEntry,
    env: {},
    now,
    version: '0.10.0',
    json: false,
    stderrTTY: true,
    stdoutTTY: true,
  };

  test('prints one dim line, records cliNotified*, and throttles repeats', async () => {
    writeUpdateCheck({ checkedAt: now, latest: '0.11.0' });
    const out: string[] = [];
    const writeStderr = (text: string) => out.push(text);

    await notifyUpdateForCli({
      ...baseOptions,
      commandName: 'list',
      writeStderr,
      spawnImpl: fakeSpawn().spawnImpl,
    });

    expect(out).toHaveLength(1);
    expect(stripAnsi(out[0]!)).toBe(
      'sshya 0.11.0 available (you have 0.10.0) · npm i -g sshya@latest\n',
    );
    expect(readUpdateCheck()).toMatchObject({
      cliNotifiedAt: now,
      cliNotifiedVersion: '0.11.0',
    });

    await notifyUpdateForCli({
      ...baseOptions,
      commandName: 'show',
      now: now + 1_000,
      writeStderr,
      spawnImpl: fakeSpawn().spawnImpl,
    });
    expect(out).toHaveLength(1);

    await notifyUpdateForCli({
      ...baseOptions,
      commandName: 'show',
      now: now + UPDATE_CHECK_TTL_MS,
      writeStderr,
      spawnImpl: fakeSpawn().spawnImpl,
    });
    expect(out).toHaveLength(2);
    expect(readUpdateCheck().cliNotifiedAt).toBe(now + UPDATE_CHECK_TTL_MS);
  });

  test('a different latest version notifies even inside the 24 h window', async () => {
    writeUpdateCheck({
      checkedAt: now,
      latest: '0.12.0',
      cliNotifiedAt: now - 1_000,
      cliNotifiedVersion: '0.11.0',
    });
    const out: string[] = [];
    await notifyUpdateForCli({
      ...baseOptions,
      writeStderr: (text: string) => out.push(text),
      spawnImpl: fakeSpawn().spawnImpl,
    });
    expect(out).toHaveLength(1);
    expect(stripAnsi(out[0]!)).toContain('sshya 0.12.0 available');
    expect(readUpdateCheck()).toMatchObject({ cliNotifiedVersion: '0.12.0' });
  });

  test('skip commands, JSON, non-TTY, and disabled runs print nothing and touch nothing', async () => {
    writeUpdateCheck({ checkedAt: now, latest: '0.11.0' });
    const out: string[] = [];
    const cases: Array<[string, Parameters<typeof notifyUpdateForCli>[0]]> = [
      ['run', { ...baseOptions, commandName: 'run' }],
      ['connect', { ...baseOptions, commandName: 'connect' }],
      ['print', { ...baseOptions, commandName: 'print' }],
      ['mcp', { ...baseOptions, commandName: 'mcp' }],
      ['export', { ...baseOptions, commandName: 'export' }],
      ['output', { ...baseOptions, commandName: 'output' }],
      ['upgrade', { ...baseOptions, commandName: 'upgrade' }],
      ['json', { ...baseOptions, json: true }],
      ['no stderr tty', { ...baseOptions, stderrTTY: false }],
      ['no stdout tty', { ...baseOptions, stdoutTTY: false }],
      ['source entry', { ...baseOptions, entryPath: '/repo/index.ts' }],
      ['env disabled', { ...baseOptions, env: { SSHYA_UPDATE_CHECK: '0' } }],
    ];
    for (const [label, options] of cases) {
      const before = fs.readFileSync(getUpdateCheckPath(), 'utf8');
      await notifyUpdateForCli({
        ...options,
        writeStderr: (text: string) => out.push(text),
        spawnImpl: fakeSpawn().spawnImpl,
      });
      expect({ label, out }).toEqual({ label, out: [] });
      expect(fs.readFileSync(getUpdateCheckPath(), 'utf8')).toBe(before);
    }

    // Disabled/non-TTY runs never create the cache file either.
    clearUpdateCheck();
    for (const options of [
      { ...baseOptions, stderrTTY: false },
      { ...baseOptions, json: true },
      { ...baseOptions, env: { CI: '1' } },
    ]) {
      await notifyUpdateForCli({
        ...options,
        commandName: 'list',
        writeStderr: (text: string) => out.push(text),
        spawnImpl: fakeSpawn().spawnImpl,
      });
      expect(fs.existsSync(getUpdateCheckPath())).toBe(false);
    }
  });

  test('stale cache records lastAttemptAt and spawns detached __update-check (throttled for 1 h)', async () => {
    const { calls, spawnImpl } = fakeSpawn();
    const env = { SSHYA_UPDATE_CHECK: '1' };
    const run = (at: number) => notifyUpdateForCli({
      ...baseOptions,
      env,
      now: at,
      commandName: 'list',
      writeStderr: () => {},
      spawnImpl,
      exists: () => true,
    });

    await run(now);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe(process.execPath);
    expect(calls[0]!.args).toEqual([npmEntry, UPDATE_CHECK_COMMAND]);
    expect(calls[0]!.options).toMatchObject({ detached: true, stdio: 'ignore', env });
    expect(readUpdateCheck().lastAttemptAt).toBe(now);

    await run(now + 1_000);
    expect(calls).toHaveLength(1);

    await run(now + UPDATE_ATTEMPT_BACKOFF_MS);
    expect(calls).toHaveLength(2);
    expect(readUpdateCheck().lastAttemptAt).toBe(now + UPDATE_ATTEMPT_BACKOFF_MS);
  });

  test('a missing entry path still records the attempt so it is not retried every run', async () => {
    const { calls, spawnImpl } = fakeSpawn();
    await notifyUpdateForCli({
      ...baseOptions,
      commandName: 'list',
      writeStderr: () => {},
      spawnImpl,
      exists: () => false,
    });
    expect(calls).toHaveLength(0);
    expect(readUpdateCheck().lastAttemptAt).toBe(now);

    await notifyUpdateForCli({
      ...baseOptions,
      commandName: 'list',
      now: now + 1_000,
      writeStderr: () => {},
      spawnImpl,
      exists: () => false,
    });
    expect(calls).toHaveLength(0);
  });
});

describe('background update check child', () => {
  test('compiled Bun entries spawn via the executable itself', () => {
    expect(isCompiledBunEntry('/$bunfs/root/sshya')).toBe(true);
    expect(isCompiledBunEntry('/repo/dist/index.js')).toBe(false);

    const { calls, spawnImpl } = fakeSpawn();
    expect(spawnBackgroundUpdateCheck('/$bunfs/root/sshya', { spawnImpl, env: {} })).toBe(true);
    expect(calls[0]!.args).toEqual([UPDATE_CHECK_COMMAND]);
    expect(spawnBackgroundUpdateCheck('', { spawnImpl, env: {} })).toBe(false);
  });

  test('missing entry and throwing spawner return false without throwing', () => {
    const throwing = (() => {
      throw new Error('EACCES');
    }) as unknown as typeof spawn;
    expect(spawnBackgroundUpdateCheck('/missing/index.js', { exists: () => false, spawnImpl: throwing })).toBe(false);
    expect(spawnBackgroundUpdateCheck('/present/index.js', { exists: () => true, spawnImpl: throwing })).toBe(false);
  });

  test('backgroundUpdateCheckCommand writes the cache and never throws', async () => {
    globalThis.fetch = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    await expect(backgroundUpdateCheckCommand()).resolves.toBeUndefined();
    const state = readUpdateCheck();
    expect(typeof state.checkedAt).toBe('number');
    expect(state.lastError).toBe('offline');
  });
});
