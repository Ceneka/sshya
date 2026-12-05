import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import {
  BACKGROUND_SYNC_COMMAND,
  SYNC_LOCK_STALE_MS,
  acquireSyncLock,
  acquireSyncLockOwner,
  acquireSyncLockWait,
  backgroundSyncEnabled,
  getSyncLockPath,
  isSyncLockFresh,
  planCliAutoSync,
  releaseSyncLock,
  spawnBackgroundSync,
} from './background';
import { autoSyncDue, type AutoSyncGate } from './sync';
import { readLinkState, type LinkConfig } from './config';

const ENV_KEYS = [
  'SSHYA_DB',
  'SSHYA_LINK_URL',
  'SSHYA_LINK_TOKEN',
  'SSHYA_LINK_TTL',
  'SSHYA_LINK_AUTO',
  'SSHYA_LINK_AUTHORIZE',
  'SSHYA_LINK_BACKGROUND',
] as const;
let savedEnv: Record<string, string | undefined>;
let tempDir: string;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-link-background-test-'));
  process.env.SSHYA_DB = path.join(tempDir, 'sshm.json');
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const config: LinkConfig = { url: 'https://lb.test', token: 'tok', ttlSeconds: 300 };

describe('autoSyncDue', () => {
  test('is due when a TTL has elapsed', () => {
    const gate = autoSyncDue({
      config,
      state: { lastSyncAt: 1_000, lastAttemptAt: 1_000 },
      now: 1_000 + 301_000,
      env: {},
    });
    expect(gate).toMatchObject({ due: true, reason: 'due' });
  });

  test('reports each gate separately', () => {
    const now = 1_000_000;
    const cases: Array<[Partial<AutoSyncGate> & { reason: AutoSyncGate['reason'] }, Parameters<typeof autoSyncDue>[0]]> = [
      [{ due: false, reason: 'disabled' }, { config, state: {}, now, env: { SSHYA_LINK_AUTO: '0' } }],
      [{ due: false, reason: 'unconfigured' }, { config: undefined, state: {}, now, env: {} }],
      [{ due: false, reason: 'unconfigured' }, { config: { ...config, ttlSeconds: 0 }, state: {}, now, env: {} }],
      [{ due: false, reason: 'fresh' }, { config, state: { lastSyncAt: now - 1_000 }, now, env: {} }],
      [
        { due: false, reason: 'backoff' },
        { config, state: { lastSyncAt: 0, lastError: 'offline', lastAttemptAt: now - 1_000 }, now, env: {} },
      ],
      [
        { due: true, reason: 'due' },
        { config, state: { lastSyncAt: 0, lastError: 'offline', lastAttemptAt: now - 61_000 }, now, env: {} },
      ],
    ];
    for (const [expected, options] of cases) {
      expect(autoSyncDue(options)).toMatchObject(expected);
    }
  });
});

describe('planCliAutoSync', () => {
  const synced = { due: true, hasSynced: true, backgroundEnabled: true, lockFresh: false };

  test('never synced stays in the foreground so the first run is complete', () => {
    expect(planCliAutoSync({ ...synced, hasSynced: false })).toEqual({ action: 'foreground', reason: 'first-sync' });
  });

  test('synced and due asks for a background child', () => {
    expect(planCliAutoSync(synced)).toEqual({ action: 'background', reason: 'spawn' });
  });

  test('a fresh lock or an un-due TTL means no spawn', () => {
    expect(planCliAutoSync({ ...synced, lockFresh: true })).toEqual({ action: 'skip', reason: 'locked' });
    expect(planCliAutoSync({ ...synced, due: false })).toEqual({ action: 'skip', reason: 'not-due' });
  });

  test('SSHYA_LINK_BACKGROUND=0 restores the foreground refresh', () => {
    expect(planCliAutoSync({ ...synced, backgroundEnabled: false })).toEqual({
      action: 'foreground',
      reason: 'background-disabled',
    });
    expect(backgroundSyncEnabled({ SSHYA_LINK_BACKGROUND: '0' })).toBe(false);
    expect(backgroundSyncEnabled({ SSHYA_LINK_BACKGROUND: 'false' })).toBe(false);
    expect(backgroundSyncEnabled({})).toBe(true);
  });
});

