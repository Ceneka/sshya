import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { getDbPath } from '../database';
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

export const getSyncLockPath = (): string => path.join(path.dirname(getDbPath()), 'link-sync.lock');

interface SyncLockInfo {
  pid?: number;
  at?: number;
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
    const parsed = JSON.parse(raw) as { pid?: unknown; at?: unknown };
    return {
      ...(typeof parsed.pid === 'number' ? { pid: parsed.pid } : {}),
      ...(typeof parsed.at === 'number' ? { at: parsed.at } : {}),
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

/** True when a live background sync holds the lock (or left a fresh lock). */
export const isSyncLockFresh = (options: { now?: number; file?: string } = {}): boolean => {
  const file = options.file ?? getSyncLockPath();
  const mtime = statMtime(file);
  if (mtime === undefined) {
    return false;
  }
  const at = readLockInfo(file).at ?? mtime;
  return (options.now ?? Date.now()) - at < SYNC_LOCK_STALE_MS;
};

/**
 * Take the lock for the background child. Stale locks (a killed child) are
 * removed and retried once; a fresh lock means another sync is running.
 */
export const acquireSyncLock = (options: { now?: number; file?: string } = {}): boolean => {
  const file = options.file ?? getSyncLockPath();
  const now = options.now ?? Date.now();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    return false;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now }));
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        return false;
      }
      if (isSyncLockFresh({ now, file })) {
        return false;
      }
      try {
        fs.rmSync(file, { force: true });
      } catch {
        return false;
      }
    }
  }
  return false;
};

/** Release the lock, but never remove one another process has taken over. */
export const releaseSyncLock = (options: { file?: string; pid?: number } = {}): void => {
  const file = options.file ?? getSyncLockPath();
  if (options.pid !== undefined) {
    const owner = readLockInfo(file).pid;
    if (owner !== undefined && owner !== options.pid) {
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
    if (!exists(entryPath)) {
      return false;
    }
    const child = (options.spawnImpl ?? spawn)(
      options.execPath ?? process.execPath,
      [entryPath, BACKGROUND_SYNC_COMMAND],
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
