import chalk from '../lib/color';
import { getConnections, readConnectionsUncached, replaceConnections, withStoreLock } from '../database';
import { jsonEnabled, printJson } from '../output';
import {
  DEFAULT_TTL_SECONDS,
  clearLinkState,
  deleteLinkConfig,
  getLinkConfigPath,
  loadLinkConfig,
  maskSecret,
  readLinkState,
  readStoredLinkConfig,
  saveLinkConfig,
  type LinkConfig,
} from './config';
import fs from 'fs';
import { expandHomePath } from '../dbPath';
import { isStoreError } from '../storeError';
import { acquireSyncLockWait, releaseSyncLock } from './background';
import { getDeviceKeyPath, readDeviceKey } from './deviceKey';
import { fetchLazybackupSnapshot, LinkFetchError, updateAuthorizedKey, type LazybackupSshKey } from './lazybackup';
import { syncLink, type SyncReport } from './sync';

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
};

const failLink = (json: boolean, err: unknown): void => {
  const message = err instanceof Error ? err.message : String(err);
  const errorKind = err instanceof LinkFetchError
    ? err.errorKind
    : isStoreError(err)
      ? err.errorKind
      : err && typeof err === 'object' && typeof (err as { errorKind?: unknown }).errorKind === 'string'
        ? (err as { errorKind: string }).errorKind
        : 'link_error';
  const hint = err instanceof LinkFetchError
    ? err.hint
    : isStoreError(err)
      ? err.hint
      : err && typeof err === 'object' && typeof (err as { hint?: unknown }).hint === 'string'
        ? (err as { hint: string }).hint
        : undefined;
  if (json) {
    printJson({ ok: false, errorKind, error: message, ...(hint ? { hint } : {}) });
  } else {
    console.error(chalk.red(message));
    if (hint) {
      console.error(chalk.grey(`Hint: ${hint}`));
    }
  }
  process.exitCode = 1;
};

const linkInputError = (message: string, hint?: string): Error => {
  const err = new Error(message) as Error & { errorKind: string; hint?: string };
  err.errorKind = 'invalid_input';
  if (hint) {
    err.hint = hint;
  }
  return err;
};

const LINK_LOCK_WAIT_MS = 15_000;

/** Same target and credential: a config changed while fetching must win. */
const sameLinkTarget = (current: LinkConfig | undefined, expected: LinkConfig): boolean =>
  Boolean(
    current
    && current.url === expected.url
    && (current.token ?? '') === (expected.token ?? ''),
  );

/**
 * Run a link command under `link-sync.lock`. A detached `__sync` child that
 * started earlier finishes first; only then may the command change the config
 * or call lazybackup, so `link revoke` cannot race an in-flight authorization.
 */
const withLinkLock = async <T>(json: boolean, fn: () => Promise<T> | T): Promise<T | undefined> => {
  const lock = await acquireSyncLockWait({ timeoutMs: LINK_LOCK_WAIT_MS });
  if (!lock) {
    failLink(json, new Error('Another lazybackup sync is still running; try again in a moment.'));
    return undefined;
  }
  try {
    return await fn();
  } catch (err) {
    failLink(json, err);
    return undefined;
  } finally {
    releaseSyncLock({ pid: lock.pid, nonce: lock.nonce });
  }
};

const printReport = (report: SyncReport): void => {
  const changes = [
    report.added.length ? chalk.green(`+${report.added.length} added`) : '',
    report.updated.length ? chalk.cyan(`~${report.updated.length} updated`) : '',
    report.adopted.length ? chalk.cyan(`${report.adopted.length} adopted`) : '',
    report.removed.length ? chalk.red(`-${report.removed.length} removed`) : '',
    report.authorized.length ? chalk.green(`${report.authorized.length} key(s) authorized`) : '',
  ].filter(Boolean);
  console.log(
    `Synced ${report.total} server(s) from ${report.url}: ${changes.length ? changes.join(', ') : 'no changes'}`,
  );
  for (const alias of report.added) console.log(chalk.green(`  + ${alias}`));
  for (const alias of report.updated) console.log(chalk.cyan(`  ~ ${alias}`));
  for (const alias of report.adopted) console.log(chalk.cyan(`  = ${alias} (existing local connection now linked)`));
  for (const alias of report.removed) console.log(chalk.red(`  - ${alias}`));
  for (const alias of report.authorized) {
    console.log(chalk.green(`  🔑 ${alias} (lazybackup installed ${getDeviceKeyPath()}.pub)`));
  }
  for (const conflict of report.conflicts) {
    console.log(chalk.yellow(`  ! ${conflict.alias} (${conflict.name}): ${conflict.reason}`));
  }
  for (const warning of report.warnings) {
    console.log(chalk.grey(`  · ${warning.alias}: ${warning.message}`));
  }
};

