import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShape } from 'zod';
import path from 'path';
import pkg from '../../package.json' with { type: 'json' };
import {
  getConnectionByAlias,
  getConnections,
  initDB,
  LinkedConnectionError,
  ReadonlyConnectionError,
  recordConnectionsUsageAsync,
  removeConnection,
  updateConnection,
  upsertConnection,
  withStoreLockAsync,
  type Connection,
} from '../database';
import {
  buildInteractiveSshArgs,
  buildSshArgs,
  formatShellCommand,
  quoteRemotePath,
  resolveMcpHostKeyChecking,
} from '../helpers/ssh';
import { DEFAULT_COPY_TIMEOUT_MS, executeCopy } from '../connection/copy';
import { applyImport } from '../connection/importStore';
import { executeSshCommand, type RunResult } from '../connection/run';
import { testConnection } from '../connection/test';
import { SecretError, loadSecretFiles, secretTtyError, type SecretValue } from '../helpers/secrets';
import { loadConnectionSchema, type ConnectionInput } from '../schema';
import { readLinkState } from '../link/config';
import { autoSync as runAutoSync } from '../link/sync';
import { isStoreError } from '../storeError';

// One refresh at a time: list_connections and the timer share the in-flight sync.
let autoSyncInFlight: Promise<unknown> | undefined;
const autoSync = (): Promise<unknown> => {
  autoSyncInFlight ??= runAutoSync().finally(() => {
    autoSyncInFlight = undefined;
  });
  return autoSyncInFlight;
};
import { CallLog, FEEDBACK_NOTE, instrumentToolCalls, registerReportTool } from './feedback';
import {
  isNewer,
  isUpdateCheckDisabled,
  readUpdateCheck,
  refreshUpdateCheck,
  updateRefreshDue,
} from '../update/check';
import { detectInstallMethod, resolveRealEntryPath } from '../update/install';
import { instrumentUpdateNotice, type McpUpdateNoticeOptions } from './updateNotice';
import { registerFileTools, buildAtomicWriteCommand, parseAtomicWriteError } from './fileTools';
import { registerOutputTools } from './outputTools';
import { aliasNotFound, aliasSuggestions } from './aliasErrors';
import { resolveMcpPolicy, type McpPolicy, type McpPolicyOptions } from './policy';

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

/**
 * MCP responses are minified: the model pays for whitespace too. Compact
 * payloads are built before they reach this helper.
 */
const ok = (data: unknown, isError = false): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data) ?? 'null' }],
  ...(isError ? { isError: true } : {}),
});

const failResult = (message: string, errorKind: string, hint?: string): ToolResult =>
  ok({ ok: false, errorKind, error: message, ...(hint ? { hint } : {}) }, true);

const storeFailure = (err: unknown): ToolResult =>
  err instanceof LinkedConnectionError
    ? ok({ ok: false, errorKind: err.errorKind, error: err.message, hint: 'Edit it in the lazybackup web UI; only keyPath, remotePath, and readonly are local.' }, true)
    : err instanceof ReadonlyConnectionError
      ? ok({ ok: false, errorKind: err.errorKind, error: err.message, hint: err.hint }, true)
      : isStoreError(err)
        ? ok({ ok: false, errorKind: err.errorKind, error: err.message, ...(err.hint ? { hint: err.hint } : {}) }, true)
        : failResult(err instanceof Error ? err.message : String(err), 'store_error');

/**
 * Turn any store error thrown by a tool handler into a structured failResult.
 * The SDK would otherwise wrap it as a plain text tool error, which agents
 * cannot branch on. Mirrors `instrumentToolCalls()` in feedback.ts.
 */
const guardToolStoreErrors = (server: McpServer): void => {
  const register = server.registerTool.bind(server) as (name: string, config: unknown, handler: (...args: unknown[]) => unknown) => unknown;
  (server as unknown as { registerTool: typeof register }).registerTool = (name, config, handler) =>
    register(name, config, async (...args: unknown[]) => {
      try {
        return await handler(...args);
      } catch (err) {
        return storeFailure(err);
      }
    });
};

const aliasDenial = (policy: McpPolicy, alias: string): ToolResult =>
  failResult(
    `Alias "${alias}" is not allowed by this MCP server. Allowed aliases: ${policy.allowedAliasesLabel()}.`,
    'alias_not_allowed',
  );

const readonlyConnectionDenial = (alias: string, action: string): ToolResult =>
  failResult(
    `Connection "${alias}" is marked readonly; ${action} are refused by this MCP server.`,
    'connection_readonly',
  );

const readOnlySecretFilesDenial = (tool: 'run_command' | 'run_on_many'): ToolResult =>
  failResult(
    `This MCP server is in read-only mode: ${tool} does not allow secretFiles because they send local file contents to the remote host.`,
    'read_only',
  );

const secretTtyDenial = (): ToolResult => {
  const error = secretTtyError();
  return failResult(error.message, error.errorKind, error.hint);
};

const secretFailure = (error: SecretError): ToolResult =>
  failResult(error.message, error.errorKind, error.hint);

const loadOptionalSecretFiles = (
  secretFiles: Record<string, string> | undefined,
): { ok: true; secrets?: SecretValue[] } | { ok: false; result: ToolResult } => {
  if (secretFiles === undefined) {
    return { ok: true };
  }
  try {
    const loaded = loadSecretFiles(secretFiles);
    return { ok: true, ...(loaded.length > 0 ? { secrets: loaded } : {}) };
  } catch (error) {
    if (error instanceof SecretError) {
      return { ok: false, result: secretFailure(error) };
    }
    throw error;
  }
};

const READ_ONLY_NOTE = [
  'Read-only mode removes store-mutating tools, refuses replace_in_remote_file, write_remote_file, and run_command/run_on_many secretFiles, and restricts copy_file to downloads.',
  'run_command and run_on_many remain because they are arbitrary remote execution, and copy_file downloads still write local files at the caller-chosen path.',
  'It therefore guards the sshya store against MCP mutations and the remote host against uploads; it does not sandbox the remote host or the local filesystem.',
].join(' ');

/** Agent defaults: one call must not cost more context than the whole tool list. */
const MCP_DEFAULT_STDOUT_BYTES = 8 * 1024;
const MCP_DEFAULT_STDERR_BYTES = 4 * 1024;
/** A single tool reply must stay well below the SDK stdio frame limit (~10 MiB). */
const MCP_MAX_RUN_OUTPUT_BYTES = 1024 * 1024;
/** run_on_many spreads this aggregate budget across all hosts. */
const MCP_MAX_FLEET_OUTPUT_BYTES = 2 * 1024 * 1024;
const MCP_DEFAULT_CONCURRENCY = 8;

/** Tell clients that cache sshya://connections that the store changed. */
const notifyConnectionsChanged = (server: McpServer): void => {
  try {
    server.sendResourceListChanged();
    void server.server.sendResourceUpdated({ uri: 'sshya://connections' }).catch(() => {});
  } catch {
    // Notifications are best-effort; a disconnected client must not fail the tool.
  }
};

