import fs from 'fs';
import { expandHomePath, getConnections, replaceConnections, type Connection, type ConnectionLink } from '../database';
import {
  DEFAULT_KEY_MAP,
  loadLinkConfig,
  readLinkState,
  resolveLocalKeyPath,
  writeLinkState,
  type KeyMapEntry,
  type LinkConfig,
  type LinkState,
} from './config';
import { ensureDeviceKey, readDeviceKey, type DeviceKey } from './deviceKey';
import {
  fetchLazybackupSnapshot,
  LinkFetchError,
  updateAuthorizedKey,
  type FetchLike,
  type LazybackupServer,
  type LazybackupSnapshot,
} from './lazybackup';

export interface SyncWarning {
  alias: string;
  kind: 'missing_key' | 'vault_key' | 'inline_key' | 'password_auth' | 'authorize_failed';
  message: string;
  errorKind?: string;
}

/** A key-auth server with no usable local key: lazybackup can install ours. */
export interface PendingAuthorization {
  serverId: string;
  alias: string;
  name: string;
}

export interface SyncConflict {
  alias: string;
  name: string;
  reason: string;
}

export interface SyncReport {
  ok: true;
  url: string;
  total: number;
  added: string[];
  updated: string[];
  removed: string[];
  adopted: string[];
  unchanged: number;
  conflicts: SyncConflict[];
  warnings: SyncWarning[];
  /** Aliases where lazybackup just installed this machine's sshya key. */
  authorized: string[];
  /**
   * True when at least one server authorization really failed (or the device
   * key could not be created). `ok` stays true: the server list synced, only
   * the key step needs attention. Servers skipped for lack of time are not
   * failures: they are retried on the next sync.
   */
  authorizationFailed: boolean;
}

/** lazybackup server names are free text; aliases should be shell-friendly. */
export const aliasFromName = (name: string): string => {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._@-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || 'server';
};

const portString = (port?: number | null): string | undefined =>
  port && port !== 22 ? String(port) : undefined;

const sameTarget = (a: Pick<Connection, 'user' | 'host' | 'port'>, b: Pick<Connection, 'user' | 'host' | 'port'>): boolean =>
  a.user === b.user && a.host === b.host && (a.port ?? '22') === (b.port ?? '22');

interface Desired {
  server: LazybackupServer;
  alias: string;
  user: string;
  host: string;
  port?: string;
  keyPath?: string;
  warning?: SyncWarning;
  /** No local key resolved for a key-auth server. */
  needsDeviceKey: boolean;
}

const describeKey = (
  server: LazybackupServer,
  alias: string,
  snapshot: LazybackupSnapshot,
  keyMap: KeyMapEntry[],
  exists: (file: string) => boolean = fs.existsSync,
  vaultKeys: Record<string, string> = {},
): { keyPath?: string; warning?: SyncWarning } => {
  if (server.authType === 'password') {
    return {
      warning: {
        alias,
        kind: 'password_auth',
        message: 'Uses password auth in lazybackup: interactive connect prompts for it, `run` needs --allow-password.',
      },
    };
  }
  const mapped = server.sshKeyId ? vaultKeys[server.sshKeyId] : undefined;
  if (mapped) {
    const keyPath = expandHomePath(mapped) ?? mapped;
    if (exists(keyPath)) {
      return { keyPath };
    }
    return {
      warning: {
        alias,
        kind: 'missing_key',
        message: `Mapped key ${mapped} does not exist on this machine; fix it with \`sshya link key ${server.sshKeyId} <path>\`.`,
      },
    };
  }
  const remoteKeyPath = server.systemKeyPath
    || (server.sshKeyId ? snapshot.keys.find(key => key.id === server.sshKeyId)?.privateKeyPath ?? undefined : undefined);
  if (remoteKeyPath) {
    const keyPath = resolveLocalKeyPath(remoteKeyPath, keyMap, exists);
    return keyPath
      ? { keyPath }
      : {
          warning: {
            alias,
            kind: 'missing_key',
            message: `Key ${remoteKeyPath} has no local match; ssh falls back to your agent/default keys. Set one with \`sshya update ${alias} --key <path>\`.`,
          },
        };
  }
  if (server.sshKeyId) {
    return {
      warning: {
        alias,
        kind: 'vault_key',
        message: `Key "${snapshot.keys.find(key => key.id === server.sshKeyId)?.name ?? server.sshKeyId}" is stored inside lazybackup and is never exported; map it once with \`sshya link key ${server.sshKeyId} <path>\` (or use your ssh-agent).`,
      },
    };
  }
  return {
    warning: {
      alias,
      kind: 'inline_key',
      message: `Key was pasted into lazybackup and is never exported; run \`sshya update ${alias} --key <path>\` or use your ssh-agent.`,
    },
  };
};