export interface LinkSetOptions {
  token?: string;
  tokenStdin?: boolean;
  cfClientId?: string;
  cfClientSecret?: string;
  ttl?: string;
  /** undefined keeps the stored choice (default on). */
  authorize?: boolean;
  sync?: boolean;
  json?: boolean;
}

export async function linkSetCommand(url: string | undefined, options: LinkSetOptions = {}): Promise<void> {
  const json = jsonEnabled(options.json);
  const previous = readStoredLinkConfig();
  const targetUrl = (url ?? previous?.url)?.trim().replace(/\/+$/, '');
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
    failLink(json, linkInputError(
      'A lazybackup URL starting with http:// or https:// is required.',
      'Pass it as `sshya link set <url>` or set SSHYA_LINK_URL.',
    ));
    return;
  }

  let token = options.token;
  if (options.tokenStdin) {
    const stdinToken = await readStdin();
    // An empty pipe (typo, `pass` cancelled) must never erase the stored token.
    if (!stdinToken) {
      failLink(json, linkInputError(
        '--token-stdin received no token on stdin; the stored token was left unchanged.',
        'Check that the command piping the token writes it to stdout.',
      ));
      return;
    }
    token = stdinToken;
  }

  let ttlSeconds = previous?.ttlSeconds;
  if (options.ttl !== undefined) {
    const ttl = Number(options.ttl);
    if (!Number.isFinite(ttl) || ttl < 0) {
      failLink(json, linkInputError(
        '--ttl expects a non-negative number of seconds (0 disables auto-sync).',
        'Pass 0 to disable auto-sync, or a positive number of seconds.',
      ));
      return;
    }
    ttlSeconds = ttl;
  }

  // Same URL: keep secrets that were not passed again.
  const keep = previous && previous.url.replace(/\/+$/, '') === targetUrl ? previous : undefined;
  const config: LinkConfig = {
    url: targetUrl,
    ...(token ?? keep?.token ? { token: token ?? keep?.token } : {}),
    ...(options.cfClientId ?? keep?.cfAccessClientId ? { cfAccessClientId: options.cfClientId ?? keep?.cfAccessClientId } : {}),
    ...(options.cfClientSecret ?? keep?.cfAccessClientSecret
      ? { cfAccessClientSecret: options.cfClientSecret ?? keep?.cfAccessClientSecret }
      : {}),
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    ...(keep?.keyMap ? { keyMap: keep.keyMap } : {}),
    ...(keep?.vaultKeys ? { vaultKeys: keep.vaultKeys } : {}),
    ...((options.authorize ?? previous?.authorizeKeys) === false ? { authorizeKeys: false } : {}),
  };
  if (Boolean(config.cfAccessClientId) !== Boolean(config.cfAccessClientSecret)) {
    failLink(json, linkInputError(
      '--cf-client-id and --cf-client-secret must be set together.',
      'Pass both flags for the Cloudflare Access service token.',
    ));
    return;
  }
  await withLinkLock(json, async () => {
    // Save inside the lock: a background child that started earlier has
    // finished, so it cannot write a plan computed against the old config.
    saveLinkConfig(config);
    // A different lazybackup instance has its own server ids; keeping the old
    // state (including authorizeFailures) would be misleading. This also covers
    // `--no-sync`, which would otherwise leave a stale state file behind.
    const sameUrl = Boolean(previous) && previous!.url.replace(/\/+$/, '') === targetUrl;
    if (!sameUrl) {
      clearLinkState();
    }

    if (options.sync === false) {
      if (json) {
        printJson({ ok: true, url: config.url, configPath: getLinkConfigPath() });
      } else {
        console.log(chalk.green(`Linked to ${config.url}`) + chalk.grey(` (${getLinkConfigPath()})`));
      }
      return;
    }

    const report = await syncLink({ lock: false });
    if (json) {
      printJson({ ...report, configPath: getLinkConfigPath() });
    } else {
      console.log(chalk.green(`Linked to ${config.url}`) + chalk.grey(` (${getLinkConfigPath()})`));
      printReport(report);
    }
  });
}

