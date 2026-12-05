import {
  readConnectionsUncached,
  replaceConnections,
  withStoreLock,
  withStoreLockAsync,
  type Connection,
} from '../database';
import type { ConnectionInput } from '../schema';

/**
 * Store-level import logic, shared by the CLI (`sshya import`) and the MCP
 * `import_connections` tool.
 *
 * Everything is validated and merged in memory first, then written once under
 * the store lock. `error` never writes a partial result, and a duplicate alias
 * inside the file is reported instead of being imported twice.
 */

export type ImportStrategy = 'ask' | 'skip' | 'overwrite' | 'error';

export interface ImportIssue {
  alias: string;
  message: string;
  errorKind: 'duplicate' | 'alias_exists' | 'linked_connection';
}

export interface ImportOutcome {
  ok: boolean;
  imported: string[];
  updated: string[];
  skipped: string[];
  errors: string[];
  issues: ImportIssue[];
}

const normalizeOptional = (value?: string | number | null): string | undefined => {
  if (value === undefined || value === null) {
    return undefined;
  }
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/** Overwrite merges: optional fields the file omits keep their stored value. */
const mergeInto = (existing: Connection, incoming: ConnectionInput): Connection => {
  const merged: Connection = {
    ...existing,
    alias: incoming.alias.trim(),
    user: incoming.user.trim(),
    host: incoming.host.trim(),
  };
  if (incoming.key_path !== undefined) {
    merged.key_path = normalizeOptional(incoming.key_path);
  }
  if (incoming.port !== undefined) {
    merged.port = normalizeOptional(incoming.port);
  }
  if (incoming.remote_path !== undefined) {
    merged.remote_path = normalizeOptional(incoming.remote_path);
  }
  if (incoming.readonly !== undefined) {
    merged.readonly = incoming.readonly === true ? true : undefined;
  }
  return merged;
};

export const applyImport = async (
  entries: ConnectionInput[],
  strategy: ImportStrategy,
  options: {
    ask?: (alias: string) => Promise<'Skip' | 'Overwrite'>;
    /** MCP: wait for the store lock without blocking the server event loop. */
    asyncLock?: boolean;
  } = {},
): Promise<ImportOutcome> => {
  const outcome: ImportOutcome = { ok: true, imported: [], updated: [], skipped: [], errors: [], issues: [] };

  const unique: ConnectionInput[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const alias = entry.alias.trim();
    if (seen.has(alias)) {
      const message = `Duplicate alias "${alias}" in the import file; only the first occurrence is used.`;
      outcome.ok = false;
      outcome.skipped.push(alias);
      outcome.errors.push(message);
      outcome.issues.push({ alias, message, errorKind: 'duplicate' });
      continue;
    }
    seen.add(alias);
    unique.push({ ...entry, alias });
  }
  if (strategy === 'error' && !outcome.ok) {
    return outcome;
  }

  // Interactive decisions are made before taking the lock (the lock is a
  // synchronous critical section; prompts are not).
  const decisions = new Map<string, 'Skip' | 'Overwrite'>();
  if (strategy === 'ask' && options.ask) {
    const existingAliases = new Set(readConnectionsUncached().map(connection => connection.alias));
    for (const entry of unique) {
      if (existingAliases.has(entry.alias)) {
        decisions.set(entry.alias, await options.ask(entry.alias));
      }
    }
  }

  const apply = (): ImportOutcome => {
    const current = readConnectionsUncached();
    const next = current.slice();
    const indexByAlias = new Map(current.map((connection, index) => [connection.alias, index]));
    let nextId = current.reduce((max, connection) => Math.max(max, connection.id), 0) + 1;
    let changed = false;

    for (const entry of unique) {
      const index = indexByAlias.get(entry.alias);
      const existing = index === undefined ? undefined : next[index]!;

      if (existing?.link) {
        const message = `Skipped "${entry.alias}": it is managed by lazybackup.`;
        outcome.skipped.push(entry.alias);
        outcome.errors.push(message);
        outcome.issues.push({ alias: entry.alias, message, errorKind: 'linked_connection' });
        continue;
      }

      if (existing) {
        if (strategy === 'error') {
          const message = `Connection with alias "${entry.alias}" already exists.`;
          outcome.ok = false;
          outcome.errors.push(message);
          outcome.issues.push({ alias: entry.alias, message, errorKind: 'alias_exists' });
          continue;
        }
        const action = strategy === 'overwrite'
          ? 'Overwrite'
          : strategy === 'ask'
            ? decisions.get(entry.alias) ?? 'Skip'
            : 'Skip';
        if (action === 'Skip') {
          outcome.skipped.push(entry.alias);
          continue;
        }
        next[index!] = mergeInto(existing, entry);
        outcome.updated.push(entry.alias);
        changed = true;
        continue;
      }

      const connection: Connection = {
        id: nextId++,
        alias: entry.alias,
        user: entry.user.trim(),
        host: entry.host.trim(),
        key_path: normalizeOptional(entry.key_path),
        port: normalizeOptional(entry.port),
        remote_path: normalizeOptional(entry.remote_path),
        readonly: entry.readonly === true ? true : undefined,
      };
      next.push(connection);
      indexByAlias.set(entry.alias, next.length - 1);
      outcome.imported.push(entry.alias);
      changed = true;
    }

    // `error` is all-or-nothing: a conflict discovered under the lock aborts
    // before anything reaches disk. Other strategies still import the entries
    // that are unambiguous (duplicates were already reduced to their first one).
    if (strategy === 'error' && !outcome.ok) {
      // Nothing was written: do not report aliases as imported/updated.
      outcome.imported.length = 0;
      outcome.updated.length = 0;
      return outcome;
    }
    if (changed) {
      replaceConnections(next);
    }
    return outcome;
  };

  return options.asyncLock ? withStoreLockAsync(apply) : withStoreLock(apply);
};