/**
 * Compute the next local store from the current one plus a lazybackup
 * snapshot. Pure apart from the `exists` probe, so it is easy to test.
 *
 * - Linked connections (matched by lazybackup id) follow the web: alias,
 *   user, host, port, and (unless overridden locally) key_path.
 * - A local, unlinked connection with the same alias and target is adopted
 *   (keeps lastUsed/remote_path/readonly/key_path).
 * - A local, unlinked connection with the same alias but another target is a
 *   conflict: it is left alone and the server is skipped.
 * - Linked connections that disappeared from lazybackup are removed.
 * - A key-auth server without a usable local key uses this machine's device
 *   key once lazybackup installed it (`link.deviceKey` matches, or the id is
 *   in `authorizedIds`); otherwise it is returned in `pending`.
 */
export const planSync = (
  local: Connection[],
  snapshot: LazybackupSnapshot,
  options: {
    url: string;
    keyMap?: KeyMapEntry[];
    vaultKeys?: Record<string, string>;
    exists?: (file: string) => boolean;
    deviceKey?: Pick<DeviceKey, 'path' | 'fingerprint'>;
    authorizedIds?: ReadonlySet<string>;
  },
): { next: Connection[]; report: SyncReport; pending: PendingAuthorization[] } => {
  const keyMap = options.keyMap ?? DEFAULT_KEY_MAP;
  const report: SyncReport = {
    ok: true,
    url: options.url,
    total: snapshot.servers.length,
    added: [],
    updated: [],
    removed: [],
    adopted: [],
    unchanged: 0,
    conflicts: [],
    warnings: [],
    authorized: [],
    authorizationFailed: false,
  };
  const pending: PendingAuthorization[] = [];
  const deviceKey = options.deviceKey;

  /**
   * Key for a server given the fingerprint recorded on its link. Queues the
   * server for authorization when only the device key could reach it.
   */
  const resolveKey = (want: Desired, recorded: string | undefined, alias: string, queue: boolean) => {
    const fingerprint = deviceKey && options.authorizedIds?.has(want.server.id) ? deviceKey.fingerprint : recorded;
    if (!want.needsDeviceKey) {
      return { keyPath: want.keyPath, warning: want.warning, fingerprint };
    }
    if (deviceKey && fingerprint === deviceKey.fingerprint) {
      return { keyPath: deviceKey.path, warning: undefined, fingerprint };
    }
    if (queue) {
      pending.push({ serverId: want.server.id, alias, name: want.server.name });
    }
    return { keyPath: undefined, warning: want.warning, fingerprint };
  };

  // Stable alias per server, without ever moving an already-linked server to
  // a different host: reserve the current alias of every linked connection
  // whose remote name still produces that same slug. New servers (including a
  // duplicate name with a smaller id) then get a suffix instead of stealing it.
  const remoteById = new Map(snapshot.servers.map(server => [server.id, server]));
  const reservedByServer = new Map<string, string>();
  const aliasOwners = new Map<string, string>();
  for (const connection of local) {
    if (!connection.link) {
      continue;
    }
    const remote = remoteById.get(connection.link.id);
    if (
      remote
      && aliasFromName(remote.name) === connection.alias
      && !aliasOwners.has(connection.alias)
    ) {
      reservedByServer.set(remote.id, connection.alias);
      aliasOwners.set(connection.alias, remote.id);
    }
  }

  const desired: Desired[] = [...snapshot.servers]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(server => {
      let alias = reservedByServer.get(server.id);
      if (!alias) {
        const base = aliasFromName(server.name);
        alias = base;
        for (let n = 2; aliasOwners.has(alias); n++) {
          alias = `${base}-${n}`;
        }
        aliasOwners.set(alias, server.id);
      }
      const { keyPath, warning } = describeKey(server, alias, snapshot, keyMap, options.exists, options.vaultKeys);
      return {
        server,
        alias,
        user: server.username.trim(),
        host: server.host.trim(),
        port: portString(server.port),
        keyPath,
        warning,
        needsDeviceKey: !keyPath && server.authType === 'key',
      };
    });

  const remoteIds = new Set(snapshot.servers.map(server => server.id));
  const next: Connection[] = [];
  for (const connection of local) {
    if (connection.link && !remoteIds.has(connection.link.id)) {
      report.removed.push(connection.alias);
      continue;
    }
    next.push({ ...connection, ...(connection.link ? { link: { ...connection.link } } : {}) });
  }

  const byLinkId = new Map(next.filter(c => c.link).map(c => [c.link!.id, c]));
  let nextId = next.reduce((max, c) => Math.max(max, c.id), 0) + 1;

  // Process already-linked servers first so their aliases are claimed before
  // new servers are checked for conflicts.
  const ordered = [
    ...desired.filter(d => byLinkId.has(d.server.id)),
    ...desired.filter(d => !byLinkId.has(d.server.id)),
  ];

  for (const want of ordered) {
    const baseLink: ConnectionLink = {
      source: 'lazybackup',
      id: want.server.id,
      name: want.server.name,
      auth: want.server.authType,
    };
    const withDevice = (fingerprint: string | undefined): ConnectionLink =>
      fingerprint ? { ...baseLink, deviceKey: fingerprint } : baseLink;
    const existing = byLinkId.get(want.server.id);
    const aliasHolder = next.find(c => c.alias === want.alias && c !== existing);

    if (existing) {
      let alias = want.alias;
      if (aliasHolder) {
        // Renamed in the web onto an alias taken locally: keep the old alias.
        report.conflicts.push({ alias: want.alias, name: want.server.name, reason: `alias already used by a local connection; kept "${existing.alias}"` });
        alias = existing.alias;
      }
      const localKey = existing.link?.localKey === true;
      const resolved = resolveKey(want, existing.link?.deviceKey, alias, !localKey);
      const before = JSON.stringify(existing);
      existing.alias = alias;
      existing.user = want.user;
      existing.host = want.host;
      existing.port = want.port;
      existing.key_path = localKey ? existing.key_path : resolved.keyPath;
      existing.link = { ...withDevice(resolved.fingerprint), ...(localKey ? { localKey: true } : {}) };
      if (JSON.stringify(existing) === before) {
        report.unchanged++;
      } else {
        report.updated.push(alias);
      }
      if (resolved.warning && !localKey) {
        report.warnings.push({ ...resolved.warning, alias });
      }
      continue;
    }

    if (aliasHolder) {
      if (!aliasHolder.link && sameTarget(aliasHolder, want)) {
        // Same server already stored locally: adopt it and keep local extras.
        const resolved = resolveKey(want, undefined, want.alias, !aliasHolder.key_path);
        const keepLocalKey = Boolean(aliasHolder.key_path) && aliasHolder.key_path !== resolved.keyPath;
        aliasHolder.key_path = keepLocalKey ? aliasHolder.key_path : resolved.keyPath;
        aliasHolder.port = want.port;
        aliasHolder.link = { ...withDevice(resolved.fingerprint), ...(keepLocalKey ? { localKey: true } : {}) };
        report.adopted.push(want.alias);
        if (resolved.warning && !keepLocalKey) {
          report.warnings.push(resolved.warning);
        }
        continue;
      }
      report.conflicts.push({
        alias: want.alias,
        name: want.server.name,
        reason: aliasHolder.link
          ? 'alias already used by another linked server'
          : `a local connection with this alias points to ${aliasHolder.user}@${aliasHolder.host}; rename or remove it to sync this server`,
      });
      continue;
    }

    const resolved = resolveKey(want, undefined, want.alias, true);
    next.push({
      id: nextId++,
      alias: want.alias,
      user: want.user,
      host: want.host,
      port: want.port,
      key_path: resolved.keyPath,
      link: withDevice(resolved.fingerprint),
    });
    report.added.push(want.alias);
    if (resolved.warning) {
      report.warnings.push(resolved.warning);
    }
  }

  return { next, report, pending };
};

