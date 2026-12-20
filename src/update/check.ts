import fs from 'fs';
import path from 'path';
import pkg from '../../package.json' with { type: 'json' };
import { getDbDir } from '../dbPath';

/**
 * Version check against npm's dist-tags endpoint plus the small local cache
 * (`update-check.json` next to the store).
 *
 * Everything here is best-effort: the cache is optional, reads never throw,
 * writes are atomic and swallowed on failure, and fetching never throws.
 * Automatic callers gate themselves with `isUpdateCheckDisabled()` first.
 */

export const CURRENT_VERSION: string = pkg?.version ?? '0.0.0';

export const DEFAULT_UPDATE_URL = 'https://registry.npmjs.org/-/package/sshya/dist-tags';
export const UPDATE_FETCH_TIMEOUT_MS = 3000;
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
/** A spawn/attempt marker is honored for an hour so broken spawns do not retry every run. */
export const UPDATE_ATTEMPT_BACKOFF_MS = 60 * 60 * 1000;

export interface UpdateCheckState {
  /** Last completed check (success or failure). */
  checkedAt?: number;
  /** Last valid plain-semver `latest` reported by the registry. */
  latest?: string;
  /** Last fetch failure, if the most recent check failed. */
  lastError?: string;
  /** Last time a background refresh was spawned (CLI backup throttle). */
  lastAttemptAt?: number;
  /** Last time the CLI printed an update notice. */
  cliNotifiedAt?: number;
  /** The `latest` version printed by the CLI notice. */
  cliNotifiedVersion?: string;
}

export const getUpdateCheckPath = (): string => path.join(getDbDir(), 'update-check.json');

const parseState = (value: unknown): UpdateCheckState => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const raw = value as Record<string, unknown>;
  const state: UpdateCheckState = {};
  if (typeof raw.checkedAt === 'number' && Number.isFinite(raw.checkedAt)) {
    state.checkedAt = raw.checkedAt;
  }
  if (typeof raw.latest === 'string' && isPlainSemver(raw.latest)) {
    state.latest = raw.latest;
  }
  if (typeof raw.lastError === 'string' && raw.lastError.length > 0) {
    state.lastError = raw.lastError;
  }
  if (typeof raw.lastAttemptAt === 'number' && Number.isFinite(raw.lastAttemptAt)) {
    state.lastAttemptAt = raw.lastAttemptAt;
  }
  if (typeof raw.cliNotifiedAt === 'number' && Number.isFinite(raw.cliNotifiedAt)) {
    state.cliNotifiedAt = raw.cliNotifiedAt;
  }
  if (typeof raw.cliNotifiedVersion === 'string' && isPlainSemver(raw.cliNotifiedVersion)) {
    state.cliNotifiedVersion = raw.cliNotifiedVersion;
  }
  return state;
};

/** Missing, empty, unreadable, or corrupt cache files all read as empty. */
export const readUpdateCheck = (): UpdateCheckState => {
  let raw: string;
  try {
    raw = fs.readFileSync(getUpdateCheckPath(), 'utf8');
  } catch {
    return {};
  }
  if (!raw.trim()) {
    return {};
  }
  try {
    return parseState(JSON.parse(raw));
  } catch {
    return {};
  }
};

/** Atomic 0600 write; returns false instead of throwing (the cache is optional). */
const writeState = (state: UpdateCheckState): boolean => {
  try {
    const file = getUpdateCheckPath();
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = path.join(
      dir,
      `.${path.basename(file)}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`,
    );
    try {
      fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      fs.chmodSync(temp, 0o600);
      fs.renameSync(temp, file);
    } catch (err) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // Best effort: a leftover temp file is harmless.
      }
      throw err;
    }
    return true;
  } catch {
    return false;
  }
};

export const writeUpdateCheck = (state: UpdateCheckState): boolean => writeState(state);

/** Merge a patch into the freshest cache state (keeps concurrent fields intact). */
export const updateUpdateCheck = (patch: Partial<UpdateCheckState>): UpdateCheckState => {
  const next = { ...readUpdateCheck(), ...patch };
  writeState(next);
  return next;
};

export const clearUpdateCheck = (): void => {
  try {
    fs.rmSync(getUpdateCheckPath(), { force: true });
  } catch {
    // Best effort.
  }
};

/**
 * Plain `X.Y.Z` semver only. Prereleases, build metadata, leading `v`, ranges,
 * and garbage are rejected so a malformed registry value never becomes a
 * notice.
 */
export const parsePlainSemver = (value: unknown): [number, number, number] | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  if (!match) {
    return undefined;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};

export const isPlainSemver = (value: unknown): value is string => parsePlainSemver(value) !== undefined;

