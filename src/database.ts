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

const statStore = (dbPath: string): fs.Stats | undefined => {
  // One stat instead of existsSync + statSync. Any failure (missing file, an
  // unreadable directory) used to be treated as an empty store; treating an
  // EACCES store as empty is exactly how a read-modify-write wipes it, so only
  // "missing" paths are empty now.
  try {
    return fs.statSync(dbPath, { throwIfNoEntry: false });
  } catch (err) {
    const code = errnoOf(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw storeIoError('Could not inspect the connection store at', dbPath, err);
  }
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
const writeStore = (data: Connection[]): void => {
  ensureStoreDir();
  const dbPath = getDbPath();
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
      path: dbPath,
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
const STORE_LOCK_DEFAULT_TIMEOUT_MS = 5_000;

/** `<store>.lock`; the directory is created 0700 on first write. */
export const getStoreLockPath = (dbPath: string = getDbPath()): string => `${dbPath}.lock`;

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

const readStoreLockInfo = (file: string): StoreLockInfo => {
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
    const parsed = JSON.parse(raw) as { pid?: unknown; nonce?: unknown; at?: unknown };
    return {
      ...(typeof parsed.pid === 'number' && Number.isFinite(parsed.pid) ? { pid: parsed.pid } : {}),
      ...(typeof parsed.nonce === 'string' && parsed.nonce ? { nonce: parsed.nonce } : {}),
      ...(typeof parsed.at === 'number' && Number.isFinite(parsed.at) ? { at: parsed.at } : {}),
    };
  } catch {
    // Tolerate the old "<pid> <timestamp>" lock (or a partially written one).
    const [pid, at] = raw.split(/\s+/);
    return {
      ...(Number.isFinite(Number(pid)) ? { pid: Number(pid) } : {}),
      ...(Number.isFinite(Number(at)) ? { at: Number(at) } : {}),
    };
  }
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

const storeLockIsStale = (file: string, now: number): boolean => {
  let mtime: number | undefined;
  try {
    mtime = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  } catch {
    mtime = undefined;
  }
  if (mtime === undefined) {
    return true;
  }
  const info = readStoreLockInfo(file);
  if (info.pid !== undefined && !pidIsAlive(info.pid)) {
    return true;
  }
  const at = info.at ?? mtime;
  return now - at > STORE_LOCK_STALE_MS;
};

/**
 * Remove a stale lock without deleting one another process just created:
 * re-read it immediately before the rename and only move the exact content we
 * judged stale. `rename` also makes the steal winner-take-all.
 */
const stealStoreLock = (file: string, now: number): boolean => {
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
};

// SharedArrayBuffer + Atomics.wait is the only portable synchronous sleep in
// both Node and Bun; the CLI mutators are synchronous by contract.
const lockWaitBuffer = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number): void => {
  if (ms > 0) {
    Atomics.wait(lockWaitBuffer, 0, 0, ms);
  }
};

const acquireStoreLock = (options: StoreLockOptions = {}): StoreLockOwner => {
  ensureStoreDir();
  const file = getStoreLockPath();
  const timeoutMs = Math.max(25, options.timeoutMs ?? STORE_LOCK_DEFAULT_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  for (;;) {
    const nonce = makeNonce();
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, nonce, at: Date.now() }));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return { file, pid: process.pid, nonce };
    } catch (err) {
      if (errnoOf(err) !== 'EEXIST') {
        throw storeIoError('Could not create the connection store lock at', file, err);
      }
    }

    const now = Date.now();
    if (stealStoreLock(file, now)) {
      continue;
    }

    const remaining = deadline - now;
    if (remaining <= 0) {
      throw new StoreError(
        `Timed out after ${timeoutMs}ms waiting for the connection store lock ${file}.`,
        'store_locked',
        'Another sshya process is writing the store. Retry in a moment; if no sshya process is running, remove the lock file.',
      );
    }
    const backoff = Math.min(remaining, Math.min(100, 5 * 2 ** Math.min(attempt++, 4)) + Math.floor(Math.random() * 10));
    sleepSync(backoff);
  }
};

const releaseStoreLock = (owner: StoreLockOwner): void => {
  // Only the process that holds this exact nonce may remove the lock.
  if (readStoreLockInfo(owner.file).nonce !== owner.nonce) {
    return;
  }
  try {
    fs.rmSync(owner.file, { force: true });
  } catch {
    // Best effort: a leftover lock goes stale after 30 s.
  }
};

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
      throw new Error(`Connection with alias "${normalizedAlias}" already exists.`);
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

export const updateConnection = (
  alias: string,
  newUser: string,
  newHost: string,
  newKeyPath?: string,
  newPort?: string,
  newRemotePath?: string,
  newAlias?: string,
  newReadonly?: boolean,
) => {
  return mutateStore(connections => {
    const index = connections.findIndex(connection => connection.alias === alias);
    if (index === -1) {
      return { result: false };
    }

    const connection: Connection = { ...connections[index]! };
    const normalizedAlias = (newAlias ?? alias).trim();
    if (!normalizedAlias) {
      throw new Error('Alias cannot be empty.');
    }
    if (normalizedAlias !== alias && connections.some(existing => existing.alias === normalizedAlias)) {
      throw new Error(`Connection with alias "${normalizedAlias}" already exists.`);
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
) => {
  const wantedAlias = data.alias.trim();
  return mutateStore(connections => {
    const index = connections.findIndex(connection => connection.alias === wantedAlias);
    if (index === -1) {
      const newConnection = buildConnection(connections, data);
      return { next: [...connections, newConnection], result: newConnection };
    }

    if (!overwrite) {
      throw new Error(`Connection with alias "${wantedAlias}" already exists. Use overwrite/--force to replace it.`);
    }

    const existing: Connection = { ...connections[index]! };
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
 * Record usage for several aliases with a single read/write of the store.
 * `run_on_many` updates up to 50 hosts per call; one write per call keeps the
 * long-lived MCP server from rewriting the whole file once per host.
 *
 * Best effort by design: a read-only store, a busy lock, or a full disk must
 * not break `run`/`connect`/`print`. Connections used within the last minute
 * are skipped, which removes most of the write traffic (and races).
 */
export const recordConnectionsUsage = (aliases: Iterable<string>) => {
  const wanted = new Set(aliases);
  if (wanted.size === 0) {
    return;
  }

  try {
    withStoreLock(() => {
      const connections = readConnectionsUncached();
      const now = Date.now();
      let changed = false;
      const next = connections.map(connection => {
        if (!wanted.has(connection.alias)) {
          return connection;
        }
        if (typeof connection.lastUsed === 'number' && now - connection.lastUsed < USAGE_THROTTLE_MS) {
          return connection;
        }
        changed = true;
        return { ...connection, lastUsed: now };
      });
      if (changed) {
        writeStore(next);
      }
    }, { timeoutMs: USAGE_LOCK_TIMEOUT_MS });
  } catch {
    // Usage tracking is not worth failing a command (read-only store, lock
    // contention, ENOSPC).
  }
};

export const recordConnectionUsage = (alias: string) => {
  recordConnectionsUsage([alias]);
};