export interface SyncOptions {
  /**
   * Global budget for the HTTP fetch (all requests together), not per
   * request. The key-authorization phase has its own budget afterwards.
   */
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  config?: LinkConfig;
  /**
   * `all` (explicit sync) tries every pending server; `auto` skips servers
   * that failed within the last day and caps the time spent; `off` skips it.
   */
  authorize?: 'all' | 'auto' | 'off';
  /**
   * On-demand refresh for a missing alias: record `lastAliasMissAt` instead of
   * `lastSyncAt`, so a later auto-sync still authorizes keys.
   */
  aliasMiss?: boolean;
  /** Test hook: cap the automatic authorization budget. */
  authorizeBudgetMs?: number;
  /** Test hook: use this key instead of the one next to the store. */
  deviceKey?: DeviceKey;
}

/**
 * After a failed authorization, auto-sync leaves that server alone this long.
 * A permanent failure (for example a 502 writing authorized_keys) must not
 * stall a CLI invocation every hour; an explicit `sshya sync` still retries.
 */
const AUTHORIZE_BACKOFF_MS = 24 * 60 * 60_000;
const AUTHORIZE_TIMEOUT_MS = 45_000;
const AUTO_AUTHORIZE_BUDGET_MS = 10_000;
const AUTHORIZE_CONCURRENCY = 4;