export async function syncCommand(options: { json?: boolean } = {}): Promise<void> {
  const json = jsonEnabled(options.json);
  await withLinkLock(json, async () => {
    const report = await syncLink({ lock: false });
    if (json) {
      printJson(report);
    } else {
      printReport(report);
    }
  });
}

export async function linkShowCommand(options: { json?: boolean } = {}): Promise<void> {
  const json = jsonEnabled(options.json);
  const config = loadLinkConfig();
  const state = readLinkState();
  const linkedConnections = getConnections().filter(connection => connection.link);
  const linked = linkedConnections.length;
  const deviceKey = readDeviceKey();
  if (!config) {
    if (json) {
      printJson({ ok: true, linked: false });
    } else {
      console.log('Not linked. Run `sshya link set <url> --token <token>`.');
    }
    return;
  }
  const payload = {
    ok: true,
    linked: true,
    url: config.url,
    configPath: getLinkConfigPath(),
    token: maskSecret(config.token),
    cfAccess: config.cfAccessClientId ? { clientId: config.cfAccessClientId, clientSecret: maskSecret(config.cfAccessClientSecret) } : undefined,
    ttlSeconds: config.ttlSeconds ?? DEFAULT_TTL_SECONDS,
    keyMap: config.keyMap,
    vaultKeys: config.vaultKeys,
    authorizeKeys: config.authorizeKeys !== false,
    deviceKey: deviceKey
      ? {
          path: deviceKey.path,
          fingerprint: deviceKey.fingerprint,
          servers: linkedConnections.filter(c => c.link?.deviceKey === deviceKey.fingerprint).map(c => c.alias),
        }
      : undefined,
    connections: linked,
    lastSyncAt: state.lastSyncAt ? new Date(state.lastSyncAt).toISOString() : undefined,
    lastError: state.lastError,
  };
  if (json) {
    printJson(payload);
    return;
  }
  console.log(`${chalk.bold('lazybackup')} ${config.url}`);
  console.log(chalk.grey(`  config:      ${payload.configPath}`));
  console.log(chalk.grey(`  token:       ${payload.token ?? '(none)'}`));
  if (payload.cfAccess) {
    console.log(chalk.grey(`  CF Access:   ${payload.cfAccess.clientId}`));
  }
  console.log(chalk.grey(`  auto-sync:   ${payload.ttlSeconds ? `every ${payload.ttlSeconds}s` : 'off'}`));
  console.log(chalk.grey(`  key map:     ${(config.keyMap ?? []).map(entry => `${entry.from} → ${entry.to}`).join(', ')}`));
  const vaultCount = Object.keys(config.vaultKeys ?? {}).length;
  if (vaultCount > 0) {
    console.log(chalk.grey(`  vault keys:  ${vaultCount} mapped (sshya link key)`));
  }
  if (payload.deviceKey) {
    console.log(chalk.grey(`  sshya key:   ${payload.deviceKey.path} (${payload.deviceKey.fingerprint})`));
    console.log(chalk.grey(`               installed on ${payload.deviceKey.servers.length} server(s)${payload.authorizeKeys ? '' : '; authorizing is off'}`));
  } else {
    console.log(chalk.grey(`  sshya key:   ${payload.authorizeKeys ? 'created on the first server that needs it' : 'off'}`));
  }
  console.log(chalk.grey(`  connections: ${linked} linked`));
  console.log(chalk.grey(`  last sync:   ${payload.lastSyncAt ?? 'never'}`));
  if (payload.lastError) {
    console.log(chalk.yellow(`  last error:  ${payload.lastError}`));
  }
}

const REVOKE_CONCURRENCY = 4;
const REVOKE_BUDGET_MS = 30_000;
const REVOKE_REQUEST_TIMEOUT_MS = 10_000;

export interface LinkRevokeOptions {
  json?: boolean;
  /** Test/advanced hooks: cap the whole network phase. */
  budgetMs?: number;
  requestTimeoutMs?: number;
  concurrency?: number;
}

/**
 * Remove this machine's key from every linked server lazybackup installed it
 * on, and turn authorizing off so the next sync does not put it back.
 *
 * Revocations run four at a time under one global deadline: a long list must
 * not hold `link-sync.lock` for minutes (45 s per server, sequentially). Hosts
 * the budget never reached are reported as `skipped`, not failed, and a retry
 * picks them up.
 *
 * Servers that recorded a *different* fingerprint (a rotated key, or a key
 * whose private half is gone) cannot be revoked from here: the old public key
 * is not derivable. They are reported as `unrevoked` with `ok: false` instead
 * of a false success.
 */