/** Fields accepted by the compact run/test/copy serializer. */
type RunLike = {
  alias?: string;
  ok?: boolean;
  exitCode?: number | null;
  error?: string;
  errorKind?: string;
  hint?: string;
  suggestions?: string[];
  stdout?: string;
  stderr?: string;
  stdoutBytes?: number;
  stderrBytes?: number;
  stdoutLines?: number;
  stderrLines?: number;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  timedOut?: boolean;
  remoteMayStillRun?: boolean;
  backgroundJob?: boolean;
  durationMs?: number;
  timeoutMs?: number | null;
  signal?: NodeJS.Signals | null;
  reused?: boolean;
  truncation?: string;
  secretsRedacted?: boolean;
  matchMayHaveMissed?: boolean;
  outputId?: string;
  spillTruncated?: boolean;
};

/** A timeout only stops waiting locally; the remote command is not aborted. */
const timeoutHint = (hint: string | undefined, remoteMayStillRun = true): string => {
  if (!remoteMayStillRun) {
    return hint ?? '';
  }
  const caveat = 'sshya stopped waiting locally; the remote command may still be running.';
  return hint && /may still be running/i.test(hint) ? hint : (hint ? `${caveat} ${hint}` : caveat);
};

/**
 * Drop echoed input, empty streams, zero counters, and false flags. Failure
 * diagnostics (`errorKind`, `hint`, stderr) are always kept.
 */
export const compactRunResult = (result: RunLike): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  if (result.alias !== undefined) out.alias = result.alias;
  out.ok = result.ok === true;
  if (result.exitCode !== undefined) out.exitCode = result.exitCode;
  if (result.error !== undefined) out.error = result.error;
  if (result.errorKind !== undefined) out.errorKind = result.errorKind;
  if (result.hint !== undefined) {
    out.hint = result.timedOut === true
      ? timeoutHint(result.hint, result.remoteMayStillRun !== false)
      : result.hint;
  }
  if (result.suggestions !== undefined && result.suggestions.length > 0) out.suggestions = result.suggestions;

  if (typeof result.stdout === 'string' && result.stdout.length > 0) out.stdout = result.stdout;
  if (typeof result.stderr === 'string' && result.stderr.length > 0) out.stderr = result.stderr;

  if (result.timedOut === true) {
    out.timedOut = true;
    if (result.remoteMayStillRun !== false) out.remoteMayStillRun = true;
    if (result.timeoutMs !== undefined && result.timeoutMs !== null) out.timeoutMs = result.timeoutMs;
  }
  if (result.backgroundJob === true) out.backgroundJob = true;
  if (result.signal !== undefined && result.signal !== null) out.signal = result.signal;
  if (typeof result.durationMs === 'number' && (result.durationMs > 5000 || result.timedOut === true)) {
    out.durationMs = result.durationMs;
  }

  // Counters are only meaningful when the stream was cut; otherwise they
  // duplicate information the model can get from stdout/stderr itself.
  if (result.stdoutTruncated === true) {
    out.stdoutTruncated = true;
    if (typeof result.stdoutBytes === 'number' && result.stdoutBytes > 0) out.stdoutBytes = result.stdoutBytes;
    if (typeof result.stdoutLines === 'number' && result.stdoutLines > 0) out.stdoutLines = result.stdoutLines;
  }
  if (result.stderrTruncated === true) {
    out.stderrTruncated = true;
    if (typeof result.stderrBytes === 'number' && result.stderrBytes > 0) out.stderrBytes = result.stderrBytes;
    if (typeof result.stderrLines === 'number' && result.stderrLines > 0) out.stderrLines = result.stderrLines;
  }

  if (result.truncation !== undefined) out.truncation = result.truncation;
  if (result.outputId !== undefined) out.outputId = result.outputId;
  if (result.spillTruncated === true) out.spillTruncated = true;
  if (result.reused === true) out.reused = true;
  if (result.secretsRedacted === true) out.secretsRedacted = true;
  if (result.matchMayHaveMissed === true) out.matchMayHaveMissed = true;
  return out;
};

const compactRun = (result: RunResult, verbose: boolean): Record<string, unknown> =>
  verbose
    ? {
      ...result,
      ...(result.timedOut
        ? {
          hint: timeoutHint(result.hint, result.remoteMayStillRun !== false),
          ...(result.remoteMayStillRun !== false ? { remoteMayStillRun: true } : {}),
        }
        : {}),
    }
    : compactRunResult(result);

const sortByLastUsed = (a: Connection, b: Connection): number =>
  (b.lastUsed ?? 0) - (a.lastUsed ?? 0);

/** Above this, names in the instructions would cost more than one list_connections call. */
const MAX_INSTRUCTION_ALIASES = 40;

/** Naming the aliases up front saves the list_connections call most sessions start with. */
const aliasInstruction = (policy: McpPolicy): string => {
  const purpose = "Runs commands and edits files on the user's servers over SSH.";
  let aliases: string[] = [];
  try {
    aliases = [...getConnections()]
      .filter(connection => policy.isAliasAllowed(connection.alias))
      .sort(sortByLastUsed)
      .map(connection => connection.alias);
  } catch {
    // A broken store must not keep the server from starting; the tools report it.
  }
  return aliases.length > 0 && aliases.length <= MAX_INSTRUCTION_ALIASES
    ? `${purpose} Aliases when this session started: ${aliases.join(', ')}. Use them directly with run_command, run_on_many, and the file tools; list_connections has host details and later changes.`
    : `${purpose} Call list_connections for the aliases, then run_command or run_on_many.`;
};

/** List/resource shape: identity plus only the fields an agent acts on. */
const serializeConnectionSummary = (connection: Connection): Record<string, unknown> => ({
  alias: connection.alias,
  target: `${connection.user}@${connection.host}${connection.port ? `:${connection.port}` : ''}`,
  ...(connection.key_path ? { keyPath: connection.key_path } : {}),
  ...(connection.remote_path ? { remotePath: connection.remote_path } : {}),
  ...(connection.readonly === true ? { readonly: true } : {}),
  ...(connection.link ? { linked: true } : {}),
});

const serializeConnection = (connection: Connection) => {
  const sshArgs = buildSshArgs(connection);
  return {
    ...connection,
    sshArgs,
    sshCommand: formatShellCommand('ssh', sshArgs),
    interactiveSshCommand: formatShellCommand('ssh', buildInteractiveSshArgs(connection)),
  };
};

const listAllowedConnections = (policy: McpPolicy): Connection[] =>
  getConnections()
    .filter(connection => policy.isAliasAllowed(connection.alias))
    .sort(sortByLastUsed);