interface AuthorizeOutcome {
  ok: Set<string>;
  failed: Map<string, Error>;
  /**
   * Never sent because the budget ran out before reaching them. These are not
   * failures: no 24 h backoff, retried on the next sync. A fatal error still
   * marks the remaining servers as failed with that same error (retrying any
   * of them would fail identically).
   */
  skipped: Set<string>;
}

/**
 * Ask lazybackup to install the device key on each pending server. A missing
 * permission or an old lazybackup fails every server the same way, so the
 * first such error stops further requests. Items the budget never reached are
 * reported as skipped, not failed.
 */
const authorizeServers = async (
  config: LinkConfig,
  pending: PendingAuthorization[],
  deviceKey: DeviceKey,
  options: { budgetMs?: number; fetchImpl?: FetchLike },
): Promise<AuthorizeOutcome> => {
  const outcome: AuthorizeOutcome = { ok: new Set(), failed: new Map(), skipped: new Set() };
  const deadline = options.budgetMs ? Date.now() + options.budgetMs : undefined;
  let fatal: Error | undefined;
  const queue = [...pending];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const remaining = deadline ? deadline - Date.now() : AUTHORIZE_TIMEOUT_MS;
      if (fatal) {
        outcome.failed.set(item.serverId, fatal);
        continue;
      }
      if (remaining <= 0) {
        outcome.skipped.add(item.serverId);
        continue;
      }
      try {
        await updateAuthorizedKey(config, item.serverId, deviceKey.publicKey, 'authorize', {
          timeoutMs: Math.min(remaining, AUTHORIZE_TIMEOUT_MS),
          fetchImpl: options.fetchImpl,
        });
        outcome.ok.add(item.serverId);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (err instanceof LinkFetchError && ['link_forbidden', 'link_unsupported', 'link_unauthorized', 'link_access_blocked'].includes(err.errorKind)) {
          fatal = error;
        }
        outcome.failed.set(item.serverId, error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(AUTHORIZE_CONCURRENCY, pending.length) }, worker));
  return outcome;
};

const authorizeWarning = (alias: string, err: Error): SyncWarning => {
  const hint = err instanceof LinkFetchError && err.hint ? ` ${err.hint}` : '';
  return {
    alias,
    kind: 'authorize_failed',
    message: `lazybackup could not install this machine's sshya key: ${err.message}${hint}`,
    ...(err instanceof LinkFetchError ? { errorKind: err.errorKind } : {}),
  };
};

/** Local failure (for example ssh-keygen): warn, but do not back servers off. */
const localAuthorizeWarning = (alias: string, err: Error): SyncWarning => ({
  alias,
  kind: 'authorize_failed',
  message: `Could not create this machine's sshya key: ${err.message}`,
});

