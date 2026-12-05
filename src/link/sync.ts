import fs from 'fs';
import {
  expandHomePath,
  getConnections,
  readConnectionsUncached,
  replaceConnections,
  withStoreLock,
  type Connection,
  type ConnectionLink,
} from '../database';
import {
  DEFAULT_KEY_MAP,
  loadLinkConfig,
  readLinkState,
  resolveLocalKeyPath,
  writeLinkState,
  type KeyMapEntry,
  type LinkConfig,
} from './config';
import { acquireSyncLockWait, releaseSyncLock } from './background';
import { ensureDeviceKey, readDeviceKey, type DeviceKey } from './deviceKey';
import { autoSyncDue } from './gate';
import {
  fetchLazybackupSnapshot,
  LinkFetchError,
  updateAuthorizedKey,
  type FetchLike,
  type LazybackupServer,
  type LazybackupSnapshot,
} from './lazybackup';

// Kept exported from here for existing callers/tests; the gate itself is light.
export {
  autoSyncDisabled,
  autoSyncDue,
  type AutoSyncGate,
  type AutoSyncGateOptions,
  type AutoSyncGateReason,
} from './gate';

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
  // whose server still exists, even when the alias carries a duplicate-name
  // suffix such as `web-2`. New servers (including a duplicate name with a
  // smaller id) then get a suffix instead of stealing it. An alias is only
  // released when its owner was really renamed (the remote name now produces
  // another slug) or disappeared.
  const remoteById = new Map(snapshot.servers.map(server => [server.id, server]));
  const reservedByServer = new Map<string, string>();
  const aliasOwners = new Map<string, string>();
  for (const connection of local) {
    if (!connection.link) {
      continue;
    }
    const remote = remoteById.get(connection.link.id);
    if (!remote) {
      continue;
    }
    const nextSlug = aliasFromName(remote.name);
    const unchangedName = connection.link.name
      ? aliasFromName(connection.link.name) === nextSlug
      // Legacy link without a recorded name: `web` and `web-2` still belong to
      // the same display name; `web-prod` does not.
      : connection.alias === nextSlug
        || (
          connection.alias.startsWith(`${nextSlug}-`)
          && /^[0-9]+$/.test(connection.alias.slice(nextSlug.length + 1))
        );
    if (!unchangedName || aliasOwners.has(connection.alias)) {
      continue;
    }
    reservedByServer.set(remote.id, connection.alias);
    aliasOwners.set(connection.alias, remote.id);
  }

  const linkedServerIds = new Set(
    local
      .filter(connection => connection.link && remoteById.has(connection.link.id))
      .map(connection => connection.link!.id),
  );
  const sortedServers = [...snapshot.servers].sort((a, b) => a.id.localeCompare(b.id));
  const desiredFor = (server: LazybackupServer): Desired => {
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
  };
  // Linked servers claim their aliases before new ones, so a renamed linked
  // server does not lose its new slug to a brand-new server with a smaller id.
  const desired: Desired[] = [
    ...sortedServers.filter(server => linkedServerIds.has(server.id)).map(desiredFor),
    ...sortedServers.filter(server => !linkedServerIds.has(server.id)).map(desiredFor),
  ];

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
  /**
   * Take `link-sync.lock` for the whole run (default). Callers that already
   * hold it (the background child, `link set|unset|key|revoke`) pass false.
   */
  lock?: boolean;
  /** How long to wait for a running sync before giving up (default 15 s). */
  lockTimeoutMs?: number;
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
/**
 * Starting a request with less time than this left is pointless: the abort
 * would be mapped to `link_unreachable` and look like a server failure. Treat
 * that server as skipped (retried next sync) instead.
 */