const registerTools = async (server: McpServer, policy: McpPolicy): Promise<void> => {
  // Zod is evaluated only for the MCP server (and lazily on first use here),
  // never for the ordinary CLI commands.
  const { z } = await import('zod');
  // Strict objects reject unknown arguments instead of silently applying the
  // default (a typo in timeoutMs/acceptNewHostKey used to go unnoticed).
  const strict = <T extends ZodRawShape>(shape: T) => z.object(shape).strict();

  server.registerTool(
    'list_connections',
    {
      description: 'List stored connections.',
      inputSchema: strict({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      // The server is long-lived: after the first sync, refresh in-process
      // without making an agent wait on the network. The 60 s timer does the
      // same thing; a never-synced store still waits so the first list is full.
      const lastSyncAt = readLinkState().lastSyncAt;
      if (lastSyncAt) {
        void autoSync().then(() => {
          if (readLinkState().lastSyncAt !== lastSyncAt) {
            notifyConnectionsChanged(server);
          }
        });
      } else {
        await autoSync();
        notifyConnectionsChanged(server);
      }
      return ok(listAllowedConnections(policy).map(serializeConnectionSummary));
    },
  );

  server.registerTool(
    'get_connection',
    {
      description: 'Get one connection.',
      inputSchema: strict({ alias: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ alias }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return await aliasNotFound(policy, alias);
      }
      return ok(serializeConnection(connection));
    },
  );

  if (!policy.readOnly && !policy.lockStore) {
    server.registerTool(
      'add_connection',
      {
        description: 'Add a connection.',
        inputSchema: strict({
          alias: z.string(),
          user: z.string().min(1),
          host: z.string().min(1),
          port: z.union([z.string(), z.number()]).optional(),
          keyPath: z.string().optional(),
          remotePath: z.string().optional(),
          readonly: z.boolean().optional(),
          overwrite: z.boolean().optional(),
        }),
      },
      async ({ alias, user, host, port, keyPath, remotePath, readonly, overwrite }) => {
        if (!policy.isAliasAllowed(alias)) {
          return aliasDenial(policy, alias);
        }

        const existing = getConnectionByAlias(alias);
        if (existing && overwrite !== true) {
          return ok({
            ok: false,
            errorKind: 'already_exists',
            error: `Connection "${alias}" already exists.`,
            hint: 'Pass overwrite: true to replace it, or use update_connection.',
          }, true);
        }
        if (existing?.readonly === true && readonly === false) {
          return ok({
            ok: false,
            errorKind: 'connection_readonly',
            error: `Connection "${alias}" is marked readonly; MCP cannot clear the flag.`,
            hint: 'Change it with the sshya CLI (sshya update).',
          }, true);
        }

        const connectionSchema = await loadConnectionSchema();
        const parsed = connectionSchema.safeParse({
          alias,
          user,
          host,
          port,
          key_path: keyPath,
          remote_path: remotePath,
          readonly,
        });
        if (!parsed.success) {
          return failResult(parsed.error.issues.map(issue => issue.message).join(', '), 'invalid_arguments');
        }

        try {
          // Acquire asynchronously: a busy store lock must not freeze the whole
          // MCP server (and every in-flight tool call) for five seconds.
          const { connection, existed } = await withStoreLockAsync(() => {
            const existed = Boolean(getConnectionByAlias(parsed.data.alias));
            const connection = upsertConnection({
              alias: parsed.data.alias,
              user: parsed.data.user,
              host: parsed.data.host,
              port: parsed.data.port !== undefined ? String(parsed.data.port) : undefined,
              key_path: parsed.data.key_path,
              remote_path: parsed.data.remote_path,
              readonly: parsed.data.readonly,
            }, overwrite === true, { refuseReadonlyClear: true });
            return { connection, existed };
          });
          notifyConnectionsChanged(server);
          return ok({ ok: true, created: !existed, connection: serializeConnection(connection) });
        } catch (err) {
          return storeFailure(err);
        }
      },
    );

    server.registerTool(
      'update_connection',
      {
        description: 'Update a connection.',
        inputSchema: strict({
          alias: z.string(),
          user: z.string().optional(),
          host: z.string().optional(),
          port: z.union([z.string(), z.number()]).optional(),
          keyPath: z.string().optional(),
          remotePath: z.string().optional(),
          readonly: z.boolean().optional(),
          newAlias: z.string().optional(),
        }),
      },
      async ({ alias, user, host, port, keyPath, remotePath, readonly, newAlias }) => {
        if (!policy.isAliasAllowed(alias)) {
          return aliasDenial(policy, alias);
        }
        if (newAlias !== undefined && !policy.isAliasAllowed(newAlias)) {
          return aliasDenial(policy, newAlias);
        }

        const existing = getConnectionByAlias(alias);
        if (!existing) {
          return await aliasNotFound(policy, alias);
        }
        if (existing.readonly === true && readonly === false) {
          return ok({
            ok: false,
            errorKind: 'connection_readonly',
            error: `Connection "${alias}" is marked readonly; MCP cannot clear the flag.`,
            hint: 'Change it with the sshya CLI (sshya update).',
          }, true);
        }

        const merged = {
          alias: newAlias ?? existing.alias,
          user: user ?? existing.user,
          host: host ?? existing.host,
          port: port !== undefined ? port : existing.port,
          key_path: keyPath !== undefined ? keyPath : existing.key_path,
          remote_path: remotePath !== undefined ? remotePath : existing.remote_path,
          readonly: readonly !== undefined ? readonly : existing.readonly,
        };

        const connectionSchema = await loadConnectionSchema();
        const parsed = connectionSchema.safeParse(merged);
        if (!parsed.success) {
          return failResult(parsed.error.issues.map(issue => issue.message).join(', '), 'invalid_arguments');
        }

        try {
          const connection = await withStoreLockAsync(() => {
            updateConnection(
              alias,
              parsed.data.user,
              parsed.data.host,
              parsed.data.key_path ?? '',
              parsed.data.port !== undefined ? String(parsed.data.port) : undefined,
              parsed.data.remote_path,
              parsed.data.alias,
              parsed.data.readonly,
              { refuseReadonlyClear: true },
            );
            return getConnectionByAlias(parsed.data.alias);
          });
          notifyConnectionsChanged(server);
          return ok({ ok: true, connection: connection ? serializeConnection(connection) : undefined });
        } catch (err) {
          return storeFailure(err);
        }
      },
    );

    server.registerTool(
      'remove_connection',
      {
        description: 'Delete a connection.',
        inputSchema: strict({ alias: z.string() }),
        annotations: { destructiveHint: true },
      },
      async ({ alias }) => {
        if (!policy.isAliasAllowed(alias)) {
          return aliasDenial(policy, alias);
        }
        const existing = getConnectionByAlias(alias);
        if (!existing) {
          return await aliasNotFound(policy, alias);
        }
        if (existing.readonly === true) {
          return ok({
            ok: false,
            errorKind: 'connection_readonly',
            error: `Connection "${alias}" is marked readonly; MCP cannot remove it.`,
            hint: 'Remove it with the sshya CLI (sshya remove).',
          }, true);
        }
        try {
          await withStoreLockAsync(() => removeConnection(alias));
        } catch (err) {
          return storeFailure(err);
        }
        notifyConnectionsChanged(server);
        return ok({ ok: true, removed: existing });
      },
    );
  }

  server.registerTool(
    'test_connection',
    {
      description: 'Test SSH connectivity.',
      inputSchema: strict({
        alias: z.string(),
        timeoutMs: z.number().positive().optional(),
        reuse: z.boolean().optional(),
        acceptNewHostKey: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ alias, timeoutMs, reuse, acceptNewHostKey }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return await aliasNotFound(policy, alias);
      }
      const result = await testConnection(connection, {
        timeoutMs: timeoutMs ?? 5000,
        reuse: reuse !== false,
        hostKeyChecking: resolveMcpHostKeyChecking(acceptNewHostKey),
      });
      return ok(compactRunResult(result), !result.ok);
    },
  );

  server.registerTool(
    'run_command',
    {
      description: 'Run an SSH command.',
      inputSchema: strict({
        alias: z.string(),
        command: z.string().min(1),
        cwd: z.boolean().optional(),
        tty: z.boolean().optional(),
        timeoutMs: z.number().positive().optional(),
        maxOutputBytes: z.number().positive().optional(),
        truncate: z.enum(['head', 'tail', 'headtail']).optional(),
        reuse: z.boolean().optional(),
        acceptNewHostKey: z.boolean().optional(),
        stdin: z.string().max(2 * 1024 * 1024).optional(),
        secretFiles: z.record(z.string(), z.string().min(1)).optional(),
        verbose: z.boolean().optional(),
      }),
    },
    async ({ alias, command, cwd, tty, timeoutMs, maxOutputBytes, truncate, reuse, acceptNewHostKey, stdin, secretFiles, verbose }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      if (policy.readOnly && secretFiles !== undefined) {
        return readOnlySecretFilesDenial('run_command');
      }
      if (tty === true && secretFiles !== undefined && Object.keys(secretFiles).length > 0) {
        return secretTtyDenial();
      }

      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return await aliasNotFound(policy, alias);
      }

      const secretLoad = loadOptionalSecretFiles(secretFiles);
      if (!secretLoad.ok) {
        return secretLoad.result;
      }

      await recordConnectionsUsageAsync([alias]);
      const stdoutMaxBytes = Math.max(1, Math.min(
        Math.floor(maxOutputBytes ?? MCP_DEFAULT_STDOUT_BYTES),
        MCP_MAX_RUN_OUTPUT_BYTES,
      ));
      const result = await executeSshCommand(connection, command, {
        batchMode: true,
        tty: tty === true,
        cwd: cwd !== false,
        timeoutMs: timeoutMs ?? 120000,
        maxOutputBytes: stdoutMaxBytes,
        stderrMaxOutputBytes: Math.min(stdoutMaxBytes, MCP_DEFAULT_STDERR_BYTES),
        outputMode: truncate ?? 'headtail',
        spill: true,
        reuse: reuse !== false,
        hostKeyChecking: resolveMcpHostKeyChecking(acceptNewHostKey),
        stdin,
        ...(secretLoad.secrets ? { secrets: secretLoad.secrets } : {}),
      });

      return ok(compactRun(result, verbose === true), !result.ok);
    },
  );

  server.registerTool(
    'run_on_many',
    {
      description: 'Run a command on many hosts.',
      inputSchema: strict({
        aliases: z.array(z.string()).min(1).max(50),
        command: z.string().min(1),
        cwd: z.boolean().optional(),
        tty: z.boolean().optional(),
        timeoutMs: z.number().positive().optional(),
        concurrency: z.number().positive().optional(),
        maxOutputBytes: z.number().positive().optional(),
        truncate: z.enum(['head', 'tail', 'headtail']).optional(),
        reuse: z.boolean().optional(),
        acceptNewHostKey: z.boolean().optional(),
        stdin: z.string().max(2 * 1024 * 1024).optional(),
        secretFiles: z.record(z.string(), z.string().min(1)).optional(),
        failFast: z.boolean().optional(),
        only: z.enum(['all', 'failures']).optional(),
        match: z.string().min(1).optional(),
        verbose: z.boolean().optional(),
      }),
    },
    async ({
      aliases,
      command,
      cwd,
      tty,
      timeoutMs,
      concurrency,
      maxOutputBytes,
      truncate,
      reuse,
      acceptNewHostKey,
      stdin,
      secretFiles,
      failFast,
      only,
      match,
      verbose,
    }) => {
      const uniqueAliases = [...new Set(aliases)];
      const deniedAlias = uniqueAliases.find(alias => !policy.isAliasAllowed(alias));
      if (deniedAlias !== undefined) {
        return aliasDenial(policy, deniedAlias);
      }
      if (policy.readOnly && secretFiles !== undefined) {
        return readOnlySecretFilesDenial('run_on_many');
      }
      if (tty === true && secretFiles !== undefined && Object.keys(secretFiles).length > 0) {
        return secretTtyDenial();
      }

      // Keep the whole reply under the SDK stdio frame limit. The per-host cap
      // shrinks as the fleet grows; the default (8 KiB) is unaffected.
      const stdoutMaxBytes = Math.max(1, Math.min(
        Math.floor(maxOutputBytes ?? MCP_DEFAULT_STDOUT_BYTES),
        Math.floor(MCP_MAX_FLEET_OUTPUT_BYTES / uniqueAliases.length),
      ));
      const outputMode = truncate ?? 'headtail';
      const effectiveTimeoutMs = timeoutMs ?? 120000;
      // A connect timeout larger than the command budget can never fire in time.
      const connectTimeout = Math.min(10, Math.max(1, Math.ceil(effectiveTimeoutMs / 1000)));
      let matcher: RegExp | undefined;
      if (match !== undefined) {
        try {
          matcher = new RegExp(match);
        } catch (error) {
          return failResult(
            `Invalid match regex: ${error instanceof Error ? error.message : String(error)}`,
            'invalid_arguments',
          );
        }
      }

      // Read local secret files once before fanning out to every host.
      const secretLoad = loadOptionalSecretFiles(secretFiles);
      if (!secretLoad.ok) {
        return secretLoad.result;
      }

      const results = new Array<RunLike>(uniqueAliases.length);
      const usedAliases = new Set<string>();
      let cursor = 0;
      let stop = false;

      const worker = async () => {
        while (!stop && cursor < uniqueAliases.length) {
          const index = cursor;
          cursor += 1;
          const alias = uniqueAliases[index]!;
          const connection = getConnectionByAlias(alias);

          if (!connection) {
            const suggestions = await aliasSuggestions(policy, alias);
            results[index] = {
              ok: false,
              alias,
              errorKind: 'alias_not_found',
              error: `Alias not found: ${alias}`,
              ...(suggestions.length > 0 ? { suggestions } : {}),
            };
            if (failFast) {
              stop = true;
            }
            continue;
          }

          // Collect first, then write once: a per-host write would rewrite the
          // whole store up to 50 times per call.
          usedAliases.add(alias);
          const result = await executeSshCommand(connection, command, {
            batchMode: true,
            tty: tty === true,
            cwd: cwd !== false,
            connectTimeout,
            timeoutMs: effectiveTimeoutMs,
            maxOutputBytes: stdoutMaxBytes,
            stderrMaxOutputBytes: Math.min(stdoutMaxBytes, MCP_DEFAULT_STDERR_BYTES),
            outputMode,
            spill: true,
            reuse: reuse !== false,
            hostKeyChecking: resolveMcpHostKeyChecking(acceptNewHostKey),
            stdin,
            ...(secretLoad.secrets ? { secrets: secretLoad.secrets } : {}),
          });
          results[index] = result;
          if (!result.ok && failFast) {
            stop = true;
          }
        }
      };

      const workers = Math.max(1, Math.min(
        16,
        Math.floor(concurrency ?? MCP_DEFAULT_CONCURRENCY),
        uniqueAliases.length,
      ));
      await Promise.all(Array.from({ length: workers }, worker));
      await recordConnectionsUsageAsync(usedAliases);

      // Workers always fill every slot unless failFast stopped them.
      for (let index = 0; index < results.length; index += 1) {
        if (results[index] === undefined) {
          results[index] = {
            ok: false,
            alias: uniqueAliases[index],
            errorKind: 'skipped',
            error: 'Skipped because failFast stopped the batch',
          };
        }
      }

      const succeeded = results.filter(result => result.ok === true).length;
      const duplicateCount = aliases.length - uniqueAliases.length;
      const summary = {
        total: uniqueAliases.length,
        succeeded,
        failed: uniqueAliases.length - succeeded,
        ...(duplicateCount > 0
          ? { requested: aliases.length, duplicates: duplicateCount }
          : {}),
      };

      // `match` runs on the already-capped stdout. A truncated stream can hide
      // a match past the retained window, so say so instead of implying "none".
      // Failed hosts are diagnostics and never disappear.
      const visible: RunLike[] = [];
      for (const result of results) {
        if (only === 'failures' && result.ok === true) {
          continue;
        }
        if (matcher) {
          const stdout = typeof result.stdout === 'string' ? result.stdout : '';
          const matchingLines = stdout.split('\n').filter(line => matcher!.test(line));
          if (matchingLines.length > 0) {
            visible.push({ ...result, stdout: matchingLines.join('\n') });
            continue;
          }
          if (result.ok !== true) {
            visible.push(result);
            continue;
          }
          if (result.stdoutTruncated === true) {
            visible.push({ ...result, matchMayHaveMissed: true });
            continue;
          }
          continue;
        }
        visible.push(result);
      }

      return ok(
        {
          ok: summary.failed === 0,
          summary,
          results: verbose === true ? visible : visible.map(result => compactRunResult(result)),
        },
        summary.failed > 0,
      );
    },
  );

  if (!policy.readOnly) {
    server.registerTool(
      'write_remote_file',
      {
        description: 'Write a remote file.',
        inputSchema: strict({
          alias: z.string(),
          path: z.string().min(1),
          content: z.string().max(2 * 1024 * 1024),
          encoding: z.enum(['utf8', 'base64']).optional(),
          append: z.boolean().optional(),
          createParents: z.boolean().optional(),
          mode: z.string().regex(/^[0-7]{3,4}$/).optional(),
          timeoutMs: z.number().positive().optional(),
          atomic: z.boolean().optional(),
          acceptNewHostKey: z.boolean().optional(),
        }),
      },
      async ({ alias, path: remotePath, content, encoding, append, createParents, mode, atomic, timeoutMs, acceptNewHostKey }) => {
        if (!policy.isAliasAllowed(alias)) {
          return aliasDenial(policy, alias);
        }

        const connection = getConnectionByAlias(alias);
        if (!connection) {
          return await aliasNotFound(policy, alias);
        }
        if (connection.readonly === true) {
          return readonlyConnectionDenial(alias, 'write_remote_file calls');
        }

        let data: Buffer;
        try {
          data = Buffer.from(content, encoding === 'base64' ? 'base64' : 'utf8');
        } catch (error) {
          return failResult(
            `Invalid ${encoding ?? 'utf8'} content: ${error instanceof Error ? error.message : String(error)}`,
            'invalid_arguments',
          );
        }

        const quotedPath = quoteRemotePath(remotePath);
        const parent = path.posix.dirname(remotePath);
        const commands: string[] = [];

        if (createParents && parent !== '.' && parent !== '/') {
          commands.push(`mkdir -p -- ${quoteRemotePath(parent)}`);
        }

        if (atomic === true) {
          commands.push(buildAtomicWriteCommand({
            target: remotePath,
            append,
            mode,
            // With append the final size depends on the existing file, so only
            // verify the byte count for a full replacement.
            expectedBytes: append ? undefined : data.byteLength,
          }));
        } else {
          commands.push(`cat ${append ? '>>' : '>'} ${quotedPath}`);
          if (mode) {
            commands.push(`chmod ${mode} -- ${quotedPath}`);
          }
        }

        await recordConnectionsUsageAsync([alias]);
        const result = await executeSshCommand(connection, commands.join(' && '), {
          batchMode: true,
          cwd: true,
          timeoutMs: timeoutMs ?? 120000,
          reuse: true,
          hostKeyChecking: resolveMcpHostKeyChecking(acceptNewHostKey),
          stdin: data,
          maxOutputBytes: 16 * 1024,
        });

        // Atomic writes tag directory/symlink/special-file failures on stderr
        // so the caller gets a precise errorKind instead of `unknown`.
        const atomicFailure = atomic === true ? parseAtomicWriteError(result.stderr) : undefined;

        return ok(
          {
            ok: result.ok,
            alias,
            path: remotePath,
            ...(result.ok ? { bytesWritten: data.byteLength } : {}),
            ...(encoding === 'base64' ? { encoding } : {}),
            ...(append === true ? { appended: true } : {}),
            ...(atomic === true ? { atomic: true } : {}),
            ...(result.reused ? { reused: true } : {}),
            ...(result.durationMs > 5000 ? { durationMs: result.durationMs } : {}),
            ...(result.ok
              ? {}
              : {
                exitCode: result.exitCode,
                errorKind: atomicFailure?.errorKind ?? result.errorKind ?? 'unknown',
                hint: atomicFailure?.hint ?? (result.timedOut
                  ? timeoutHint(result.hint, result.remoteMayStillRun !== false)
                  : result.hint),
                ...(result.timedOut
                  ? {
                    timedOut: true,
                    ...(result.remoteMayStillRun !== false ? { remoteMayStillRun: true } : {}),
                  }
                  : {}),
                stderr: result.stderr || undefined,
              }),
          },
          !result.ok,
        );
      },
    );
  }

  server.registerTool(
    'copy_file',
    {
      description: policy.readOnly
        ? 'Download with scp; uploads are refused.'
        : 'Copy files with scp.',
      inputSchema: strict({
        alias: z.string(),
        source: z.string().min(1),
        destination: z.string().min(1),
        direction: z.enum(['upload', 'download']),
        recursive: z.boolean().optional(),
        preserve: z.boolean().optional(),
        timeoutMs: z.number().positive().optional(),
        reuse: z.boolean().optional(),
        acceptNewHostKey: z.boolean().optional(),
      }),
    },
    async ({ alias, source, destination, direction, recursive, preserve, timeoutMs, reuse, acceptNewHostKey }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      if (policy.readOnly && direction !== 'download') {
        return failResult(
          'This MCP server is in read-only mode: copy_file only supports direction="download".',
          'read_only',
        );
      }

      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return await aliasNotFound(policy, alias);
      }
      if (connection.readonly === true && direction === 'upload') {
        return readonlyConnectionDenial(alias, 'copy_file uploads');
      }

      await recordConnectionsUsageAsync([alias]);
      const result = await executeCopy(connection, source, destination, {
        download: direction === 'download',
        recursive: recursive === true,
        preserve: preserve === true,
        timeoutMs: timeoutMs ?? DEFAULT_COPY_TIMEOUT_MS,
        reuse: reuse !== false,
        hostKeyChecking: resolveMcpHostKeyChecking(acceptNewHostKey),
      });

      return ok(compactRunResult(result), !result.ok);
    },
  );

  server.registerTool(
    'print_ssh_command',
    {
      description: 'Print an ssh command.',
      inputSchema: strict({
        alias: z.string(),
        interactive: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ alias, interactive }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return await aliasNotFound(policy, alias);
      }
      const args = interactive ? buildInteractiveSshArgs(connection) : buildSshArgs(connection);
      return ok({
        alias: connection.alias,
        args,
        command: formatShellCommand('ssh', args),
      });
    },
  );

  if (!policy.readOnly && !policy.lockStore) {
    server.registerTool(
      'import_connections',
      {
        description: 'Import connections.',
        inputSchema: strict({
          // Each connection stays permissive: exports carry id/lastUsed/link.
          connections: z.array(z.object({
            alias: z.string(),
            user: z.string().min(1),
            host: z.string().min(1),
            port: z.union([z.string(), z.number()]).optional(),
            keyPath: z.string().optional(),
            remotePath: z.string().optional(),
            readonly: z.boolean().optional(),
          })),
          overwrite: z.boolean().optional(),
        }),
      },
      async ({ connections, overwrite }) => {
        const refused: Array<{ alias: string; error: string; errorKind: 'alias_not_allowed' }> = [];
        const invalid: Array<{ connection: unknown; error: string; errorKind?: string }> = [];
        const accepted: ConnectionInput[] = [];

        const connectionSchema = await loadConnectionSchema();
        for (const candidate of connections) {
          const parsed = connectionSchema.safeParse({
            alias: candidate.alias,
            user: candidate.user,
            host: candidate.host,
            port: candidate.port,
            key_path: candidate.keyPath,
            remote_path: candidate.remotePath,
            readonly: candidate.readonly,
          });

          if (!parsed.success) {
            invalid.push({
              connection: candidate,
              error: parsed.error.issues.map(issue => issue.message).join(', '),
              errorKind: 'invalid_arguments',
            });
            continue;
          }

          if (!policy.isAliasAllowed(parsed.data.alias)) {
            const error = `Alias "${parsed.data.alias}" is not allowed by this MCP server. Allowed aliases: ${policy.allowedAliasesLabel()}.`;
            refused.push({ alias: parsed.data.alias, error, errorKind: 'alias_not_allowed' });
            invalid.push({ connection: candidate, error, errorKind: 'alias_not_allowed' });
            continue;
          }

          // `readonly` is sticky: the file may set it, but MCP may never clear
          // it (an omitted field keeps the stored value in applyImport's merge).
          const existing = getConnectionByAlias(parsed.data.alias);
          if (existing?.readonly === true && parsed.data.readonly === false) {
            invalid.push({
              connection: candidate,
              error: `Connection "${parsed.data.alias}" is marked readonly; MCP cannot clear the flag.`,
              errorKind: 'connection_readonly',
            });
            continue;
          }

          accepted.push(parsed.data);
        }

        // One store write for the whole batch; `error` is all-or-nothing.
        let outcome;
        try {
          outcome = await applyImport(accepted, overwrite === true ? 'overwrite' : 'skip', { asyncLock: true });
        } catch (err) {
          return storeFailure(err);
        }
        // A linked entry is a warning, not an invalid input: the rest of the
        // batch was imported and the lazybackup UI owns that alias. Folding it
        // into `invalid` used to turn a successful merge into ok:false.
        const warnings: Array<{ alias: string; message: string; errorKind: 'linked_connection' }> = [];
        for (const issue of outcome.issues) {
          if (issue.errorKind === 'linked_connection') {
            warnings.push({ alias: issue.alias, message: issue.message, errorKind: 'linked_connection' });
            continue;
          }
          invalid.push({ connection: { alias: issue.alias }, error: issue.message, errorKind: issue.errorKind });
        }

        if (outcome.imported.length > 0 || outcome.updated.length > 0) {
          notifyConnectionsChanged(server);
        }
        const result = {
          ok: invalid.length === 0 && outcome.ok,
          imported: outcome.imported,
          updated: outcome.updated,
          skipped: outcome.skipped,
          invalid,
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(refused.length > 0
            ? { refused, errorKind: 'alias_not_allowed' as const }
            : {}),
        };
        return ok(result, invalid.length > 0 || !outcome.ok);
      },
    );
  }

  await registerFileTools(server, policy);
  await registerOutputTools(server, policy);

  server.registerResource(
    'connections',
    'sshya://connections',
    {
      title: 'SSH connections',
      description: 'Stored SSH connections as JSON, filtered to the active policy.',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [{
        uri: uri.href,
        mimeType: 'application/json',
        text: JSON.stringify(listAllowedConnections(policy).map(serializeConnectionSummary)),
      }],
    }),
  );

  server.registerResource(
    'guide',
    'sshya://guide',
    {
      title: 'Using sshya from an agent',
      description: 'Conventions and recipes for calling sshya over MCP, including the active policy.',
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [{
        uri: uri.href,
        mimeType: 'text/markdown',
        text: [
          '# sshya for agents',
          '',
          '## Active policy',
          `- Allowed aliases: ${policy.allowedAliasesLabel()}.`,
          `- Read-only: ${policy.readOnly ? 'yes' : 'no'}.`,
          `- Store mutations: ${policy.readOnly || policy.lockStore ? 'locked' : 'allowed'}.`,
          ...(policy.readOnly ? [`- ${READ_ONLY_NOTE}`] : []),
          ...(policy.lockStore && !policy.readOnly
            ? ['- Store lock removes add/update/remove/import only; run_command, file writes, and uploads stay available.']
            : []),
          ...(policy.hasAliasAllowlist
            ? [
              '- Tools that target an alias outside this list return `errorKind: "alias_not_allowed"` and do not touch the host.',
              '- This is an alias allowlist, not a host allowlist: an allowed alias can be added or updated to point at another host (unless store mutations are locked).',
            ]
            : []),
          `- Feedback: ${policy.feedback ? 'on (report_issue is available)' : 'off'}.`,
          '',
          '## Tools',
          policy.readOnly
            ? '- Available: list_connections, get_connection, test_connection, run_command, run_on_many, read_output, read_remote_file, list_remote_dir, grep_remote, stat_remote, copy_file (download only), and print_ssh_command.'
            : policy.lockStore
              ? '- Available: list_connections, get_connection, test_connection, run_command, run_on_many, read_output, read_remote_file, list_remote_dir, replace_in_remote_file, grep_remote, stat_remote, write_remote_file, copy_file, and print_ssh_command.'
              : '- Available: list_connections, get_connection, add_connection, update_connection, remove_connection, import_connections, test_connection, run_command, run_on_many, read_output, read_remote_file, list_remote_dir, replace_in_remote_file, grep_remote, stat_remote, write_remote_file, copy_file, and print_ssh_command.',
          '- Store and execution tool arguments are strict: unknown keys fail instead of silently using defaults. run_command and run_on_many no longer accept the deprecated `tail` key; use `truncate: "tail"`.',
          '',
          '## Mental model',
          '- Each `run_command` is an independent, non-interactive shell. There is no live shell between calls: `cd` and exports do not persist.',
          '- Pass `cwd: true` (the default) to start in the stored `remote_path`, or include `cd /path && ...` in the command.',
          '- Connections are pooled with OpenSSH ControlMaster. The first call pays the handshake; later calls usually attach to a warm session (`reused: true`). Pass `reuse: false` to force a fresh connection. Concurrent cold calls to the same host wait for one shared master instead of racing.',
          '- Independent tool calls run concurrently on the server: issue several run_command/read_remote_file/grep_remote calls in one turn; they share one pooled SSH master per host. Use run_on_many when the same command runs on many hosts.',
          '- For sequential steps on one host, batch them into one run_command (`cmd1; cmd2`) to save a round trip.',
          '- `BatchMode=yes`, `-T`, and a connect timeout are always on. Password prompts fail instead of hanging.',
          '- `tty: true` forces a remote pseudo-terminal (`-tt`) even though MCP has no local terminal; expect CRLF line endings.',
          '',
          '## Responses',
          '- One tool reply per MCP server process may carry a one-time `sshya note` announcing a newer sshya release and how to update; checks run at most once a day and can be disabled with SSHYA_UPDATE_CHECK=0.',
          '- Results are compact by default: echoed input (`command`, `remoteCommand`, `target`, `cwd`), empty streams, zero counters, and false flags are omitted. Pass `verbose: true` to `run_command` or `run_on_many` for the full shape.',
          '- `list_connections` and `sshya://connections` return only `alias`, `target`, and non-empty `keyPath`/`remotePath`/`readonly`/`linked`, most recently used first. Use `get_connection` or `print_ssh_command` for ssh args and commands.',
          '- `run_on_many` returns `{total, succeeded, failed}`; duplicate aliases are deduplicated and reported as `summary.duplicates`/`summary.requested`.',
          '- `match` (regex on stdout lines) keeps only matching lines. Failed hosts are always returned as diagnostics. If stdout was truncated and nothing matched, the host carries `matchMayHaveMissed: true`; rerun with a narrower command or a larger `maxOutputBytes`.',
          '- `ok` is true only when every host exited 0 and did not time out.',
          '',
          '## Output',
          '- stdout and stderr are capped per stream. Defaults: 8 KiB stdout kept as head+tail (first half + last half) and 4 KiB stderr. Byte/line counters, `*Truncated`, and `truncation` (`head`|`tail`|`headtail`) are reported only when a stream was cut.',
          '- When a stream is cut, the full raw bytes are saved locally under an `outputId` (the truncation marker and the result `hint` both name it; the hint lists only the saved streams). Runs with secrets do not spill to disk and carry no `outputId`. Use `read_output` with `id` to page (`offset`/`limit` or `tail`) or `grep` (JavaScript regex) with `context` (0-20 lines around matches; groups separated by `--`) instead of re-running the command. `grep` matches at most the first 64 KiB of a line; one trailing CR is stripped from CRLF lines. `stream` defaults to `stdout` (`stderr` for stderr); defaults are 200 lines and 8 KiB, capped at 2000 lines and 256 KiB (`maxBytes`). Outputs expire after `SSHYA_SPILL_TTL` (default 24h) and unknown ids return `output_not_found`; `read_output` follows the alias allowlist of the saved run.',
          '- To see more inline, narrow the command first: `grep`, `sed -n "200,240p"`, or `| tail -n 100`. `truncate` only chooses which part survives; it does not add `tail -n`. Raise `maxOutputBytes` when the extra output is genuinely needed.',
          '- `run_command` caps `maxOutputBytes` at 1 MiB. `run_on_many` also shares a 2 MiB aggregate budget: its per-host cap is `min(maxOutputBytes, floor(2 MiB / host count))`.',
          '- MCP defaults to `concurrency: 8` (capped by the host count) and derives `ConnectTimeout` from `timeoutMs`.',
          '',
          '## Secrets',
          '- Never put secret values in `command` or `stdin`: both stay in the agent transcript and may appear in remote argv/ps. For `run_command` and `run_on_many`, pass `secretFiles: { NAME: "/local/path" }` (absolute or `~` path) instead; sshya reads the local file, strips one trailing newline, and exports its contents to the remote shell as `$NAME` via a stdin preamble, so the value never appears in argv, ps, or the tool arguments. Inline `stdin` is still forwarded after the secret header.',
          '- Names must match `^[A-Za-z_][A-Za-z0-9_]*$` and must not start with `__sshya`; at most 16 secrets of 64 KiB each (no NUL bytes). `run_on_many` reads the files once and uses them for every host.',
          '- Reference the secret as `$NAME` in `command`; the remote shell expands it (for example `curl -H "Authorization: Bearer $NAME" https://api`).',
          '- Captured stdout/stderr replace secret values (>= 4 bytes; multiline secrets also replace non-empty lines >= 8 bytes) with `[REDACTED:NAME]` and report `secretsRedacted: true`. Runs with secrets never create a local spill file (`outputId` is absent). `secretFiles` is incompatible with `tty: true` (`errorKind: "invalid_input"`), and read-only mode refuses it (`errorKind: "read_only"`).',
          '',
          '## Failure handling',
          '- `errorKind` is stable: `host-key`, `host-key-changed`, `dns`, `refused`, `timeout`, `auth`, `key`, `algorithm`, `network`, `remote-permission`, `remote-command`, `remote`, `shell`, `tty`, `sudo_password`, `invalid-path`, `unknown`, `ssh-missing`, `not_found`, `is_a_directory`, `not_a_directory`, `not_a_regular_file`, `is_symlink`, `not_utf8`, `missing_tool`, `permission_denied`, `binary_file`, `file_too_large`, `match_count`, `conflict`, `grep_failed`, `invalid_pattern`, `invalid_input`, `write_failed`, `output_not_found`, `cancelled`, plus `alias_not_found`, `invalid_arguments`, `already_exists`, `skipped`, `store_error`, `alias_not_allowed`, `read_only`, `connection_readonly`, and `linked_connection`.',
          '- An unknown alias returns `errorKind: "alias_not_found"` with up to three `suggestions`; fix the alias and retry, never execute against a suggestion automatically.',
          '- Read `hint` before retrying. Common fixes: a corrected `keyPath`, a different port, or `tty: true` when sudo needs a terminal. Prefer passwordless `sudo -n` for agents.',
          '- A timeout stops waiting locally only: the reply carries `timedOut: true`, `remoteMayStillRun: true`, and a hint saying the remote command may still finish and mutate the host. If the call times out while waiting for another call\'s pooled SSH login before spawning ssh, the command was not started: `timedOut: true` is returned without `remoteMayStillRun` and the hint says so.',
          '- `test_connection` is a cheap `true` probe. `run_on_many` checks a fleet in one call.',
          '',
          '## Files',
          '- `list_remote_dir` lists one directory level (`maxEntries`, `all` for hidden entries) with type/size/mtime/mode and symlink targets; use it instead of `ls -l`.',
          '- `read_remote_file` returns a numbered line range (`offset`/`limit`, or `tail`, byte-capped) plus `totalLines`, `hasMore`, and `nextOffset`; prefer it over `cat` for large files. A line cut by `maxBytes` comes back with `partialLine: true`, no `nextOffset` (raise `maxBytes` to read it in full) instead of silently dropping the rest.',
          '- `replace_in_remote_file` replaces exact text (`edits` applies several in order), verifies counts, supports `dryRun`, and writes atomically. It refuses files over 2 MiB and returns `errorKind: "match_count"` or `"conflict"` instead of guessing.',
          '- `grep_remote` returns `file:line:text` matches, skips binaries, and excludes `.git`/`node_modules` by default (`exclude` overrides); `stat_remote` returns size/mode/mtime/type. Both avoid parsing `ls -l` in the model.',
          '- `copy_file` uses scp for uploads/downloads.',
          '- `write_remote_file` pipes bytes through SSH; pass `atomic: true` to write a temp file and rename it into place.',
          '- A connection with `readonly: true` refuses replace_in_remote_file, write_remote_file, and copy_file uploads. MCP cannot clear `readonly` or remove the connection; use the sshya CLI. The flag does not restrict run_command.',
          '',
          '## Safety',
          '- Host keys: an unknown host fails with `errorKind: "host-key"`. Only after the user or a trusted record has verified the host, call `test_connection` or `run_command` once with `acceptNewHostKey: true`; the key is saved, so file tools work afterwards. Otherwise report the host as unverified. Never bypass `host-key-changed`: stop and tell the user. `acceptNewHostKey: false` forces `strict`; omitted honors `SSHYA_HOST_KEY_CHECKING`, else OpenSSH\'s default.',
          '- Read-only mode guards the sshya store against MCP mutations and the remote host against uploads (and refuses run_command/run_on_many secretFiles). It does not sandbox anything: run_command and run_on_many can still change anything the SSH user can, and copy_file downloads still write local files at the chosen path.',
          '- `--lock-store`/`SSHYA_MCP_LOCK_STORE=1` removes add/update/remove/import but keeps remote execution and file writes. Use it when the store must stay fixed while agents still deploy.',
          '- Note that `--aliases` filters aliases, not hosts: without `--lock-store`, an agent can repoint an allowed alias to another host.',
          '- Connection details are stored locally in `~/.sshya/sshm.json`; set `SSHYA_DB` to isolate an agent workspace.',
          '- Connections marked `linked: true` come from a lazybackup instance (`sshya link`), which is their source of truth. Alias/user/host/port changes and removal are refused with `errorKind: "linked_connection"`; only keyPath, remotePath, and readonly are local. The list refreshes from lazybackup automatically.',
          ...(policy.feedback
            ? [
              '',
              '## Reporting problems (feedback is on)',
              '- Call `report_issue` when sshya itself misbehaves: a tool error that looks like a bug (`error`), a reply much larger than the task needed (`large_output`), a tool doing something you did not ask for (`unexpected_call`), a wrong or misleading result (`bad_result`), or a missing capability (`missing_feature`).',
              '- Do not report ordinary remote failures (auth, dns, a failing command) unless sshya handled them wrongly.',
              '- `summary` is one sentence; `details` says what you called, what you expected, and what happened. Never include secrets, tokens, private keys, or file contents.',
              '- sshya attaches its version and metadata for the last 20 tool calls (tool, duration, reply size, error kind; no arguments or output). The report is saved locally; the user reviews it with `sshya reports` and decides whether to file it.',
              '- Replies over the large-reply threshold carry an extra `sshya note` with their size.',
            ]
            : []),
        ].join('\n'),
      }],
    }),
  );
};