export async function linkRevokeCommand(options: LinkRevokeOptions = {}): Promise<void> {
  const json = jsonEnabled(options.json);
  // Fast precheck; the authoritative read happens under the link lock. Reading
  // the stored config only after taking the lock means a concurrent
  // `link set B` can never be reverted by a stale snapshot from `link set A`.
  if (!loadLinkConfig()) {
    failLink(json, new Error('No lazybackup link configured. Run `sshya link set <url> --token <token>` first.'));
    return;
  }
  await withLinkLock(json, async () => {
    const config = loadLinkConfig();
    if (!config) {
      throw new Error('The lazybackup link was removed before revoking; nothing was changed.');
    }
    // Env-only links have no file yet; persist the opt-out (and the URL) so the
    // next sync does not authorize the key again.
    const stored = readStoredLinkConfig() ?? { url: config.url };

    const deviceKey = readDeviceKey();
    // Re-read after taking the link lock: the background child may have just
    // finished and recorded a deviceKey on connections we must now revoke.
    const connections = readConnectionsUncached();
    const targets = deviceKey ? connections.filter(connection => connection.link?.deviceKey === deviceKey.fingerprint) : [];
    const unrevoked = connections
      .filter(connection => connection.link?.deviceKey && connection.link.deviceKey !== deviceKey?.fingerprint)
      .map(connection => ({ alias: connection.alias, deviceKey: connection.link!.deviceKey! }));
    const revoked: string[] = [];
    const revokedIds = new Set<string>();
    const failed: Array<{ alias: string; error: string; errorKind?: string }> = [];
    const skipped: string[] = [];

    const budgetMs = Math.max(0, options.budgetMs ?? REVOKE_BUDGET_MS);
    const requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? REVOKE_REQUEST_TIMEOUT_MS);
    const concurrency = Math.max(1, Math.min(REVOKE_CONCURRENCY, options.concurrency ?? REVOKE_CONCURRENCY));
    const deadline = Date.now() + budgetMs;
    const queue = [...targets];
    const worker = async () => {
      for (let connection = queue.shift(); connection; connection = queue.shift()) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          skipped.push(connection.alias);
          continue;
        }
        try {
          await updateAuthorizedKey(config, connection.link!.id, deviceKey!.publicKey, 'revoke', {
            // Bound one request by what is left of the global budget.
            timeoutMs: Math.min(remaining, requestTimeoutMs),
          });
          revoked.push(connection.alias);
          revokedIds.add(connection.link!.id);
        } catch (err) {
          failed.push({
            alias: connection.alias,
            error: err instanceof Error ? err.message : String(err),
            ...(err instanceof LinkFetchError ? { errorKind: err.errorKind } : {}),
          });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));

    // Apply only successful revocations to a fresh store (another local process
    // may have added connections while the network calls were running).
    if (deviceKey && revokedIds.size > 0) {
      withStoreLock(() => {
        let changed = false;
        const next = readConnectionsUncached().map(connection => {
          if (!connection.link || connection.link.deviceKey !== deviceKey.fingerprint || !revokedIds.has(connection.link.id)) {
            return connection;
          }
          const { deviceKey: _fingerprint, ...rest } = connection.link;
          const updated = { ...connection, link: rest };
          if (!rest.localKey && connection.key_path === deviceKey.path) {
            updated.key_path = undefined;
          }
          changed = true;
          return updated;
        });
        if (changed) {
          replaceConnections(next);
        }
      });
    }

    // Persist the opt-out only after the store write succeeded: if that write
    // throws, `link.json` still says authorizing is on and a retry is clean.
    const currentStored = readStoredLinkConfig() ?? stored;
    saveLinkConfig({ ...currentStored, authorizeKeys: false });
    // The env override wins over the file, so report the effective value.
    const authorizeKeysEffective = loadLinkConfig()?.authorizeKeys !== false;

    const ok = failed.length === 0 && unrevoked.length === 0 && skipped.length === 0;
    const hints: string[] = [];
    if (unrevoked.length > 0) {
      hints.push('Some servers still have an older sshya key that this machine no longer holds; remove it by hand in lazybackup (server → authorized_keys).');
    }
    if (skipped.length > 0) {
      hints.push('Some servers were not reached before the revoke deadline; run `sshya link revoke` again to retry them.');
    }
    const hint = hints.length > 0 ? hints.join(' ') : undefined;
    if (!ok) {
      process.exitCode = 1;
    }
    if (json) {
      printJson({
        ok,
        ...(!ok
          ? {
              error: failed[0]?.error
                ?? (unrevoked.length > 0
                  ? `Key could not be revoked from ${unrevoked.length} server(s).`
                  : `Key revocation did not reach ${skipped.length} server(s).`),
              errorKind: failed[0]?.errorKind ?? 'link_error',
            }
          : {}),
        authorizeKeys: false,
        authorizeKeysEffective,
        revoked,
        skipped,
        failed,
        unrevoked,
        ...(hint ? { hint } : {}),
      });
      return;
    }
    if (targets.length === 0 && unrevoked.length === 0) {
      console.log('No linked server has this machine\'s sshya key.');
    }
    for (const alias of revoked) console.log(chalk.green(`  - ${alias}: key removed`));
    for (const alias of skipped) console.log(chalk.yellow(`  · ${alias}: not reached before the deadline`));
    for (const item of failed) console.log(chalk.red(`  ! ${item.alias}: ${item.error}`));
    for (const item of unrevoked) {
      console.log(chalk.yellow(`  ! ${item.alias}: recorded key ${item.deviceKey} is not this machine's current key`));
    }
    if (hint) {
      console.log(chalk.grey(hint));
    }
    if (authorizeKeysEffective) {
      console.log(chalk.yellow('Authorizing is off in link.json, but SSHYA_LINK_AUTHORIZE re-enables it for this environment.'));
    } else {
      console.log(chalk.grey('Authorizing is now off; turn it back on with `sshya link set --authorize`.'));
    }
  });
}