describe('spawnBackgroundSync', () => {
  test('launches the hidden command detached with the inherited environment', () => {
    const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    let unrefs = 0;
    let errorHandler: (() => void) | undefined;
    const fakeSpawn = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
      calls.push({ command, args, options });
      return {
        on: (event: string, handler: () => void) => {
          if (event === 'error') errorHandler = handler;
        },
        unref: () => { unrefs++; },
      };
    }) as unknown as typeof spawn;
    const env = { SSHYA_DB: '/tmp/isolated/sshm.json' };

    expect(spawnBackgroundSync('/cli/index.js', {
      spawnImpl: fakeSpawn,
      execPath: '/bin/node',
      env,
      exists: () => true,
    })).toBe(true);
    expect(calls).toEqual([
      {
        command: '/bin/node',
        args: ['/cli/index.js', BACKGROUND_SYNC_COMMAND],
        options: { detached: true, stdio: 'ignore', env },
      },
    ]);
    expect(unrefs).toBe(1);
    expect(typeof errorHandler).toBe('function');
    expect(() => errorHandler?.()).not.toThrow();
    expect(BACKGROUND_SYNC_COMMAND).toBe('__sync');
  });

  test('a failing spawner is reported instead of throwing', () => {
    const fakeSpawn = (() => {
      throw new Error('nope');
    }) as unknown as typeof spawn;
    expect(spawnBackgroundSync('/cli/index.js', { spawnImpl: fakeSpawn, exists: () => true })).toBe(false);
  });

  test('a missing entry is not spawned and still records the attempt', () => {
    let spawned = 0;
    const fakeSpawn = (() => {
      spawned++;
      throw new Error('should not be called');
    }) as unknown as typeof spawn;

    expect(spawnBackgroundSync('/missing/index.js', {
      spawnImpl: fakeSpawn,
      exists: () => false,
    })).toBe(false);
    expect(spawned).toBe(0);
    expect(readLinkState().lastAttemptAt).toBeNumber();
  });

  test('the recorded attempt backs off auto-sync for a minute, except in the child', () => {
    const now = Date.now();
    expect(autoSyncDue({
      config,
      state: { lastSyncAt: 0, lastAttemptAt: now },
      now,
      env: {},
    })).toMatchObject({ due: false, reason: 'backoff' });

    expect(autoSyncDue({
      config,
      state: { lastSyncAt: 0, lastAttemptAt: now, lastError: 'offline' },
      now,
      env: {},
    })).toMatchObject({ due: false, reason: 'backoff' });

    expect(autoSyncDue({
      config,
      state: { lastSyncAt: 0, lastAttemptAt: now, lastError: 'offline' },
      now,
      env: {},
      ignoreRecentAttempt: true,
    })).toMatchObject({ due: true, reason: 'due' });
  });
});

describe('sync lock', () => {
  test('acquire is exclusive until release', () => {
    const lock = getSyncLockPath();
    expect(lock).toBe(path.join(tempDir, 'link-sync.lock'));

    expect(acquireSyncLock()).toBe(true);
    expect(fs.existsSync(lock)).toBe(true);
    expect(isSyncLockFresh()).toBe(true);
    expect(acquireSyncLock()).toBe(false);

    releaseSyncLock({ pid: process.pid });
    expect(fs.existsSync(lock)).toBe(false);
  });

  test('a lock older than 60 s is stale and can be replaced', () => {
    const lock = getSyncLockPath();
    const now = Date.now();
    fs.writeFileSync(lock, JSON.stringify({ pid: 999999, at: now - SYNC_LOCK_STALE_MS - 1 }));

    expect(isSyncLockFresh({ now })).toBe(false);
    expect(acquireSyncLock({ now })).toBe(true);
    expect(JSON.parse(fs.readFileSync(lock, 'utf8'))).toMatchObject({ pid: process.pid, at: now });
    releaseSyncLock({ pid: process.pid });
  });

  test('a fresh lock owned by a live process is left alone, and release only removes our own', () => {
    const lock = getSyncLockPath();
    const now = Date.now();
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: now, nonce: 'someone-else' }));
    expect(isSyncLockFresh({ now })).toBe(true);
    expect(acquireSyncLock({ now })).toBe(false);

    releaseSyncLock({ pid: process.pid, nonce: 'not-mine' });
    expect(fs.existsSync(lock)).toBe(true);
    fs.rmSync(lock, { force: true });
  });

  test('a lock owned by a dead process is stale even inside the freshness window', () => {
    const lock = getSyncLockPath();
    const now = Date.now();
    fs.writeFileSync(lock, JSON.stringify({ pid: 2_147_483_647, at: now, nonce: 'dead' }));

    expect(isSyncLockFresh({ now })).toBe(false);
    expect(acquireSyncLock({ now })).toBe(true);
    releaseSyncLock({ pid: process.pid });
    expect(fs.existsSync(lock)).toBe(false);
  });

  test('acquireSyncLockWait waits for a running sync instead of failing', async () => {
    const owner = acquireSyncLockOwner();
    expect(owner).toBeDefined();

    const started = Date.now();
    const waiting = acquireSyncLockWait({ timeoutMs: 2_000 });
    setTimeout(() => releaseSyncLock({ pid: owner!.pid, nonce: owner!.nonce }), 150);
    const next = await waiting;

    expect(next).toBeDefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    releaseSyncLock({ pid: next!.pid, nonce: next!.nonce });
  });
});