const MIN_AUTHORIZE_REQUEST_MS = 1_500;
/** Permanent authorization failures worth a 24 h backoff. */
const PERMANENT_AUTHORIZE_ERRORS = new Set(['link_forbidden', 'link_unsupported', 'link_authorize_failed']);
const FATAL_AUTHORIZE_ERRORS = new Set([
  ...PERMANENT_AUTHORIZE_ERRORS,
  'link_unauthorized',
  'link_access_blocked',
]);

const isPermanentAuthorizeError = (error: Error): boolean =>
  error instanceof LinkFetchError && PERMANENT_AUTHORIZE_ERRORS.has(error.errorKind);

interface AuthorizeOutcome {
  ok: Set<string>;
  failed: Map<string, Error>;
  /**
   * Never sent, or cut short by the budget or a transient network error. These
   * are not failures: no 24 h backoff, retried on the next sync. A fatal
   * permanent error still marks the remaining servers as failed with that same
   * error (retrying any of them would fail identically).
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
  options: { budgetMs?: number; fetchImpl?: FetchLike; isCurrent?: () => boolean },
): Promise<AuthorizeOutcome> => {
  const outcome: AuthorizeOutcome = { ok: new Set(), failed: new Map(), skipped: new Set() };
  const deadline = options.budgetMs ? Date.now() + options.budgetMs : undefined;
  let fatal: Error | undefined;
  const queue = [...pending];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      // `link revoke`/`unset` may change the config while the network call is
      // in flight; stop before the next request and record nothing.
      if (options.isCurrent && !options.isCurrent()) {
        return;
      }
      const remaining = deadline ? deadline - Date.now() : AUTHORIZE_TIMEOUT_MS;
      if (fatal) {
        if (isPermanentAuthorizeError(fatal)) {
          outcome.failed.set(item.serverId, fatal);
        } else {
          outcome.skipped.add(item.serverId);
        }
        continue;
      }
      if (remaining < MIN_AUTHORIZE_REQUEST_MS) {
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
        if (err instanceof LinkFetchError && FATAL_AUTHORIZE_ERRORS.has(err.errorKind)) {
          fatal = error;
        }
        // Only permanent failures get a 24 h backoff. A timeout (the budget
        // abort maps to `link_unreachable`) is retried on the next sync.
        if (isPermanentAuthorizeError(error)) {
          outcome.failed.set(item.serverId, error);
        } else {
          outcome.skipped.add(item.serverId);
        }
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

const SYNC_LOCK_WAIT_MS = 15_000;
const AUTO_SYNC_LOCK_WAIT_MS = 2_000;

/** Same target and credential: a concurrent `link set` must win. */
const sameLinkTarget = (current: LinkConfig | undefined, expected: LinkConfig): current is LinkConfig =>
  Boolean(
    current
    && current.url === expected.url
    && (current.token ?? '') === (expected.token ?? ''),
  );

/**
 * Fetch from lazybackup and rewrite the local store. Throws LinkFetchError.
 *
 * Network work (fetch + key authorization) happens outside the store lock.
 * The write phase then takes the lock, re-reads the store, and re-runs the pure
 * `planSync()` against that fresh state, so local edits made while the network
 * was busy are never reverted by a stale snapshot. The link config is checked
 * again right before writing: if `link unset`/`set` changed it, nothing is
 * written.
 */
export const syncLink = async (options: SyncOptions = {}): Promise<SyncReport> => {
  const config = options.config ?? loadLinkConfig();
  if (!config) {
    throw new LinkFetchError('No lazybackup link configured.', 'link_unreachable', 'Run `sshya link set <url> --token <token>` first.');
  }

  const lock = options.lock === false
    ? undefined
    : await acquireSyncLockWait({ timeoutMs: options.lockTimeoutMs ?? SYNC_LOCK_WAIT_MS });
  if (options.lock !== false && !lock) {
    throw new Error('Another lazybackup sync is still running; try again in a moment.');
  }

  try {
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
      const planOptions = { url: config.url, keyMap: config.keyMap, vaultKeys: config.vaultKeys };
      let deviceKey = options.deviceKey ?? readDeviceKey();
      const initial = planSync(getConnections(), snapshot, { ...planOptions, deviceKey });

      const pendingIds = new Set(initial.pending.map(item => item.serverId));
      const failures = Object.fromEntries(
        Object.entries(readLinkState().authorizeFailures ?? {}).filter(([id]) => pendingIds.has(id)),
      );
      const mode = options.authorize ?? 'all';
      const authorizedIds = new Set<string>();
      const authorizeErrors = new Map<string, Error>();
      const skippedIds = new Set<string>();
      let localAuthorizeError: Error | undefined;
      let due: PendingAuthorization[] = [];

      // Re-check before the first request and before each one: revoke/unset
      // may land while a slow authorization is in flight.
      const authorizationAllowed = (): boolean => {
        const current = loadLinkConfig();
        return sameLinkTarget(current, config) && current.authorizeKeys !== false;
      };

      if (mode !== 'off' && config.authorizeKeys !== false && initial.pending.length > 0 && authorizationAllowed()) {
        const now = Date.now();
        due = mode === 'auto'
          ? initial.pending.filter(item => !failures[item.serverId] || now - failures[item.serverId]!.at >= AUTHORIZE_BACKOFF_MS)
          : initial.pending;
        if (due.length > 0) {
          try {
            deviceKey = deviceKey ?? ensureDeviceKey();
          } catch (err) {
            // A local problem (ssh-keygen, permissions) is not the server's
            // fault: warn and retry next time instead of a 24 h backoff.
            localAuthorizeError = err instanceof Error ? err : new Error(String(err));
          }
          if (localAuthorizeError) {
            for (const item of due) {
              skippedIds.add(item.serverId);
            }
          } else {
            try {
              const outcome = await authorizeServers(config, due, deviceKey!, {
                budgetMs: mode === 'auto' ? options.authorizeBudgetMs ?? AUTO_AUTHORIZE_BUDGET_MS : undefined,
                fetchImpl: options.fetchImpl,
                isCurrent: authorizationAllowed,
              });
              for (const id of outcome.ok) {
                authorizedIds.add(id);
              }
              for (const [id, error] of outcome.failed) {
                authorizeErrors.set(id, error);
              }
              for (const id of outcome.skipped) {
                skippedIds.add(id);
              }
            } catch (err) {
              // An unexpected engine failure is local too: never back servers
              // off for it.
              localAuthorizeError = err instanceof Error ? err : new Error(String(err));
              for (const item of due) {
                skippedIds.add(item.serverId);
              }
            }
          }
        }
      }

      return withStoreLock(() => {
        // The store state computed above is stale by now; the link config may
        // be too. Never resurrect a link that was unset while we were online.
        const current = loadLinkConfig();
        if (!sameLinkTarget(current, config)) {
          throw new LinkFetchError(
            'The lazybackup link changed or was removed while syncing; local connections were left untouched.',
            'link_unreachable',
            'Run `sshya sync` again if the link is still configured.',
          );
        }

        const local = readConnectionsUncached();
        // Stale authorization results must not be recorded after `link revoke`
        // (or an out-of-band `authorizeKeys: false`): keep the store's existing
        // device-key state untouched and do not mark anyone authorized.
        const authorizationStillAllowed = current.authorizeKeys !== false;
        const writtenAuthorizedIds = authorizationStillAllowed ? authorizedIds : new Set<string>();
        const { next, report } = planSync(local, snapshot, {
          ...planOptions,
          deviceKey,
          authorizedIds: writtenAuthorizedIds.size > 0 ? writtenAuthorizedIds : undefined,
        });
        const aliasByServer = new Map(
          next.filter(connection => connection.link).map(connection => [connection.link!.id, connection.alias]),
        );

        // Fold the authorization outcome into the fresh plan's report.
        for (const item of due) {
          if (!authorizationStillAllowed) {
            break;
          }
          const alias = aliasByServer.get(item.serverId) ?? item.alias;
          const error = authorizeErrors.get(item.serverId);
          const putWarning = (warning: SyncWarning): void => {
            const index = report.warnings.findIndex(entry => entry.alias === alias);
            if (index >= 0) {
              report.warnings[index] = warning;
            } else {
              report.warnings.push(warning);
            }
          };
          if (writtenAuthorizedIds.has(item.serverId)) {
            report.authorized.push(alias);
            delete failures[item.serverId];
          } else if (skippedIds.has(item.serverId)) {
            // Budget/local error: drop any stale failure (retry next time) and
            // surface a local key-generation problem as a warning.
            delete failures[item.serverId];
            if (localAuthorizeError) {
              putWarning(localAuthorizeWarning(alias, localAuthorizeError));
            }
          } else if (error) {
            failures[item.serverId] = { at: Date.now(), error: error.message };
            putWarning(authorizeWarning(alias, error));
          }
        }

        const changed = report.added.length + report.updated.length + report.removed.length + report.adopted.length > 0;
        if (changed) {
          replaceConnections(next);
        }
        report.authorizationFailed = report.warnings.some(warning => warning.kind === 'authorize_failed');
        if (options.aliasMiss) {
          // An alias-miss refresh intentionally does not satisfy the TTL: the
          // next auto-sync must still run (and authorize the keys it skipped).
          // Drop the failure/attempt markers (the fetch just succeeded, and a
          // "spawn pending" marker would otherwise delay that auto-sync) but
          // keep the old lastSyncAt so the CLI still knows the store has
          // synced before.
          const {
            lastError: _lastError,
            lastAttemptAt: _lastAttemptAt,
            ...previous
          } = readLinkState();
          writeLinkState({
            ...previous,
            lastAliasMissAt: Date.now(),
            ...(Object.keys(failures).length > 0 ? { authorizeFailures: failures } : {}),
          });
        } else {
          writeLinkState({
            lastSyncAt: Date.now(),
            lastAttemptAt: attemptAt,
            ...(Object.keys(failures).length > 0 ? { authorizeFailures: failures } : {}),
          });
        }
        return report;
      });
    } catch (err) {
      // Keep `link-state.json` attached to the link it belongs to: a run that
      // lost a race with `link unset` must not recreate the file.
      const current = loadLinkConfig();
      if (sameLinkTarget(current, config)) {
        const previous = readLinkState();
        writeLinkState({
          ...previous,
          lastAttemptAt: attemptAt,
          ...(options.aliasMiss ? { lastAliasMissAt: attemptAt } : {}),
          lastError: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    }
  } finally {
    if (lock) {
      releaseSyncLock({ pid: lock.pid, nonce: lock.nonce });
    }
  }
};

/**
 * Automatic refresh budget for the HTTP fetch, global for the whole sync. The
 * authorization phase that follows has its own budget (`AUTO_AUTHORIZE_BUDGET_MS`),
 * so a first foreground refresh can take up to ~3 s + 10 s plus key generation.
 */
const AUTO_SYNC_TIMEOUT_MS = 3_000;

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
    /** The caller already holds `link-sync.lock` (the background child). */
    locked?: boolean;
    lockTimeoutMs?: number;
  } = {},
): Promise<SyncReport | undefined> => {
  const gate = autoSyncDue({ ignoreRecentAttempt: options.ignoreRecentAttempt });
  if (!gate.due || !gate.config) {
    return undefined;
  }
  try {
    return await syncLink({
      config: gate.config,
      timeoutMs: AUTO_SYNC_TIMEOUT_MS,
      fetchImpl: options.fetchImpl,
      authorize: 'auto',
      lock: options.locked !== true,
      lockTimeoutMs: options.lockTimeoutMs ?? AUTO_SYNC_LOCK_WAIT_MS,
    });
  } catch (err) {
    options.onError?.(err);
    return undefined;
  }
};