export async function linkUnsetCommand(options: { purge?: boolean; json?: boolean } = {}): Promise<void> {
  const json = jsonEnabled(options.json);
  // Only the URL is required for a link; the token can stay in the environment
  // (or be unnecessary for an open instance).
  const envConfigured = Boolean(process.env.SSHYA_LINK_URL?.trim());
  await withLinkLock(json, () => {
    // Remove the config only after the store write succeeds: if the store is
    // locked or corrupt, `link.json` must still be there so a retry can detach
    // the linked entries instead of leaving them orphaned (and unmanageable).
    let linked: string[] = [];
    withStoreLock(() => {
      const connections = readConnectionsUncached();
      linked = connections.filter(connection => connection.link).map(connection => connection.alias);
      const next = options.purge
        ? connections.filter(connection => !connection.link)
        : connections.map(connection => {
            const { link: _link, ...rest } = connection;
            return rest;
          });
      if (linked.length > 0) {
        replaceConnections(next);
      }
    });
    const removedConfig = deleteLinkConfig();
    // An env-only link has no file to remove; even with a stored link deleted,
    // the server list comes back on the next sync unless the environment is
    // cleared too.
    const envRemains = envConfigured;
    if (json) {
      printJson({
        ok: true,
        unlinked: removedConfig,
        ...(envRemains ? { linkedFromEnv: true, hint: 'SSHYA_LINK_URL/SSHYA_LINK_TOKEN still configure a link.' } : {}),
        [options.purge ? 'removed' : 'detached']: linked,
      });
      return;
    }
    if (envRemains) {
      console.log(chalk.yellow('SSHYA_LINK_URL is still set, so the link stays active from the environment.'));
    } else {
      console.log(chalk.green(removedConfig ? 'Link removed.' : 'No link was configured.'));
    }
    if (linked.length > 0) {
      console.log(
        options.purge
          ? chalk.grey(`Removed ${linked.length} linked connection(s).`)
          : chalk.grey(`Kept ${linked.length} connection(s) as local, unmanaged entries.`),
      );
    }
  });
}

/** Match a stored key by id, exact name, or unique id/name prefix (case-insensitive). */
const findKey = (keys: LazybackupSshKey[], query: string): LazybackupSshKey | LazybackupSshKey[] | undefined => {
  const q = query.trim().toLowerCase();
  const exact = keys.find(key => key.id.toLowerCase() === q || (key.name ?? '').toLowerCase() === q);
  if (exact) {
    return exact;
  }
  const partial = keys.filter(key => key.id.toLowerCase().startsWith(q) || (key.name ?? '').toLowerCase().includes(q));
  return partial.length === 1 ? partial[0] : partial.length > 1 ? partial : undefined;
};

export interface LinkKeyOptions {
  unset?: boolean;
  json?: boolean;
}

