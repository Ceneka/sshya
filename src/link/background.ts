import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { getDbPath } from '../dbPath';
import { readLinkState, writeLinkState } from './config';

/**
 * Detached auto-sync for the CLI.
 *
 * Once a store has synced at least once, a due refresh runs in a detached
 * child (`sshya __sync`) and the command reads the cached store immediately.
 * A lock file next to the link state stops rapid consecutive commands from
 * spawning a child each, and a child that dies without cleaning up only blocks
 * spawning for a minute.
 */

/** Hidden commander command the background child runs. Not in `--help`. */
export const BACKGROUND_SYNC_COMMAND = '__sync';
export const SYNC_LOCK_STALE_MS = 60_000;
/**
 * A lock with a live pid is not stolen on the normal timer: the sync may be
 * legitimately slow (network, key authorization) and removing its lock would
 * let `link set`/the child race it. Only a wedged process is reclaimed.
 */
export const SYNC_LOCK_LIVE_STALE_MS = 10 * 60_000;
/** `<lock>.steal` serializes thieves; only held for a few syscalls. */
const SYNC_STEAL_LOCK_STALE_MS = 30_000;

export const getSyncLockPath = (): string => path.join(path.dirname(getDbPath()), 'link-sync.lock');

interface SyncLockInfo {
  pid?: number;
  at?: number;
  nonce?: string;
}

/** The caller that owns a lock, so release can prove it is still the owner. */
export interface SyncLockOwner {
  pid: number;
  nonce: string;
}

const readLockInfo = (file: string): SyncLockInfo => {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8').trim();
  } catch {
    return {};
  }
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; at?: unknown; nonce?: unknown };
    return {
      ...(typeof parsed.pid === 'number' ? { pid: parsed.pid } : {}),
      ...(typeof parsed.at === 'number' ? { at: parsed.at } : {}),
      ...(typeof parsed.nonce === 'string' && parsed.nonce ? { nonce: parsed.nonce } : {}),
    };
  } catch {
    // Tolerate a plain "<pid> <timestamp>" lock (or a partially written one).
    const [pid, at] = raw.split(/\s+/);
    return {
      ...(Number.isFinite(Number(pid)) ? { pid: Number(pid) } : {}),
      ...(Number.isFinite(Number(at)) ? { at: Number(at) } : {}),
    };
  }
};

const statMtime = (file: string): number | undefined => {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  } catch {
    return undefined;
  }
};

const pidIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

