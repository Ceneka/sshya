import fs from 'fs';
import path from 'path';
import { expandHomePath, getDbDir, getDbPath } from './dbPath';
import { StoreError } from './storeError';

// Re-exported so existing `import { getDbPath } from '../database'` callers keep
// working; startup-sensitive callers should import `./dbPath` directly.
export { expandHomePath, getDbPath } from './dbPath';
export { StoreError, isStoreError, type StoreErrorKind } from './storeError';

export interface Connection {
  id: number;
  alias: string;
  user: string;
  host: string;
  key_path?: string;
  port?: string;
  remote_path?: string;
  lastUsed?: number;
  /**
   * When true, agent-facing write helpers (MCP `write_remote_file` and
   * `copy_file` uploads) refuse to modify this host. It is not an SSH-level
   * restriction: `run_command` remains arbitrary.
   */
  readonly?: boolean;
  /**
   * Present when the connection is managed by a linked lazybackup instance
   * (see `src/link/`). The web UI is the source of truth for alias, user, host,
   * and port; only local overlay fields (`key_path`, `remote_path`, `readonly`,
   * `lastUsed`) may be changed here.
   */
  link?: ConnectionLink;
}

export interface ConnectionLink {
  source: 'lazybackup';
  /** lazybackup `servers.id`. */
  id: string;
  /** Display name in lazybackup (the alias is derived from it). */
  name?: string;
  /** lazybackup auth type; password servers cannot run in BatchMode. */
  auth?: 'key' | 'password';
  /** True once the key path was overridden locally; sync stops touching it. */
  localKey?: boolean;
  /**
   * Fingerprint (`SHA256:…`) of this machine's sshya key once lazybackup
   * installed it in the server's authorized_keys (`src/link/deviceKey.ts`).
   */
  deviceKey?: string;
}

/** Thrown when an alias collision would overwrite another stored entry. */
export class AlreadyExistsError extends Error {
  readonly errorKind = 'already_exists';
  constructor(alias: string) {
    super(`Connection with alias "${alias}" already exists.`);
    this.name = 'AlreadyExistsError';
  }
}

/** Thrown when a local mutation targets a field owned by the linked store. */
export class LinkedConnectionError extends Error {
  readonly errorKind = 'linked_connection';
  constructor(alias: string, action: string) {
    super(
      `Connection "${alias}" is managed by lazybackup; ${action} must be done in the lazybackup web UI. ` +
        'Locally you can only change key_path, remote_path, and readonly.',
    );
    this.name = 'LinkedConnectionError';
  }
}

/**
 * Thrown when a mutation would clear `readonly` on an entry that had it set.
 * MCP passes `refuseReadonlyClear` so the check runs under the store lock: a
 * concurrent writer cannot flip the flag between the caller's read and write.
 */
export class ReadonlyConnectionError extends Error {
  readonly errorKind = 'connection_readonly';
  readonly hint = 'Change it with the sshya CLI (sshya update).';
  constructor(alias: string) {
    super(`Connection "${alias}" is marked readonly; MCP cannot clear the flag or overwrite it.`);
    this.name = 'ReadonlyConnectionError';
  }
}

const normalizeLink = (link: unknown): ConnectionLink | undefined => {
  if (!link || typeof link !== 'object') {
    return undefined;
  }
  const value = link as Partial<ConnectionLink>;
  if (value.source !== 'lazybackup' || typeof value.id !== 'string' || !value.id) {
    return undefined;
  }
  return {
    source: 'lazybackup',
    id: value.id,
    ...(typeof value.name === 'string' && value.name ? { name: value.name } : {}),
    ...(value.auth === 'key' || value.auth === 'password' ? { auth: value.auth } : {}),
    ...(value.localKey === true ? { localKey: true } : {}),
    ...(typeof value.deviceKey === 'string' && value.deviceKey ? { deviceKey: value.deviceKey } : {}),
  };
};