export type McpServerOptions = McpPolicyOptions & {
  /** Test/override hook; `runMcpServer()` wires the real cache + refresh. */
  updateNotice?: McpUpdateNoticeOptions;
};

export const createMcpServer = async (options: McpServerOptions = {}): Promise<McpServer> => {
  // Load the MCP SDK lazily so commands other than `sshya mcp` never evaluate
  // its (large) module graph.
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const policy = resolveMcpPolicy(options);
  const server = new McpServer(
    {
      name: 'sshya',
      version: pkg.version,
    },
    {
      instructions: [
        aliasInstruction(policy),
        'Failures carry errorKind and a hint; sshya://guide has the details on output caps, pooling, and errors.',
        policy.inlineSummary(),
        ...(policy.readOnly ? [READ_ONLY_NOTE] : []),
        ...(policy.lockStore && !policy.readOnly
          ? ['Store mutations are locked: add/update/remove/import are unavailable; remote execution and file writes remain.']
          : []),
        ...(policy.hasAliasAllowlist
          ? ['Aliases outside the allowlist are refused with errorKind "alias_not_allowed"; listings are filtered.']
          : []),
        ...(policy.feedback ? [FEEDBACK_NOTE] : []),
      ].join(' '),
    },
  );

  const log = policy.feedback ? new CallLog() : undefined;
  if (log) {
    instrumentToolCalls(server, log);
  }
  guardToolStoreErrors(server);
  if (options.updateNotice) {
    instrumentUpdateNotice(server, options.updateNotice);
  }
  await registerTools(server, policy);
  if (log) {
    await registerReportTool(server, policy, log);
  }
  return server;
};