/**
 * `sshya link key` lists lazybackup's stored keys with their local mapping;
 * `sshya link key <key> <path>` maps one (then syncs); `--unset` removes it.
 */
export async function linkKeyCommand(query: string | undefined, keyPath: string | undefined, options: LinkKeyOptions = {}): Promise<void> {
  const json = jsonEnabled(options.json);
  const config = loadLinkConfig();
  if (!config) {
    failLink(json, new Error('No lazybackup link configured. Run `sshya link set <url> --token <token>` first.'));
    return;
  }
  // Env-only links have no file yet; mappings still need somewhere to live.
  const stored = readStoredLinkConfig() ?? { url: config.url };

  let snapshot;
  try {
    snapshot = await fetchLazybackupSnapshot(config, { includeKeys: true });
  } catch (err) {
    failLink(json, err);
    return;
  }
  const mappings = { ...(stored.vaultKeys ?? {}) };
  const usage = (id: string) => snapshot.servers.filter(server => server.sshKeyId === id).map(server => server.name);

  if (!query) {
    const rows = snapshot.keys.map(key => ({
      id: key.id,
      name: key.name,
      servers: usage(key.id),
      ...(mappings[key.id] ? { localPath: mappings[key.id], exists: fs.existsSync(expandHomePath(mappings[key.id]) ?? '') } : {}),
    }));
    if (json) {
      printJson({ ok: true, keys: rows });
      return;
    }
    if (rows.length === 0) {
      console.log('lazybackup has no stored keys.');
      return;
    }
    for (const row of rows) {
      const mapped = row.localPath
        ? (row.exists ? chalk.green(`→ ${row.localPath}`) : chalk.yellow(`→ ${row.localPath} (missing)`))
        : chalk.grey('(not mapped)');
      console.log(`${chalk.bold(row.name ?? row.id)} ${chalk.grey(row.id)} ${mapped}`);
      if (row.servers.length > 0) {
        console.log(chalk.grey(`    used by: ${row.servers.join(', ')}`));
      }
    }
    console.log(chalk.grey('\nMap one with: sshya link key <id|name> <path>'));
    return;
  }

  const match = findKey(snapshot.keys, query);
  if (!match || Array.isArray(match)) {
    const message = !match
      ? `No lazybackup key matches "${query}".`
      : `"${query}" matches several keys: ${match.map(key => `${key.name ?? ''} (${key.id})`).join(', ')}. Use the id.`;
    failLink(json, new Error(message));
    return;
  }

  let mappedPath: string | undefined;
  if (!options.unset) {
    if (!keyPath) {
      failLink(json, linkInputError('A local key path is required (or pass --unset).', 'Pass the path to the private key file.'));
      return;
    }
    const resolved = expandHomePath(keyPath.trim()) ?? keyPath;
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      failLink(json, Object.assign(new Error(`Key file not found: ${resolved}`), {
        errorKind: 'io_error',
        hint: 'Check the key path and permissions.',
      }));
      return;
    }
    mappedPath = resolved;
  }
  await withLinkLock(json, async () => {
    // The fetch ran before taking the lock (it can be slow). Re-read the
    // effective and stored config now: if `link set` pointed at another
    // instance while we were online, saving the snapshot we started from would
    // revert the new URL/token. Merge into the *fresh* stored config instead,
    // preserving mappings another `link key` added meanwhile.
    const currentConfig = loadLinkConfig();
    if (!sameLinkTarget(currentConfig, config)) {
      throw new Error(
        'The lazybackup link changed while keys were being fetched; nothing was saved. Run `sshya link key` again.',
      );
    }
    const currentStored = readStoredLinkConfig() ?? { url: currentConfig!.url };
    const vaultKeys = { ...(currentStored.vaultKeys ?? {}) };
    if (mappedPath === undefined) {
      delete vaultKeys[match.id];
    } else {
      vaultKeys[match.id] = mappedPath;
    }
    saveLinkConfig({
      ...currentStored,
      vaultKeys: Object.keys(vaultKeys).length > 0 ? vaultKeys : undefined,
    });
    const report = await syncLink({ lock: false });
    if (json) {
      printJson({ ...report, key: { id: match.id, name: match.name, localPath: mappedPath ?? null, servers: usage(match.id) } });
    } else {
      console.log(chalk.green(
        options.unset
          ? `Unmapped "${match.name ?? match.id}".`
          : `Mapped "${match.name ?? match.id}" → ${mappedPath} (${usage(match.id).length} server(s)).`,
      ));
      printReport(report);
    }
  });
}