const normalizeOptionalString = (value?: string | number | null): string | undefined => {
  if (value === undefined || value === null) {
    return undefined;
  }
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const normalizeConnection = (connection: Connection): Connection => {
  const normalizedKeyPath = expandHomePath(normalizeOptionalString(connection.key_path));
  const normalizedPort = normalizeOptionalString(connection.port);
  const normalizedRemotePath = normalizeOptionalString(connection.remote_path);

  return {
    ...connection,
    alias: connection.alias.trim(),
    user: connection.user.trim(),
    host: connection.host.trim(),
    key_path: normalizedKeyPath,
    port: normalizedPort,
    remote_path: normalizedRemotePath,
    readonly: connection.readonly === true ? true : undefined,
    link: normalizeLink(connection.link),
  };
};

const errnoOf = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null && typeof (err as NodeJS.ErrnoException).code === 'string'
    ? (err as NodeJS.ErrnoException).code
    : undefined;

const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const ioHint = (code: string | undefined): string => {
  switch (code) {
    case 'ENOSPC':
      return 'The disk is full. Free space, then retry; the existing store was left untouched.';
    case 'EACCES':
    case 'EPERM':
      return 'The store or its directory is not writable. Check file permissions and read-only mounts.';
    case 'EROFS':
      return 'The filesystem is mounted read-only. Remount it writable or point SSHYA_DB at another path.';
    case 'EISDIR':
    case 'ENOTDIR':
      return 'Point SSHYA_DB at a JSON file path, not a directory.';
    default:
      return 'Check that the store path is writable and on a healthy filesystem.';
  }
};

const invalidStore = (dbPath: string, detail: string): StoreError =>
  new StoreError(
    `Invalid connection store at ${dbPath}: ${detail}`,
    'store_invalid',
    'The store was left untouched. Restore a backup, fix the JSON by hand, or move the file aside and re-add the connections.',
  );

const storeIoError = (message: string, dbPath: string, err: unknown): StoreError => {
  const code = errnoOf(err);
  return new StoreError(
    `${message} ${dbPath}${code ? ` (${code})` : ''}: ${describeError(err)}`,
    'io_error',
    ioHint(code),
  );
};

let nonceCounter = 0;
const makeNonce = (): string =>
  `${process.pid.toString(36)}-${Date.now().toString(36)}-${(nonceCounter++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Reject shapes that would make a read-modify-write silently drop data.
 * Legacy scalar fields (a numeric `port`, a `~` key path) are still accepted:
 * `normalizeConnection()` coerces them once they are known to be connections.
 */
const describeJson = (value: unknown): string => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  return `a ${typeof value}`;
};

const parseStore = (raw: string | undefined, dbPath: string): Connection[] => {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw invalidStore(dbPath, `not valid JSON (${describeError(err)})`);
  }

  if (!Array.isArray(parsed)) {
    throw invalidStore(dbPath, `expected a JSON array of connections, got ${describeJson(parsed)}`);
  }

  const connections: Connection[] = [];
  for (let index = 0; index < parsed.length; index++) {
    const where = `entry ${index + 1}`;
    const item: unknown = parsed[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw invalidStore(dbPath, `${where} is ${describeJson(item)}, not a connection object`);
    }
    const candidate = item as Partial<Connection>;
    if (typeof candidate.id !== 'number' || !Number.isFinite(candidate.id)) {
      throw invalidStore(dbPath, `${where} has no numeric "id"`);
    }
    if (typeof candidate.alias !== 'string' || !candidate.alias.trim()) {
      throw invalidStore(dbPath, `${where} has no non-empty "alias"`);
    }
    if (typeof candidate.user !== 'string' || !candidate.user.trim()) {
      throw invalidStore(dbPath, `${where} has no non-empty "user"`);
    }
    if (typeof candidate.host !== 'string' || !candidate.host.trim()) {
      throw invalidStore(dbPath, `${where} has no non-empty "host"`);
    }
    connections.push(candidate as Connection);
  }
  return connections;
};

const brokenStoreSymlinkError = (dbPath: string): StoreError =>
  new StoreError(
    `The connection store is a symlink whose target does not exist: ${dbPath}`,
    'io_error',
    'Create the symlink target or point SSHYA_DB at an existing file; the symlink was left untouched.',
  );

const statStore = (dbPath: string): fs.Stats | undefined => {
  // One stat instead of existsSync + statSync. Any failure (missing file, an
  // unreadable directory) used to be treated as an empty store; treating an
  // EACCES store as empty is exactly how a read-modify-write wipes it, so only
  // "missing" paths are empty now.
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(dbPath, { throwIfNoEntry: false });
  } catch (err) {
    const code = errnoOf(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      stat = undefined;
    } else {
      throw storeIoError('Could not inspect the connection store at', dbPath, err);
    }
  }
  if (stat) {
    return stat;
  }
  // `stat` follows symlinks, so a dangling link looks like a missing store.
  // Writing to it would replace the link with a regular file; fail instead.
  try {
    if (fs.lstatSync(dbPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw brokenStoreSymlinkError(dbPath);
    }
  } catch (err) {
    if (err instanceof StoreError) {
      throw err;
    }
    throw storeIoError('Could not inspect the connection store at', dbPath, err);
  }
  return undefined;
};

const assertRegularFile = (stat: fs.Stats | undefined, dbPath: string): void => {
  if (stat && !stat.isFile()) {
    throw new StoreError(
      `The connection store path is not a regular file: ${dbPath}`,
      'io_error',
      ioHint('EISDIR'),
    );
  }
};

const readStoreRaw = (dbPath: string): string | undefined => {
  try {
    return fs.readFileSync(dbPath, 'utf-8');
  } catch (err) {
    const code = errnoOf(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw storeIoError('Could not read the connection store at', dbPath, err);
  }
};

const ensureStoreDir = (): void => {
  const dbDir = getDbDir();
  let existed = false;
  try {
    existed = fs.existsSync(dbDir);
  } catch {
    existed = false;
  }
  if (existed) {
    return;
  }
  try {
    fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 });
    // mkdir's mode is filtered by the umask; the store holds connection
    // metadata (and linked-server names), so it stays private.
    fs.chmodSync(dbDir, 0o700);
  } catch (err) {
    throw storeIoError('Could not create the connection store directory at', dbDir, err);
  }
};

/**
 * Follow a symlinked store to its target. The atomic writer renames a temp file
 * over the *target*, so a dotfiles setup (the store is a symlink) keeps the
 * link instead of silently replacing it with a regular file.
 *
 * A dangling link is an error: writing would either replace the link or create
 * the target with a different ownership layout, and the user's dotfile setup
 * would be lost.
 */
const resolveStoreTarget = (dbPath: string): string => {
  let linkStat: fs.Stats | undefined;
  try {
    linkStat = fs.lstatSync(dbPath, { throwIfNoEntry: false });
  } catch (err) {
    throw storeIoError('Could not inspect the connection store at', dbPath, err);
  }
  if (!linkStat?.isSymbolicLink()) {
    return dbPath;
  }
  try {
    return fs.realpathSync(dbPath);
  } catch {
    throw brokenStoreSymlinkError(dbPath);
  }
};

interface StoreCache {
  path: string;
  data: Connection[];
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
}

// Cache keyed on mtime+size plus inode and ctime. A time-based cache misses
// concurrent edits from another process; mtime+size alone misses a same-sized
// rewrite that keeps the timestamp or a rename over the file.
let storeCache: StoreCache | null = null;

const cacheMatches = (dbPath: string, stat: fs.Stats): boolean =>
  storeCache !== null
  && storeCache.path === dbPath
  && storeCache.mtimeMs === stat.mtimeMs
  && storeCache.ctimeMs === stat.ctimeMs
  && storeCache.size === stat.size
  && storeCache.ino === stat.ino;

const readDB = (): Connection[] => {
  const dbPath = getDbPath();
  const stat = statStore(dbPath);
  if (!stat) {
    storeCache = null;
    return [];
  }
  assertRegularFile(stat, dbPath);

  if (cacheMatches(dbPath, stat)) {
    return storeCache!.data;
  }

  const data = parseStore(readStoreRaw(dbPath), dbPath).map(normalizeConnection);
  storeCache = {
    path: dbPath,
    data,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: stat.ino,
  };
  return data;
};

/**
 * Fresh parse straight from disk, ignoring the cache. Every read-modify-write
 * runs inside `withStoreLock()` and starts with this, so a long-lived process
 * (the MCP server) never writes a snapshot taken before another writer.
 */
export const readConnectionsUncached = (): Connection[] => {
  const dbPath = getDbPath();
  const stat = statStore(dbPath);
  if (!stat) {
    return [];
  }
  assertRegularFile(stat, dbPath);
  return parseStore(readStoreRaw(dbPath), dbPath).map(normalizeConnection);
};

/**
 * Write the store atomically: temp file in the same directory (0600), fsync,
 * rename. A crash at any point leaves either the old file or the new one; a
 * concurrent reader never sees a truncated store.
 */
const ORPHAN_TEMP_MAX_AGE_MS = 60 * 60_000;

/** Remove temp files a crashed writer left behind (same store directory). */
const cleanupOrphanTempFiles = (dbDir: string, baseName: string, now: number = Date.now()): void => {
  let entries: string[];
  try {
    entries = fs.readdirSync(dbDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(`.${baseName}.`) || !entry.endsWith('.tmp')) {
      continue;
    }
    const file = path.join(dbDir, entry);
    try {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat && now - stat.mtimeMs > ORPHAN_TEMP_MAX_AGE_MS) {
        fs.rmSync(file, { force: true });
      }
    } catch {
      // Best effort: cleanup must never fail a write.
    }
  }
};

const writeStore = (data: Connection[]): void => {
  ensureStoreDir();
  const configuredPath = getDbPath();
  const dbPath = resolveStoreTarget(configuredPath);
  const dbDir = path.dirname(dbPath);
  const tmpPath = path.join(dbDir, `.${path.basename(dbPath)}.${process.pid}.${makeNonce()}.tmp`);
  let fd: number | undefined;
  let tempStat: fs.Stats | undefined;

  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    const payload = Buffer.from(JSON.stringify(data, null, 2), 'utf8');
    let written = 0;
    while (written < payload.length) {
      written += fs.writeSync(fd, payload, written, payload.length - written);
    }
    fs.fsyncSync(fd);
    tempStat = fs.fstatSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, dbPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // The original error matters more.
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best effort: an orphaned temp file is harmless.
    }
    storeCache = null;
    throw storeIoError('Could not write the connection store at', dbPath, err);
  }

  // Make the rename durable. Directory fsync is not supported everywhere.
  try {
    const dirFd = fs.openSync(dbDir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Best effort; the rename is still atomic.
  }

  cleanupOrphanTempFiles(dbDir, path.basename(dbPath));

  // Cache the stat of the file we renamed, but never another writer's: if the
  // inode changed after our rename, someone replaced the store and our data is
  // stale, so force the next read to hit disk.
  let finalStat: fs.Stats | undefined;
  try {
    finalStat = fs.statSync(dbPath, { throwIfNoEntry: false });
  } catch {
    finalStat = undefined;
  }
  if (finalStat && tempStat && finalStat.ino === tempStat.ino) {
    storeCache = {
      path: configuredPath,
      data,
      mtimeMs: finalStat.mtimeMs,
      ctimeMs: finalStat.ctimeMs,
      size: finalStat.size,
      ino: finalStat.ino,
    };
  } else {
    storeCache = null;
  }
};

const STORE_LOCK_STALE_MS = 30_000;
/**
 * A lock with a *live* pid is never stolen on the normal 30 s timer: a slow
 * writer (a network filesystem, a paused process) would otherwise lose its
 * lock mid-write, and any write it had pending would be overwritten. Only a
 * wedged process is reclaimed, after this much longer grace period.
 */
const STORE_LOCK_LIVE_STALE_MS = 10 * 60_000;
const STORE_LOCK_DEFAULT_TIMEOUT_MS = 5_000;
/** `<lock>.steal` serializes thieves; it is only held for a few syscalls. */
const STEAL_LOCK_STALE_MS = 30_000;

/** `<store>.lock`; the directory is created 0700 on first write. */
export const getStoreLockPath = (dbPath: string = getDbPath()): string => {
  // Canonicalize a symlinked store so the link path and the real path share one
  // lock. A missing/broken link falls back to the configured path; the writer
  // reports the real problem.
  let target = dbPath;
  try {
    if (fs.lstatSync(dbPath).isSymbolicLink()) {
      target = fs.realpathSync(dbPath);
    }
  } catch {
    // Keep the configured path.
  }
  return `${target}.lock`;
};

export interface StoreLockOptions {
  /** How long to wait for a concurrent writer before failing with store_locked. */
  timeoutMs?: number;
}

export interface StoreLockOwner {
  file: string;
  pid: number;
  nonce: string;
}

interface StoreLockInfo {
  pid?: number;
  nonce?: string;
  at?: number;
}

const parseStoreLockInfo = (raw: string): StoreLockInfo => {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  try {
    const parsed = JSON.parse(trimmed) as { pid?: unknown; nonce?: unknown; at?: unknown };
    return {
      ...(typeof parsed.pid === 'number' && Number.isFinite(parsed.pid) ? { pid: parsed.pid } : {}),
      ...(typeof parsed.nonce === 'string' && parsed.nonce ? { nonce: parsed.nonce } : {}),
      ...(typeof parsed.at === 'number' && Number.isFinite(parsed.at) ? { at: parsed.at } : {}),
    };
  } catch {
    // Tolerate the old "<pid> <timestamp>" lock (or a partially written one).
    const [pid, at] = trimmed.split(/\s+/);
    return {
      ...(Number.isFinite(Number(pid)) ? { pid: Number(pid) } : {}),
      ...(Number.isFinite(Number(at)) ? { at: Number(at) } : {}),
    };
  }
};

const readStoreLockInfo = (file: string): StoreLockInfo => {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  return parseStoreLockInfo(raw);
};

/** A dead owner makes its lock stale immediately; EPERM means it is alive. */
const pidIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errnoOf(err) === 'EPERM';
  }
};

const lockMtime = (file: string): number | undefined => {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  } catch {
    return undefined;
  }
};

const lockIsStale = (
  info: StoreLockInfo,
  mtime: number | undefined,
  now: number,
  staleMs: number,
  liveStaleMs: number,
): boolean => {
  if (mtime === undefined) {
    return true;
  }
  const at = info.at ?? mtime;
  if (info.pid === undefined) {
    return now - at > staleMs;
  }
  if (!pidIsAlive(info.pid)) {
    return true;
  }
  return now - at > liveStaleMs;
};

const storeLockIsStale = (file: string, now: number): boolean =>
  lockIsStale(
    readStoreLockInfo(file),
    lockMtime(file),
    now,
    STORE_LOCK_STALE_MS,
    STORE_LOCK_LIVE_STALE_MS,
  );

type LockCreateResult = { owner: StoreLockOwner } | { exists: true } | { error: unknown };

/**
 * Create a lock file with `wx` and write its owner metadata. If this process
 * created the file but the metadata write failed (ENOSPC, EIO), the file is
 * removed: otherwise every later mutation would wait the full lock timeout.
 */
const createStoreLockFile = (file: string, nonce: string): LockCreateResult => {
  let fd: number | undefined;
  let created = false;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    created = true;
    try {
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, nonce, at: Date.now() }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
      fd = undefined;
    }
    return { owner: { file, pid: process.pid, nonce } };
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // The original error matters more.
      }
    }
    if (!created) {
      return errnoOf(err) === 'EEXIST' ? { exists: true } : { error: err };
    }
    // We created this file and failed to finish it: never leak a lock.
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Best effort.
    }
    return { error: err };
  }
};

const releaseOwnedLock = (file: string, nonce: string): void => {
  // Only the process that holds this exact nonce may remove the lock.
  if (readStoreLockInfo(file).nonce !== nonce) {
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
 * Without it, two thieves read the same stale content and both rename: the
 * second moves the *fresh* lock the first just created, and both enter the
 * critical section. A dead or very old mutex is reclaimed.
 */
const acquireStealMutex = (file: string, now: number): string | undefined => {
  const mutex = `${file}.steal`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const nonce = makeNonce();
    const created = createStoreLockFile(mutex, nonce);
    if ('owner' in created) {
      return nonce;
    }
    if ('error' in created) {
      return undefined;
    }
    const info = readStoreLockInfo(mutex);
    if (!lockIsStale(info, lockMtime(mutex), now, STEAL_LOCK_STALE_MS, STEAL_LOCK_STALE_MS)) {
      return undefined;
    }
    // Move the stale mutex aside; rename keeps concurrent reclaimers honest.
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
 * Remove a stale store lock while holding `<lock>.steal`. Re-read the content
 * and compare the nonce immediately before the rename, so a lock another
 * process created after our first read is never moved away.
 */
const stealStoreLock = (file: string, now: number): boolean => {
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
    if (!storeLockIsStale(file, now)) {
      return false;
    }
    let second: string;
    try {
      second = fs.readFileSync(file, 'utf8');
    } catch {
      return true;
    }
    const firstInfo = parseStoreLockInfo(first);
    const secondInfo = parseStoreLockInfo(second);
    if (
      first !== second
      || (firstInfo.pid ?? -1) !== (secondInfo.pid ?? -1)
      || (firstInfo.nonce ?? '') !== (secondInfo.nonce ?? '')
    ) {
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

// SharedArrayBuffer + Atomics.wait is the only portable synchronous sleep in
// both Node and Bun; the CLI mutators are synchronous by contract.
const lockWaitBuffer = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number): void => {
  if (ms > 0) {
    Atomics.wait(lockWaitBuffer, 0, 0, ms);
  }
};

const lockTimeoutError = (file: string, timeoutMs: number): StoreError =>
  new StoreError(
    `Timed out after ${timeoutMs}ms waiting for the connection store lock ${file}.`,
    'store_locked',
    'Another sshya process is writing the store. Retry in a moment; if no sshya process is running, remove the lock file.',
  );

const storeLockBackoff = (remaining: number, attempt: number): number =>
  Math.min(remaining, Math.min(100, 5 * 2 ** Math.min(attempt, 4)) + Math.floor(Math.random() * 10));

const acquireStoreLock = (options: StoreLockOptions = {}): StoreLockOwner => {
  ensureStoreDir();
  const file = getStoreLockPath();
  const timeoutMs = Math.max(25, options.timeoutMs ?? STORE_LOCK_DEFAULT_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  for (;;) {
    const created = createStoreLockFile(file, makeNonce());
    if ('owner' in created) {
      return created.owner;
    }
    if ('error' in created) {
      throw storeIoError('Could not create the connection store lock at', file, created.error);
    }

    const now = Date.now();
    if (stealStoreLock(file, now)) {
      continue;
    }

    const remaining = deadline - now;
    if (remaining <= 0) {
      throw lockTimeoutError(file, timeoutMs);
    }
    sleepSync(storeLockBackoff(remaining, attempt++));
  }
};

/**
 * Async twin of `acquireStoreLock`: the MCP server must not block its event
 * loop (and every other in-flight tool call) with `Atomics.wait` for seconds.
 * The wait between attempts yields to timers and I/O; the critical section
 * itself stays synchronous and short.
 */
const acquireStoreLockAsync = async (options: StoreLockOptions = {}): Promise<StoreLockOwner> => {
  ensureStoreDir();
  const file = getStoreLockPath();
  const timeoutMs = Math.max(25, options.timeoutMs ?? STORE_LOCK_DEFAULT_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  for (;;) {
    const created = createStoreLockFile(file, makeNonce());
    if ('owner' in created) {
      return created.owner;
    }
    if ('error' in created) {
      throw storeIoError('Could not create the connection store lock at', file, created.error);
    }

    const now = Date.now();
    if (stealStoreLock(file, now)) {
      continue;
    }

    const remaining = deadline - now;
    if (remaining <= 0) {
      throw lockTimeoutError(file, timeoutMs);
    }
    const backoff = storeLockBackoff(remaining, attempt++);
    await new Promise<void>(resolve => {
      setTimeout(resolve, backoff);
    });
  }
};

const releaseStoreLock = (owner: StoreLockOwner): void => releaseOwnedLock(owner.file, owner.nonce);

let storeLockDepth = 0;

/**
 * Serialize a read-modify-write across processes. Reentrant inside the same
 * process so `upsertConnection()`/`replaceConnections()` can be composed.
 */
export const withStoreLock = <T>(fn: () => T, options: StoreLockOptions = {}): T => {
  if (storeLockDepth > 0) {
    storeLockDepth += 1;
    try {
      return fn();
    } finally {
      storeLockDepth -= 1;
    }
  }

  const owner = acquireStoreLock(options);
  storeLockDepth = 1;
  try {
    return fn();
  } finally {
    storeLockDepth = 0;
    releaseStoreLock(owner);
  }
};

/**
 * Async acquisition for long-lived processes (the MCP server). Waits for the
 * lock with timers instead of `Atomics.wait`, then runs `fn` synchronously while
 * the lock is held. `fn` must be synchronous: the reentrancy depth is a plain
 * counter, so awaiting inside it would let another request bypass the lock.
 */
export const withStoreLockAsync = async <T>(fn: () => T, options: StoreLockOptions = {}): Promise<T> => {
  if (storeLockDepth > 0) {
    storeLockDepth += 1;
    try {
      return fn();
    } finally {
      storeLockDepth -= 1;
    }
  }

  const owner = await acquireStoreLockAsync(options);
  storeLockDepth = 1;
  try {
    return fn();
  } finally {
    storeLockDepth = 0;
    releaseStoreLock(owner);
  }
};

interface Mutation<T> {
  /** Present only when the store changed. */
  next?: Connection[];
  result: T;
}

const mutateStore = <T>(
  fn: (connections: Connection[]) => Mutation<T>,
  options: StoreLockOptions = {},
): T =>
  withStoreLock(() => {
    const connections = readConnectionsUncached();
    const outcome = fn(connections);
    if (outcome.next) {
      writeStore(outcome.next);
    }
    return outcome.result;
  }, options);

/**
 * Create the store and normalize legacy data on disk.
 *
 * The CLI entry no longer calls this: `readDB()` tolerates a missing file,
 * the atomic writer creates the directory, and normalization already happens
 * in memory on read, so the next write persists it. This stays for long-lived
 * entrypoints (the MCP server) and for explicit setup/tests.
 */
export const initDB = () => {
  ensureStoreDir();
  const dbPath = getDbPath();
  const stat = statStore(dbPath);
  if (!stat) {
    // Re-check under the lock: another process may have created the store
    // between our stat and this write, and an empty snapshot must not win.
    withStoreLock(() => {
      const freshStat = statStore(dbPath);
      if (!freshStat) {
        writeStore([]);
        return;
      }
      assertRegularFile(freshStat, dbPath);
      const freshRaw = readStoreRaw(dbPath);
      const fresh = parseStore(freshRaw, dbPath).map(normalizeConnection);
      if (freshRaw !== undefined && freshRaw.trim().length > 0 && JSON.stringify(fresh, null, 2) !== freshRaw) {
        writeStore(fresh);
      }
    });
    return;
  }
  assertRegularFile(stat, dbPath);

  // Compare against the exact buffer we parsed. Two separate reads could let a
  // concurrent writer (the detached `__sync` child) slip in between and be
  // reverted by our stale snapshot.
  const raw = readStoreRaw(dbPath);
  const normalized = parseStore(raw, dbPath).map(normalizeConnection);
  if (JSON.stringify(normalized, null, 2) === raw) {
    return;
  }

  withStoreLock(() => {
    const freshRaw = readStoreRaw(dbPath);
    const fresh = parseStore(freshRaw, dbPath).map(normalizeConnection);
    // An empty file is already a valid empty store; rewriting it would make a
    // read-only store fail init for no benefit.
    if (freshRaw === undefined || freshRaw.trim().length === 0) {
      return;
    }
    if (JSON.stringify(fresh, null, 2) !== freshRaw) {
      writeStore(fresh);
    }
  });
};

const buildConnection = (
  connections: Connection[],
  input: { alias: string; user: string; host: string; key_path?: string; port?: string; remote_path?: string; readonly?: boolean },
): Connection => ({
  id: connections.length > 0 ? Math.max(...connections.map(connection => connection.id)) + 1 : 1,
  alias: input.alias.trim(),
  user: input.user.trim(),
  host: input.host.trim(),
  key_path: expandHomePath(normalizeOptionalString(input.key_path)),
  port: normalizeOptionalString(input.port),
  remote_path: normalizeOptionalString(input.remote_path),
  readonly: input.readonly === true ? true : undefined,
});

export const addConnection = (
  alias: string,
  user: string,
  host: string,
  key_path?: string,
  port?: string,
  remote_path?: string,
  isReadonly?: boolean,
) => {
  const normalizedAlias = alias.trim();
  return mutateStore(connections => {
    if (connections.some(connection => connection.alias === normalizedAlias)) {
      throw new AlreadyExistsError(normalizedAlias);
    }
    const newConnection = buildConnection(connections, {
      alias,
      user,
      host,
      key_path,
      port,
      remote_path,
      readonly: isReadonly,
    });
    // Copy-on-write: the cached array is only replaced by a successful write.
    return { next: [...connections, newConnection], result: newConnection };
  });
};

/** A snapshot callers may sort or filter without touching the cache itself. */
export const getConnections = () => {
  return readDB().slice();
};

export const getConnectionByAlias = (alias: string) => {
  const connections = readDB();
  return connections.find(connection => connection.alias === alias);
};

export const removeConnection = (alias: string) => {
  return mutateStore(connections => {
    const target = connections.find(connection => connection.alias === alias);
    if (target?.link) {
      throw new LinkedConnectionError(alias, 'removal');
    }
    const next = connections.filter(connection => connection.alias !== alias);
    if (next.length === connections.length) {
      return { result: false };
    }
    return { next, result: true };
  });
};

export interface MutateConnectionOptions {
  /**
   * Refuse to clear `readonly` from inside the lock. MCP sets this so the
   * check cannot be raced by a writer that sets the flag after the caller's
   * pre-check (the flag is sticky for agents).
   */
  refuseReadonlyClear?: boolean;
}

export const updateConnection = (
  alias: string,
  newUser: string,
  newHost: string,
  newKeyPath?: string,
  newPort?: string,
  newRemotePath?: string,
  newAlias?: string,
  newReadonly?: boolean,
  options: MutateConnectionOptions = {},
) => {
  return mutateStore(connections => {
    const index = connections.findIndex(connection => connection.alias === alias);
    if (index === -1) {
      return { result: false };
    }

    const connection: Connection = { ...connections[index]! };
    if (options.refuseReadonlyClear && connection.readonly === true && newReadonly === false) {
      throw new ReadonlyConnectionError(connection.alias);
    }
    const normalizedAlias = (newAlias ?? alias).trim();
    if (!normalizedAlias) {
      throw new Error('Alias cannot be empty.');
    }
    if (normalizedAlias !== alias && connections.some(existing => existing.alias === normalizedAlias)) {
      throw new AlreadyExistsError(normalizedAlias);
    }

    const nextKeyPath = expandHomePath(normalizeOptionalString(newKeyPath));
    const nextPort = normalizeOptionalString(newPort);
    if (connection.link) {
      const link = { ...connection.link };
      if (
        normalizedAlias !== connection.alias
        || newUser.trim() !== connection.user
        || newHost.trim() !== connection.host
        || nextPort !== connection.port
      ) {
        throw new LinkedConnectionError(connection.alias, 'changes to alias, user, host, or port');
      }
      if (nextKeyPath !== connection.key_path) {
        // An explicit local key wins over the synced one; clearing it hands the
        // key back to the next sync.
        if (nextKeyPath) {
          link.localKey = true;
        } else {
          delete link.localKey;
        }
      }
      connection.link = link;
    }

    connection.alias = normalizedAlias;
    connection.user = newUser.trim();
    connection.host = newHost.trim();
    connection.key_path = nextKeyPath;
    connection.port = nextPort;
    connection.remote_path = normalizeOptionalString(newRemotePath);
    if (newReadonly !== undefined) {
      connection.readonly = newReadonly === true ? true : undefined;
    }
    const next = connections.slice();
    next[index] = connection;
    return { next, result: true };
  });
};

/**
 * Add a connection, or replace an existing alias when `overwrite` is true.
 * Idempotent so agents can declare desired state repeatedly.
 *
 * Overwrite merges: optional fields the caller leaves undefined keep their
 * stored value (`add --force` must not silently drop a key, port, or remote
 * path). Linked entries keep their lazybackup-owned fields and local overlay.
 */
export const upsertConnection = (
  data: {
    alias: string;
    user: string;
    host: string;
    key_path?: string;
    port?: string;
    remote_path?: string;
    readonly?: boolean;
  },
  overwrite: boolean = false,
  options: MutateConnectionOptions = {},
) => {
  const wantedAlias = data.alias.trim();
  return mutateStore(connections => {
    const index = connections.findIndex(connection => connection.alias === wantedAlias);
    if (index === -1) {
      const newConnection = buildConnection(connections, data);
      return { next: [...connections, newConnection], result: newConnection };
    }

    if (!overwrite) {
      throw new AlreadyExistsError(wantedAlias);
    }

    const existing: Connection = { ...connections[index]! };
    if (options.refuseReadonlyClear && existing.readonly === true && data.readonly === false) {
      throw new ReadonlyConnectionError(existing.alias);
    }
    if (existing.link) {
      const link = { ...existing.link };
      const nextPort = data.port === undefined ? existing.port : normalizeOptionalString(data.port);
      if (
        existing.alias !== wantedAlias
        || data.user.trim() !== existing.user
        || data.host.trim() !== existing.host
        || nextPort !== existing.port
      ) {
        throw new LinkedConnectionError(existing.alias, 'changes to alias, user, host, or port');
      }
      if (data.key_path !== undefined) {
        const nextKeyPath = expandHomePath(normalizeOptionalString(data.key_path));
        if (nextKeyPath !== existing.key_path) {
          if (nextKeyPath) {
            link.localKey = true;
          } else {
            delete link.localKey;
          }
          existing.key_path = nextKeyPath;
        }
      }
      if (data.remote_path !== undefined) {
        existing.remote_path = normalizeOptionalString(data.remote_path);
      }
      if (data.readonly !== undefined) {
        existing.readonly = data.readonly === true ? true : undefined;
      }
      existing.link = link;
    } else {
      existing.alias = wantedAlias;
      existing.user = data.user.trim();
      existing.host = data.host.trim();
      if (data.key_path !== undefined) {
        existing.key_path = expandHomePath(normalizeOptionalString(data.key_path));
      }
      if (data.port !== undefined) {
        existing.port = normalizeOptionalString(data.port);
      }
      if (data.remote_path !== undefined) {
        existing.remote_path = normalizeOptionalString(data.remote_path);
      }
      if (data.readonly !== undefined) {
        existing.readonly = data.readonly === true ? true : undefined;
      }
    }

    const next = connections.slice();
    next[index] = existing;
    return { next, result: existing };
  });
};

/**
 * Replace the whole store. Used by link sync and import, which compute the next
 * state from a fresh read inside their own `withStoreLock()` section.
 */
export const replaceConnections = (connections: Connection[]) => {
  withStoreLock(() => {
    // Never overwrite a store that no longer parses: the caller's snapshot
    // would hide the damage (an external truncation, a bad manual edit).
    readConnectionsUncached();
    writeStore(connections.map(normalizeConnection));
  });
};

/** `lastUsed` writes for an alias older than this are skipped. */
const USAGE_THROTTLE_MS = 60_000;
const USAGE_LOCK_TIMEOUT_MS = 250;

/**
 * Compute the next store for a usage update, or undefined when nothing should
 * be written. Within the throttle window only a connection that is already the
 * most recently used one is skipped: skipping a *different* alias would leave
 * it behind the previous command in the picker (A, B, A used to reorder to
 * B, A). A batch marks every requested alias at once, so a multi-host run
 * does not leave one of its own hosts older than the rest.
 */
const applyUsageUpdate = (
  connections: Connection[],
  wanted: Set<string>,
  now: number,
): Connection[] | undefined => {
  let latest = 0;
  for (const connection of connections) {
    if (typeof connection.lastUsed === 'number' && connection.lastUsed > latest) {
      latest = connection.lastUsed;
    }
  }
  const needsWrite = connections.some(connection =>
    wanted.has(connection.alias)
    && !(
      typeof connection.lastUsed === 'number'
      && now - connection.lastUsed < USAGE_THROTTLE_MS
      && connection.lastUsed >= latest
    ),
  );
  if (!needsWrite) {
    return undefined;
  }
  return connections.map(connection =>
    wanted.has(connection.alias) ? { ...connection, lastUsed: now } : connection,
  );
};

const writeUsage = (wanted: Set<string>): void => {
  const connections = readConnectionsUncached();
  const next = applyUsageUpdate(connections, wanted, Date.now());
  if (next) {
    writeStore(next);
  }
};

/**
 * Record usage for several aliases with a single read/write of the store.
 * `run_on_many` updates up to 50 hosts per call; one write per call keeps the
 * long-lived MCP server from rewriting the whole file once per host.
 *
 * Best effort by design: a read-only store, a busy lock, or a full disk must
 * not break `run`/`connect`/`print`. An alias used within the last minute is
 * skipped only when it is already the most recent one.
 */
export const recordConnectionsUsage = (aliases: Iterable<string>) => {
  const wanted = new Set(aliases);
  if (wanted.size === 0) {
    return;
  }

  try {
    withStoreLock(() => writeUsage(wanted), { timeoutMs: USAGE_LOCK_TIMEOUT_MS });
  } catch {
    // Usage tracking is not worth failing a command (read-only store, lock
    // contention, ENOSPC).
  }
};

/** MCP variant: waits for the lock without blocking the server event loop. */
export const recordConnectionsUsageAsync = async (aliases: Iterable<string>): Promise<void> => {
  const wanted = new Set(aliases);
  if (wanted.size === 0) {
    return;
  }

  try {
    await withStoreLockAsync(() => writeUsage(wanted), { timeoutMs: USAGE_LOCK_TIMEOUT_MS });
  } catch {
    // Same best-effort contract as the synchronous variant.
  }
};

export const recordConnectionUsage = (alias: string) => {
  recordConnectionsUsage([alias]);
};