/**
 * Real update wiring for `sshya mcp`: read the cached latest version and, when
 * the cache is stale, run one in-process fetch (never a child process).
 * `createMcpServer()` stays off by default so tests and embedders never hit
 * the network unless they pass `updateNotice`.
 */
const buildRuntimeUpdateNotice = (): McpUpdateNoticeOptions | undefined => {
  const entryPath = process.argv[1];
  if (isUpdateCheckDisabled({ env: process.env, entryPath })) {
    return undefined;
  }
  const current = pkg?.version ?? '0.0.0';
  const install = detectInstallMethod(resolveRealEntryPath(entryPath));
  const state = readUpdateCheck();
  const initial = state.latest && isNewer(state.latest, current) ? state.latest : undefined;
  const check = updateRefreshDue(state)
    ? async (): Promise<string | undefined> => {
      const result = await refreshUpdateCheck({ version: current, env: process.env });
      return result.ok ? result.latest : undefined;
    }
    : undefined;
  return {
    current,
    ...(initial ? { latest: initial } : {}),
    install,
    ...(check ? { check } : {}),
  };
};

export async function runMcpServer(options: McpServerOptions = {}): Promise<void> {
  try {
    initDB();
  } catch (err) {
    // A corrupt store must not keep the server from starting: every tool then
    // returns a structured store_invalid failure with the fix.
    if (!isStoreError(err)) {
      throw err;
    }
  }
  const updateNotice = options.updateNotice ?? buildRuntimeUpdateNotice();
  const server = await createMcpServer({
    ...options,
    ...(updateNotice ? { updateNotice } : {}),
  });
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Keep linked (lazybackup) connections fresh in a long-running process.
  // autoSync is TTL-gated and never throws; the timer must not keep us alive.
  void autoSync();
  setInterval(() => void autoSync(), 60_000).unref();

  if (process.env.SSHYA_MCP_DEBUG === '1') {
    console.error(`sshya MCP server ${pkg.version} listening on stdio`);
  }
}