let nonceCounter = 0;
const makeNonce = (): string =>
  `${process.pid.toString(36)}-${Date.now().toString(36)}-${(nonceCounter++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const lockAge = (info: { at?: number }, mtime: number, now: number): number =>
  now - (info.at ?? mtime);

/**
 * True when a live background sync holds the lock. A lock left by a dead
 * process is stale immediately; a *live* owner keeps it even past the normal
 * 60 s window (a slow network sync must not lose its lock), until the much
 * longer wedged-process threshold.
 */
export const isSyncLockFresh = (options: { now?: number; file?: string } = {}): boolean => {
  const file = options.file ?? getSyncLockPath();
  const mtime = statMtime(file);
  if (mtime === undefined) {
    return false;
  }
  const now = options.now ?? Date.now();
  const info = readLockInfo(file);
  if (info.pid !== undefined && !pidIsAlive(info.pid)) {
    return false;
  }
  const staleMs = info.pid !== undefined ? SYNC_LOCK_LIVE_STALE_MS : SYNC_LOCK_STALE_MS;
  return lockAge(info, mtime, now) < staleMs;
};

interface LockCreateResult {
  nonce?: string;
  exists?: boolean;
}

/**
 * Create a lock file with `wx` and write its metadata. A file this process
 * created but failed to finish (ENOSPC, EIO) is removed so the next sync is
 * not blocked for a minute by a half-written lock.
 */
const createLockFile = (file: string, nonce: string, now: number): LockCreateResult => {
  let fd: number | undefined;
  let created = false;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    created = true;
    try {
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now, nonce }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
      fd = undefined;
    }
    return { nonce };
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // The original error matters more.
      }
    }
    if (!created) {
      return { exists: (err as NodeJS.ErrnoException).code === 'EEXIST' };
    }
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Best effort.
    }
    return {};
  }
};

const releaseOwnedLock = (file: string, nonce: string): void => {
  if (readLockInfo(file).nonce !== nonce) {
    return;
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Best effort: a leftover lock goes stale after the threshold.
  }
};

/**
 * Take `<lock>.steal` so only one process at a time can replace a stale lock.
 * Comparing the lock's content before a blind rename is not enough: two
 * thieves can both pass the check, and the second rename then moves the fresh
 * lock the first one already created. A dead or very old mutex is reclaimed.
 */
const acquireStealMutex = (file: string, now: number): string | undefined => {
  const mutex = `${file}.steal`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const nonce = makeNonce();
    const created = createLockFile(mutex, nonce, now);
    if (created.nonce) {
      return nonce;
    }
    if (!created.exists) {
      return undefined;
    }
    const info = readLockInfo(mutex);
    const mtime = statMtime(mutex);
    const stale = mtime === undefined
      || (info.pid !== undefined && !pidIsAlive(info.pid))
      || lockAge(info, mtime, now) >= SYNC_STEAL_LOCK_STALE_MS;
    if (!stale) {
      return undefined;
    }
    const grave = `${mutex}.stale.${makeNonce()}`;
    try {
      fs.renameSync(mutex, grave);
    } catch {
      return undefined;
    }
    try {
      fs.rmSync(grave, { force: true });
    } catch {
      // Best effort.
    }
  }
  return undefined;
};

/**
 * Move a stale lock out of the way while holding `<lock>.steal`. Re-read the
 * content and compare it immediately before the rename, so a fresh lock that
 * replaced the stale one is never moved away.
 */
const stealSyncLock = (file: string, now: number): boolean => {
  const mutexNonce = acquireStealMutex(file, now);
  if (!mutexNonce) {
    return false;
  }
  try {
    let first: string;
    try {
      first = fs.readFileSync(file, 'utf8');
    } catch {
      return true;
    }
    if (isSyncLockFresh({ now, file })) {
      return false;
    }
    let second: string;
    try {
      second = fs.readFileSync(file, 'utf8');
    } catch {
      return true;
    }
    if (first !== second) {
      return false;
    }
    const grave = `${file}.stale.${makeNonce()}`;
    try {
      fs.renameSync(file, grave);
    } catch {
      return false;
    }
    try {
      fs.rmSync(grave, { force: true });
    } catch {
      // Best effort.
    }
    return true;
  } finally {
    releaseOwnedLock(`${file}.steal`, mutexNonce);
  }
};

/**
 * Take the lock and return its nonce. Stale locks (a killed child, or a dead
 * pid inside the freshness window) are removed and retried; a fresh lock means
 * another sync is running.
 */
export const acquireSyncLockOwner = (
  options: { now?: number; file?: string } = {},
): SyncLockOwner | undefined => {
  const file = options.file ?? getSyncLockPath();
  const now = options.now ?? Date.now();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    return undefined;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const nonce = makeNonce();
    const created = createLockFile(file, nonce, now);
    if (created.nonce) {
      return { pid: process.pid, nonce };
    }
    if (!created.exists) {
      return undefined;
    }
    if (isSyncLockFresh({ now, file })) {
      return undefined;
    }
    if (!stealSyncLock(file, now)) {
      return undefined;
    }
  }
  return undefined;
};

/** Kept for callers/tests that only need a boolean. */
export const acquireSyncLock = (options: { now?: number; file?: string } = {}): boolean =>
  acquireSyncLockOwner(options) !== undefined;

/**
 * Wait for a running background sync to finish, then take the lock. Commands
 * that change the link config or call lazybackup (`link set|unset|key|revoke`,
 * explicit `sync`) use this so an in-flight child cannot write after them.
 */
export const acquireSyncLockWait = async (
  options: { timeoutMs?: number; file?: string } = {},
): Promise<SyncLockOwner | undefined> => {
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  for (;;) {
    const owner = acquireSyncLockOwner({ file: options.file });
    if (owner) {
      return owner;
    }
    if (Date.now() >= deadline) {
      return undefined;
    }
    await new Promise<void>(resolve => {
      setTimeout(resolve, 100);
    });
  }
};

/** Release the lock, but never remove one another process has taken over. */
export const releaseSyncLock = (options: { file?: string; pid?: number; nonce?: string } = {}): void => {
  const file = options.file ?? getSyncLockPath();
  const owner = readLockInfo(file);
  if (options.nonce !== undefined) {
    if (owner.nonce !== options.nonce) {
      return;
    }
  } else if (options.pid !== undefined) {
    // A lock with no owner information is never assumed to be ours.
    if (owner.pid !== options.pid) {
      return;
    }
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Best effort: a leftover lock goes stale after a minute anyway.
  }
};

/** `SSHYA_LINK_BACKGROUND=0` restores the old blocking foreground refresh. */
export const backgroundSyncEnabled = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => {
  const value = env.SSHYA_LINK_BACKGROUND?.trim().toLowerCase();
  return !(value === '0' || value === 'false' || value === 'no' || value === 'off');
};

export type CliAutoSyncAction = 'skip' | 'foreground' | 'background';

export interface CliAutoSyncPlan {
  action: CliAutoSyncAction;
  reason: 'not-due' | 'first-sync' | 'background-disabled' | 'locked' | 'spawn';
}

/**
 * Decide how the CLI handles a due refresh. Pure so the spawn rules are easy
 * to test: never synced stays foreground (otherwise a first run looks empty),
 * `SSHYA_LINK_BACKGROUND=0` restores foreground, and a fresh lock means
 * another background child is already doing the work.
 */
export const planCliAutoSync = (input: {
  due: boolean;
  hasSynced: boolean;
  backgroundEnabled: boolean;
  lockFresh: boolean;
}): CliAutoSyncPlan => {
  if (!input.due) {
    return { action: 'skip', reason: 'not-due' };
  }
  if (!input.hasSynced) {
    return { action: 'foreground', reason: 'first-sync' };
  }
  if (!input.backgroundEnabled) {
    return { action: 'foreground', reason: 'background-disabled' };
  }
  if (input.lockFresh) {
    return { action: 'skip', reason: 'locked' };
  }
  return { action: 'background', reason: 'spawn' };
};

export interface SpawnBackgroundSyncOptions {
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Test hook: inject a fake spawner instead of launching a process. */
  spawnImpl?: typeof spawn;
  /** Test hook: override the entry-path existence check. */
  exists?: (file: string) => boolean;
}

/** Record the attempt so a broken entry path is not retried on every command. */
const recordSpawnAttempt = (): void => {
  try {
    writeLinkState({ ...readLinkState(), lastAttemptAt: Date.now() });
  } catch {
    // Best effort: failing to record only means the next command may retry.
  }
};

/**
 * A `bun build --compile` binary exposes a virtual `/$bunfs/root/...` entry in
 * `process.argv[1]`. It exists for `fs` but cannot be run as a script (the
 * child fails with "unknown command"), so the child must be the executable
 * itself plus the hidden command. An entry without a JS/TS extension is
 * treated the same way: the compiled CLI is the only supported case.
 */
export const isCompiledBunEntry = (entryPath: string): boolean =>
  entryPath.includes('/$bunfs/') || !/\.(?:[cm]?[jt]sx?)$/i.test(entryPath);

/**
 * Launch `sshya __sync` detached. The entry path is passed in by the caller
 * (`index.ts`/`s.ts`) because bundled code can live in a `dist/` chunk whose
 * own `import.meta.url` does not point at the CLI entry.
 *
 * The attempt is recorded before spawning: `autoSyncDue()` backs off for 60 s
 * while it is newer than the last successful sync, so a missing/broken entry
 * does not spawn a child on every command. A spawn error event is swallowed:
 * without a listener Node throws from the parent process.
 */
export const spawnBackgroundSync = (
  entryPath: string,
  options: SpawnBackgroundSyncOptions = {},
): boolean => {
  try {
    const exists = options.exists ?? fs.existsSync;
    recordSpawnAttempt();
    const compiled = isCompiledBunEntry(entryPath);
    if (!compiled && !exists(entryPath)) {
      return false;
    }
    const args = compiled
      ? [BACKGROUND_SYNC_COMMAND]
      : [entryPath, BACKGROUND_SYNC_COMMAND];
    const child = (options.spawnImpl ?? spawn)(
      options.execPath ?? process.execPath,
      args,
      { detached: true, stdio: 'ignore', env: options.env ?? process.env },
    );
    child.on('error', () => {
      // A detached child that cannot start (ENOENT, EACCES) must not crash the
      // parent; the recorded attempt provides the 60 s retry backoff.
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
};