/** Fetch from lazybackup and rewrite the local store. Throws LinkFetchError. */
export const syncLink = async (options: SyncOptions = {}): Promise<SyncReport> => {
  const config = options.config ?? loadLinkConfig();
  if (!config) {
    throw new LinkFetchError('No lazybackup link configured.', 'link_unreachable', 'Run `sshya link set <url> --token <token>` first.');
  }
  const attemptAt = Date.now();
  // One deadline for the whole fetch: /api/servers, /api/ssh-keys, and any
  // retry share `options.timeoutMs` instead of each getting the full budget.
  const deadline = options.timeoutMs ? attemptAt + options.timeoutMs : undefined;
  try {
    const snapshot = await fetchLazybackupSnapshot(config, {
      timeoutMs: options.timeoutMs,
      deadline,
      fetchImpl: options.fetchImpl,
    });
    const local = getConnections();
    const planOptions = { url: config.url, keyMap: config.keyMap, vaultKeys: config.vaultKeys };
    let deviceKey = options.deviceKey ?? readDeviceKey();
    let { next, report, pending } = planSync(local, snapshot, { ...planOptions, deviceKey });

    const pendingIds = new Set(pending.map(item => item.serverId));
    const failures = Object.fromEntries(
      Object.entries(readLinkState().authorizeFailures ?? {}).filter(([id]) => pendingIds.has(id)),
    );
    const mode = options.authorize ?? 'all';
    if (mode !== 'off' && config.authorizeKeys !== false && pending.length > 0) {
      const now = Date.now();
      const due = mode === 'auto'
        ? pending.filter(item => !failures[item.serverId] || now - failures[item.serverId]!.at >= AUTHORIZE_BACKOFF_MS)
        : pending;
      if (due.length > 0) {
        let outcome: AuthorizeOutcome;
        let localError: Error | undefined;
        try {
          deviceKey = deviceKey ?? ensureDeviceKey();
        } catch (err) {
          localError = err instanceof Error ? err : new Error(String(err));
        }
        if (localError) {
          // A local problem (ssh-keygen, permissions) is not the server's
          // fault: warn and retry next time instead of a 24 h backoff.
          outcome = { ok: new Set(), failed: new Map(), skipped: new Set(due.map(item => item.serverId)) };
        } else {
          try {
            outcome = await authorizeServers(config, due, deviceKey!, {
              budgetMs: mode === 'auto' ? options.authorizeBudgetMs ?? AUTO_AUTHORIZE_BUDGET_MS : undefined,
              fetchImpl: options.fetchImpl,
            });
          } catch (err) {
            localError = err instanceof Error ? err : new Error(String(err));
            outcome = { ok: new Set(), failed: new Map(), skipped: new Set(due.map(item => item.serverId)) };
          }
        }
        if (outcome.ok.size > 0) {
          ({ next, report } = planSync(local, snapshot, { ...planOptions, deviceKey, authorizedIds: outcome.ok }));
        }
        const at = Date.now();
        for (const item of due) {
          if (outcome.ok.has(item.serverId)) {
            report.authorized.push(item.alias);
            delete failures[item.serverId];
            continue;
          }
          if (outcome.skipped.has(item.serverId)) {
            // Budget/local error: drop any stale failure and retry next time.
            delete failures[item.serverId];
            if (localError) {
              report.warnings = report.warnings.map(warning =>
                warning.alias === item.alias ? localAuthorizeWarning(item.alias, localError!) : warning,
              );
            }
            continue;
          }
          const error = outcome.failed.get(item.serverId);
          if (error) {
            failures[item.serverId] = { at, error: error.message };
            report.warnings = report.warnings.map(warning =>
              warning.alias === item.alias ? authorizeWarning(item.alias, error) : warning,
            );
          }
        }
      }
    }

    const changed = report.added.length + report.updated.length + report.removed.length + report.adopted.length > 0;
    if (changed) {
      replaceConnections(next);
    }
    report.authorizationFailed = report.warnings.some(warning => warning.kind === 'authorize_failed');
    const now = Date.now();
    if (options.aliasMiss) {
      // An alias-miss refresh intentionally does not satisfy the TTL: the next
      // auto-sync must still run (and authorize the keys it skipped). Drop the
      // failure/attempt markers (the fetch just succeeded, and a "spawn
      // pending" marker would otherwise delay that auto-sync) but keep the old
      // lastSyncAt so the CLI still knows the store has synced before.
      const {
        lastError: _lastError,
        lastAttemptAt: _lastAttemptAt,
        ...previous
      } = readLinkState();
      writeLinkState({
        ...previous,
        lastAliasMissAt: now,
        ...(Object.keys(failures).length > 0 ? { authorizeFailures: failures } : {}),
      });
    } else {
      writeLinkState({
        lastSyncAt: now,
        lastAttemptAt: attemptAt,
        ...(Object.keys(failures).length > 0 ? { authorizeFailures: failures } : {}),
      });
    }
    return report;
  } catch (err) {
    const previous = readLinkState();
    writeLinkState({
      ...previous,
      lastAttemptAt: attemptAt,
      ...(options.aliasMiss ? { lastAliasMissAt: attemptAt } : {}),
      lastError: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
};

/** After a failed attempt, wait this long before auto-sync tries again. */
const FAILURE_BACKOFF_MS = 60_000;
/**
 * Automatic refresh budget for the HTTP fetch, global for the whole sync. The
 * authorization phase that follows has its own budget (`AUTO_AUTHORIZE_BUDGET_MS`),
 * so a first foreground refresh can take up to ~3 s + 10 s plus key generation.
 */
const AUTO_SYNC_TIMEOUT_MS = 3_000;

const disabledValue = (value: string | undefined): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off';
};

/** `SSHYA_LINK_AUTO=0` turns off every automatic refresh (manual sync still works). */
export const autoSyncDisabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  disabledValue(env.SSHYA_LINK_AUTO);

export type AutoSyncGateReason = 'due' | 'disabled' | 'unconfigured' | 'fresh' | 'backoff';

export interface AutoSyncGate {
  due: boolean;
  reason: AutoSyncGateReason;
  config?: LinkConfig;
  state: LinkState;
}

export interface AutoSyncGateOptions {
  config?: LinkConfig;
  state?: LinkState;
  now?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * The detached `__sync` child ignores the "a spawn was just attempted"
   * backoff: it *is* that attempt. Every other caller respects it so a broken
   * entry path is not spawned on every command.
   */
  ignoreRecentAttempt?: boolean;
}

/**
 * Pure decision behind `autoSync`, also used by callers that only need to know
 * whether a refresh is due (the CLI background spawner). A link without a TTL
 * is treated as disabled, matching `autoSync`.
 */
export const autoSyncDue = (options: AutoSyncGateOptions = {}): AutoSyncGate => {
  const state = options.state ?? readLinkState();
  if (autoSyncDisabled(options.env ?? process.env)) {
    return { due: false, reason: 'disabled', state };
  }
  const config = options.config ?? loadLinkConfig();
  if (!config || !config.ttlSeconds) {
    return { due: false, reason: 'unconfigured', state };
  }
  const now = options.now ?? Date.now();
  if (state.lastSyncAt && now - state.lastSyncAt < config.ttlSeconds * 1000) {
    return { due: false, reason: 'fresh', config, state };
  }
  if (
    !options.ignoreRecentAttempt
    && state.lastError
    && state.lastAttemptAt
    && now - state.lastAttemptAt < FAILURE_BACKOFF_MS
  ) {
    return { due: false, reason: 'backoff', config, state };
  }
  // A spawn/refresh was started after the last successful sync but has not
  // finished yet (or its child never ran): do not start another one for a
  // minute. The background child itself passes `ignoreRecentAttempt`: the
  // parent already checked the gate and may have just refreshed `lastAttemptAt`.
  if (
    !options.ignoreRecentAttempt
    && state.lastAttemptAt
    && state.lastAttemptAt > (state.lastSyncAt ?? 0)
    && now - state.lastAttemptAt < FAILURE_BACKOFF_MS
  ) {
    return { due: false, reason: 'backoff', config, state };
  }
  return { due: true, reason: 'due', config, state };
};

/**
 * Best-effort refresh before commands that read connections. Never throws:
 * when lazybackup is unreachable the cached store keeps working.
 * Returns the report when a sync actually ran.
 */
export const autoSync = async (
  options: {
    onError?: (err: unknown) => void;
    fetchImpl?: FetchLike;
    /** Only the detached `__sync` child sets this; see `autoSyncDue`. */
    ignoreRecentAttempt?: boolean;
  } = {},
): Promise<SyncReport | undefined> => {
  const gate = autoSyncDue({ ignoreRecentAttempt: options.ignoreRecentAttempt });
  if (!gate.due || !gate.config) {
    return undefined;
  }
  try {
    return await syncLink({ config: gate.config, timeoutMs: AUTO_SYNC_TIMEOUT_MS, fetchImpl: options.fetchImpl, authorize: 'auto' });
  } catch (err) {
    options.onError?.(err);
    return undefined;
  }
};