export const isNewer = (latest: unknown, current: unknown): boolean => {
  const next = parsePlainSemver(latest);
  const running = parsePlainSemver(current);
  if (!next || !running) {
    return false;
  }
  for (let i = 0; i < 3; i += 1) {
    if (next[i]! !== running[i]!) {
      return next[i]! > running[i]!;
    }
  }
  return false;
};

export interface UpdateCheckGateOptions {
  env?: NodeJS.ProcessEnv;
  /**
   * The running entry path (`process.argv[1]`). Running from source through
   * Bun (`index.ts`) disables the automatic check; tests can inject a path.
   */
  entryPath?: string | null;
}

const OFF_VALUES = new Set(['0', 'false', 'no', 'off']);

/**
 * Automatic checks and notices are off for:
 * - `SSHYA_UPDATE_CHECK=0`
 * - a non-empty `NO_UPDATE_NOTIFIER`
 * - `CI` unless it is empty or explicitly false/0/no/off
 * - a source checkout (entry path ends in `.ts`)
 *
 * Manual `sshya upgrade` checks stay explicit and are not gated by this.
 */
export const isUpdateCheckDisabled = (options: UpdateCheckGateOptions = {}): boolean => {
  const env = options.env ?? process.env;
  const check = env.SSHYA_UPDATE_CHECK?.trim().toLowerCase();
  if (check !== undefined && OFF_VALUES.has(check)) {
    return true;
  }
  if (env.NO_UPDATE_NOTIFIER?.trim()) {
    return true;
  }
  const ci = env.CI?.trim().toLowerCase();
  if (ci && !OFF_VALUES.has(ci)) {
    return true;
  }
  const entryPath = 'entryPath' in options ? options.entryPath : process.argv[1];
  if (entryPath && /\.ts$/i.test(entryPath)) {
    return true;
  }
  return false;
};

export interface FetchLatestOptions {
  version?: string;
  env?: NodeJS.ProcessEnv;
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export type FetchLatestResult =
  | { ok: true; latest: string }
  | { ok: false; error: string };

const describeFetchError = (err: unknown): string => {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return 'request timed out';
    }
    return err.message || err.name;
  }
  return String(err);
};

/** Fetch npm's dist-tags for sshya; never throws. */
export const fetchLatestVersion = async (options: FetchLatestOptions = {}): Promise<FetchLatestResult> => {
  const env = options.env ?? process.env;
  const version = options.version ?? CURRENT_VERSION;
  const url = options.url ?? (env.SSHYA_UPDATE_URL?.trim() || DEFAULT_UPDATE_URL);
  const timeoutMs = options.timeoutMs ?? UPDATE_FETCH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'fetch is not available' };
  }
  try {
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': `sshya/${version}` },
      ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && timeoutMs > 0
        ? { signal: AbortSignal.timeout(timeoutMs) }
        : {}),
    });
    if (!response.ok) {
      return { ok: false, error: `registry returned HTTP ${response.status}` };
    }
    const body = await response.json() as { latest?: unknown };
    if (!isPlainSemver(body?.latest)) {
      return { ok: false, error: 'registry response has no valid latest version' };
    }
    return { ok: true, latest: body.latest };
  } catch (err) {
    return { ok: false, error: describeFetchError(err) };
  }
};

export const updateRefreshDue = (state: UpdateCheckState, now: number = Date.now()): boolean =>
  state.checkedAt === undefined || now - state.checkedAt >= UPDATE_CHECK_TTL_MS;

/** A spawn attempt is suppressed for an hour so a broken child does not retry every run. */
export const updateAttemptDue = (state: UpdateCheckState, now: number = Date.now()): boolean =>
  state.lastAttemptAt === undefined || now - state.lastAttemptAt >= UPDATE_ATTEMPT_BACKOFF_MS;

export interface RefreshUpdateOptions extends FetchLatestOptions {
  now?: number;
}

export type RefreshUpdateResult =
  | { ok: true; latest: string; state: UpdateCheckState }
  | { ok: false; error: string; state: UpdateCheckState };

/** Fetch and persist the result (including failures). Never throws. */
export const refreshUpdateCheck = async (options: RefreshUpdateOptions = {}): Promise<RefreshUpdateResult> => {
  let result: FetchLatestResult;
  try {
    result = await fetchLatestVersion(options);
  } catch (err) {
    result = { ok: false, error: describeFetchError(err) };
  }
  const now = options.now ?? Date.now();
  // Re-read after the fetch so a CLI notice written while the request was in
  // flight is not overwritten.
  const previous = readUpdateCheck();
  const next: UpdateCheckState = result.ok
    ? { ...previous, checkedAt: now, latest: result.latest }
    : { ...previous, checkedAt: now, lastError: result.error };
  if (result.ok) {
    delete next.lastError;
  }
  writeState(next);
  return result.ok
    ? { ok: true, latest: result.latest, state: next }
    : { ok: false, error: result.error, state: next };
};
