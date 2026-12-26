#!/usr/bin/env bun

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import pkg from './package.json' with { type: "json" };
import { parseByteSize, type CaptureMode } from './src/helpers/capture';
import { installPipeErrorHandlers, isExitPromptError } from './src/helpers/process';
import { insertRunCommandSeparator, optionSpecsFor } from './src/helpers/runArgs';
import type { HostKeyChecking } from './src/helpers/ssh';
import { linkConfigured } from './src/link/configured';
import { commandErrorPayload, failCommand, jsonEnabled, printJson } from './src/output';
import { isStoreError } from './src/storeError';

const version = pkg?.version ?? '1.0.0';

// Startup hot path: only commander and the tiny helpers above are evaluated up
// front. Interactive key handling lives inside the prompt helpers, never at
// process level: a global raw-mode key listener would swallow Ctrl+C instead of
// delivering SIGINT to run/connect/copy.

const program = new Command();
let commanderErrorsSuppressed = false;
program.addHelpText('after', `
AI agents: \`sshya skill show\` prints the rules and recipes for using this CLI.`);
program.exitOverride();
program.configureOutput({
  // JSON mode reports parse errors as a structured payload from the catch
  // below; human mode keeps Commander's usual stderr message.
  writeErr: (text) => {
    if (!commanderErrorsSuppressed) {
      process.stderr.write(text);
    }
  },
});

// The store opens lazily inside the command module: `readDB()` tolerates a
// missing file and the atomic writer creates the directory, so `--version`,
// `--help`, a bare `sshya`, and read-only commands never initialize or rewrite
// it.
// Commands that read connections refresh linked (lazybackup) entries first.
// The refresh is TTL-gated, time-boxed, and falls back to the cached store.
// After the first successful sync it runs detached, so a slow lazybackup never
// delays the command; see src/link/background.ts.
const AUTO_SYNC_COMMANDS = new Set([
  'connect', 'run', 'run-many', 'copy', 'print', 'show', 'list', 'remove', 'update', 'test', 'doctor', 'export', 'fzf',
]);

program.hook('preAction', async (_thisCommand, actionCommand) => {
  const commandName = actionCommand.name();
  if (commandName === 'about' || commandName === 'path') {
    return;
  }
  // Cheap gate: an unlinked store must not load the link/sync module graph
  // (about 30 KiB across lazybackup, device key, sync, and commands).
  if (AUTO_SYNC_COMMANDS.has(commandName) && actionCommand.parent?.name() !== 'link' && linkConfigured()) {
    const { autoSyncForCli } = await import('./src/link/autoSync');
    // process.argv[1] is this CLI entry (index.ts in dev, dist/index.js once
    // built); bundled chunks cannot locate it from their own import.meta.url.
    await autoSyncForCli(jsonEnabled(actionCommand.opts().json === true), { entryPath: process.argv[1] });
  }
});

// Human CLI update notice: one dim stderr line after commands that are not
// streams/raw output/long-lived sessions. The gate below is intentionally
// cheap so non-TTY and JSON/agent runs never import the update module or touch
// update-check.json.
const UPDATE_NOTICE_SKIP_COMMANDS = new Set([
  'run', 'exec', 'run-many', 'connect', 'ssh', 'go', 's', 'fzf', 'print', 'mcp',
  '__sync', '__update-check', 'export', 'output', 'upgrade', 'self-update', 'doctor', 'skill',
]);

const updateNoticeEnvDisabled = (): boolean => {
  const check = process.env.SSHYA_UPDATE_CHECK?.trim().toLowerCase();
  if (check === '0' || check === 'false' || check === 'no' || check === 'off') {
    return true;
  }
  if (process.env.NO_UPDATE_NOTIFIER?.trim()) {
    return true;
  }
  const ci = process.env.CI?.trim().toLowerCase();
  if (ci && !['0', 'false', 'no', 'off'].includes(ci)) {
    return true;
  }
  const entry = process.argv[1] ?? '';
  return /\.ts$/i.test(entry);
};

program.hook('postAction', async (_thisCommand, actionCommand) => {
  try {
    const commandName = actionCommand.name();
    if (UPDATE_NOTICE_SKIP_COMMANDS.has(commandName)) {
      return;
    }
    if (!process.stderr.isTTY || !process.stdout.isTTY) {
      return;
    }
    if (jsonEnabled(actionCommand.opts().json === true) || updateNoticeEnvDisabled()) {
      return;
    }
    const { notifyUpdateForCli } = await import('./src/update/notice');
    await notifyUpdateForCli({
      commandName: actionCommand.name(),
      entryPath: process.argv[1],
    });
  } catch {
    // Never let the update notice affect a command's output or exit code.
  }
});

const secondsToMs = (value?: string): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return undefined;
  }
  return Math.round(seconds * 1000);
};

const parseByteSizeOption = (value: string): number => {
  const bytes = parseByteSize(value);
  if (!bytes) {
    throw new InvalidArgumentError('Expected a size such as 64k, 1m, or 65536.');
  }
  return bytes;
};

const parseTruncateMode = (value: string): CaptureMode => {
  const mode = value.trim().toLowerCase();
  if (mode !== 'head' && mode !== 'tail' && mode !== 'headtail') {
    throw new InvalidArgumentError('Expected head, tail, or headtail.');
  }
  return mode;
};

const collectOption = (value: string, previous: string[] | undefined): string[] => [
  ...(previous ?? []),
  value,
];

/**
 * Validate `run --timeout` before the 120 s safety net is resolved. Falling
 * through to "no timeout" on a typo would silently disable that safety net.
 */
const parseTimeoutSeconds = (value: string): string => {
  const trimmed = value.trim();
  // Number('') is 0: an empty value must be rejected instead of silently
  // disabling the timeout.
  if (!trimmed) {
    throw new InvalidArgumentError('Expected a non-negative number of seconds (0 disables the timeout).');
  }
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new InvalidArgumentError('Expected a non-negative number of seconds (0 disables the timeout).');
  }
  return trimmed;
};

const resolveHostKeyChecking = async (options: {
  acceptNewHostKey?: boolean;
  strictHostKey?: boolean;
  json?: boolean;
}): Promise<HostKeyChecking | undefined> => {
  if (options.acceptNewHostKey && options.strictHostKey) {
    failCommand(
      '--accept-new-host-key and --strict-host-key are mutually exclusive.',
      'invalid_input',
      jsonEnabled(options.json),
      { hint: 'Pass only one of --accept-new-host-key or --strict-host-key.' },
    );
  }
  if (options.acceptNewHostKey) {
    return 'accept-new';
  }
  if (options.strictHostKey) {
    return 'strict';
  }
  return undefined;
};

program
  .name('sshya')
  .version(version)
  .description('SSH connection manager for humans and AI agents: fuzzy picker, JSON CLI, and MCP server');

program
  .command('connect [alias]')
  .aliases(['ssh', 'go'])
  .description('Connect to an SSH connection by alias')
  .action(async (alias?: string) => {
    const { connectConnectionPrompt } = await import('./src/connection/connect');
    return connectConnectionPrompt(alias);
  });

const runCommand = program
  .command('run <alias> [command...]')
  .aliases(['exec'])
  .usage('[options] <alias> [command...]')
  .description('Run a non-interactive command over a stored connection')
  .option('--tty', 'Allocate a remote TTY')
  .option('--allow-password', 'Allow SSH to prompt for a password (BatchMode off)')
  .option('--connect-timeout <seconds>', 'SSH ConnectTimeout in seconds', '10')
  .option('--timeout <seconds>', 'Abort the remote command after this many seconds (0 disables the 120s default)', parseTimeoutSeconds)
  .option('--no-cwd', 'Do not cd into the connection remote path first')
  .option('--no-reuse', 'Open a fresh connection instead of reusing the pooled one')
  .option('--no-stdin', 'Do not forward piped stdin to the remote command')
  .option('--secret-file <NAME=PATH>', 'Read a local file into $NAME on the remote (repeatable)', collectOption)
  .option('--secret-env <NAME[=LOCALVAR]>', 'Forward a local env var (default NAME) as $NAME on the remote (repeatable)', collectOption)
  .option('--max-output <size>', 'Cap captured output per stream (default 16k in --json mode)', parseByteSizeOption)
  .option('--truncate <mode>', 'Where to cut truncated output: head, tail, or headtail (default headtail in --json mode)', parseTruncateMode)
  .option('--tail', 'Deprecated: keep the end when output is truncated (same as --truncate tail)')
  .option('--accept-new-host-key', 'Trust an unknown host key on first contact (TOFU)')
  .option('--strict-host-key', 'Fail if the host key is not already known')
  .option('--json', 'Machine-readable JSON output')
  .addHelpText('after', `
Examples:
  sshya run web -- uptime
  sshya run web ls -la
  sshya run web --timeout 30 --json tail -n 50 /var/log/syslog

Secrets:
  --secret-file NAME=PATH      read one local file into $NAME on the remote (repeatable)
  --secret-env NAME[=LOCALVAR] forward local env LOCALVAR (default NAME) as $NAME (repeatable)
  One trailing newline is stripped from files; max 16 secrets, 64 KiB each,
  no NUL bytes. Values travel over stdin and are exported as $NAME; they never
  appear in local or remote argv/ps. Captured --json output replaces values
  with [REDACTED:NAME] and sets secretsRedacted: true; non-JSON streamed output
  is not redacted. Piped stdin (< file) is still forwarded after the secret
  header in --json and non-TTY stdout runs; --no-stdin drops it. Incompatible
  with --tty. Use single quotes so the remote shell expands $NAME, not yours:
    sshya run web --json --secret-file TOKEN=/path/to/token -- 'curl -H "Authorization: Bearer $TOKEN" https://api'
`)
  .action(async (alias: string, commandParts: string[] | undefined, options: {
    tty?: boolean;
    allowPassword?: boolean;
    connectTimeout?: string;
    timeout?: string;
    cwd?: boolean;
    reuse?: boolean;
    stdin?: boolean;
    secretFile?: string[];
    secretEnv?: string[];
    maxOutput?: number;
    truncate?: CaptureMode;
    tail?: boolean;
    acceptNewHostKey?: boolean;
    strictHostKey?: boolean;
    json?: boolean;
  }) => {
    const { runConnectionPrompt, resolveRunTimeoutMs } = await import('./src/connection/run');
    return runConnectionPrompt(alias, commandParts ?? [], {
      tty: !!options.tty,
      batchMode: !options.allowPassword,
      connectTimeout: Number(options.connectTimeout) || 10,
      timeoutMs: resolveRunTimeoutMs(options.timeout, { json: options.json }),
      cwd: options.cwd !== false,
      reuse: options.reuse !== false,
      noStdin: options.stdin === false,
      secretFiles: options.secretFile,
      secretEnvs: options.secretEnv,
      maxOutputBytes: options.maxOutput,
      outputMode: options.truncate ?? (options.tail ? 'tail' : undefined),
      hostKeyChecking: await resolveHostKeyChecking(options),
      json: !!options.json,
    });
  });

const runManyCommand = program
  .command('run-many <aliases> [command...]')
  .usage('[options] <alias,alias,...> [command...]')
  .description('Run one command on several connections in parallel')
  .option('--connect-timeout <seconds>', 'SSH ConnectTimeout in seconds', '10')
  .option('--timeout <seconds>', 'Stop waiting for each host after this many seconds (0 disables the 120s default)', parseTimeoutSeconds)
  .option('--no-cwd', 'Do not cd into each connection remote path first')
  .option('--accept-new-host-key', 'Trust unknown host keys on first contact (TOFU)')
  .option('--strict-host-key', 'Fail if a host key is not already known')
  .option('--json', 'Machine-readable JSON output')
  .addHelpText('after', `
Prints one block per host in the order given and exits 1 if any host failed.

Example:
  sshya run-many web,db,cache 'df -h /'
`)
  .action(async (aliases: string, commandParts: string[] | undefined, options: {
    connectTimeout?: string;
    timeout?: string;
    cwd?: boolean;
    acceptNewHostKey?: boolean;
    strictHostKey?: boolean;
    json?: boolean;
  }) => {
    const [{ runManyCommand: runMany }, { resolveRunTimeoutMs }] = await Promise.all([
      import('./src/connection/runMany'),
      import('./src/connection/run'),
    ]);
    return runMany(aliases, commandParts ?? [], {
      connectTimeout: Number(options.connectTimeout) || 10,
      timeoutMs: resolveRunTimeoutMs(options.timeout, { json: options.json, stdoutIsTTY: false }),
      cwd: options.cwd !== false,
      hostKeyChecking: await resolveHostKeyChecking(options),
      json: !!options.json,
    });
  });

const RUN_OPTION_SPECS = optionSpecsFor(runCommand);
const RUN_MANY_OPTION_SPECS = optionSpecsFor(runManyCommand);
const RUN_COMMAND_NAMES = [runCommand.name(), ...runCommand.aliases()];
const ROOT_OPTION_SPECS = optionSpecsFor(program);

program
  .command('copy [alias] [source] [destination]')
  .aliases(['sc', 'scp'])
  .description('Copy files using a stored SSH connection')
  .option('-d, --download', 'Copy from the remote host to a local destination')
  .option('-r, --recursive', 'Copy directories recursively')
  .option('-p, --preserve', 'Preserve modification times, access times, and modes')
  .option('--timeout <seconds>', 'Abort the transfer after this many seconds (0 disables the 300s non-interactive default)', parseTimeoutSeconds)
  .option('--no-reuse', 'Open a fresh connection instead of reusing the pooled one')
  .option('--accept-new-host-key', 'Trust an unknown host key on first contact (TOFU)')
  .option('--strict-host-key', 'Fail if the host key is not already known')
  .option('--json', 'Machine-readable JSON output')
  .action(async (alias: string | undefined, source: string | undefined, destination: string | undefined, options: {
    download?: boolean;
    recursive?: boolean;
    preserve?: boolean;
    timeout?: string;
    reuse?: boolean;
    acceptNewHostKey?: boolean;
    strictHostKey?: boolean;
    json?: boolean;
  }) => {
    const { copyConnectionPrompt } = await import('./src/connection/copy');
    return copyConnectionPrompt(alias, source, destination, {
      download: !!options.download,
      recursive: !!options.recursive,
      preserve: !!options.preserve,
      // parseTimeoutSeconds validated the value; keep an explicit 0 so it can
      // disable the non-interactive default (secondsToMs maps 0 to undefined).
      timeoutMs: options.timeout === undefined ? undefined : Math.round(Number(options.timeout) * 1000),
      reuse: options.reuse !== false,
      hostKeyChecking: await resolveHostKeyChecking(options),
      json: !!options.json,
    });
  });

program
  .command('print [alias]')
  .description('Print a ready-to-run ssh command for a connection')
  .option('--json', 'Machine-readable JSON output')
  .action(async (alias: string | undefined, options: { json?: boolean }) => {
    const { printConnectionsPrompt } = await import('./src/helpers/connection');
    return printConnectionsPrompt(alias, options);
  });

program
  .command('show [alias]')
  .aliases(['inspect', 'get'])
  .description('Show one connection with ready-to-run SSH commands')
  .option('--json', 'Machine-readable JSON output')
  .action(async (alias: string | undefined, options: { json?: boolean }) => {
    const { showConnectionPrompt } = await import('./src/connection/show');
    return showConnectionPrompt(alias, options);
  });

program
  .command('add [alias] [target]')
  .aliases(['create', 'new'])
  .description('Add a new SSH connection (interactive when fields are omitted)')
  .option('-u, --user <user>', 'SSH username')
  .option('-H, --host <host>', 'Hostname or IP address')
  .option('-p, --port <port>', 'SSH port')
  .option('-k, --key <path>', 'Path to the private key')
  .option('-r, --remote-path <path>', 'Default remote working directory')
  .option('-f, --force', 'Replace a connection with the same alias')
  .option('--test', 'Test connectivity after saving')
  .option('--json', 'Machine-readable JSON output')
  .action(async (alias: string | undefined, target: string | undefined, options: {
    user?: string;
    host?: string;
    port?: string;
    key?: string;
    remotePath?: string;
    force?: boolean;
    test?: boolean;
    json?: boolean;
  }) => {
    const { addConnectionPrompt } = await import('./src/connection/add');
    return addConnectionPrompt(alias, target, options);
  });

program
  .command('list')
  .aliases(['ps', 'ls'])
  .description('List all SSH connections')
  .option('--oneline', 'Output each connection as ssh args on one line')
  .option('--names', 'Include alias as first column (tab-separated) with --oneline')
  .option('--json', 'Machine-readable JSON output')
  .action(async (options: { oneline?: boolean; names?: boolean; json?: boolean }) => {
    const { listConnectionsPrompt } = await import('./src/connection/list');
    return listConnectionsPrompt({
      oneline: !!options?.oneline,
      names: !!options?.names,
      json: !!options?.json,
    });
  });

program
  .command('remove [alias]')
  .aliases(['delete', 'rm'])
  .description('Remove an SSH connection by alias')
  .option('--json', 'Machine-readable JSON output')
  .action(async (alias: string | undefined, options: { json?: boolean }) => {
    const { removeConnectionPrompt } = await import('./src/connection/remove');
    return removeConnectionPrompt(alias, options);
  });

program
  .command('update [alias]')
  .aliases(['edit'])
  .description('Update an SSH connection by alias')
  .option('-u, --user <user>', 'SSH username')
  .option('-H, --host <host>', 'Hostname or IP address')
  .option('-p, --port <port>', 'SSH port')
  .option('-k, --key <path>', 'Path to the private key')
  .option('-r, --remote-path <path>', 'Default remote working directory')
  .option('--new-alias <alias>', 'Rename the connection')
  .option('--test', 'Test connectivity after saving')
  .option('--json', 'Machine-readable JSON output')
  .action(async (alias: string | undefined, options: {
    user?: string;
    host?: string;
    port?: string;
    key?: string;
    remotePath?: string;
    newAlias?: string;
    test?: boolean;
    json?: boolean;
  }) => {
    const { updateConnectionPrompt } = await import('./src/connection/update');
    return updateConnectionPrompt(alias, options);
  });

program
  .command('test [alias]')
  .description('Test an SSH connection by alias')
  .option('--timeout <seconds>', 'Abort the test after this many seconds', parseTimeoutSeconds, '5')
  .option('--no-reuse', 'Open a fresh connection instead of reusing the pooled one')
  .option('--accept-new-host-key', 'Trust an unknown host key on first contact (TOFU)')
  .option('--strict-host-key', 'Fail if the host key is not already known')
  .option('--json', 'Machine-readable JSON output')
  .action(async (alias: string | undefined, options: {
    timeout?: string;
    reuse?: boolean;
    acceptNewHostKey?: boolean;
    strictHostKey?: boolean;
    json?: boolean;
  }) => {
    const { testConnectionPrompt } = await import('./src/connection/test');
    return testConnectionPrompt(alias, {
      timeoutMs: secondsToMs(options.timeout) ?? 5000,
      reuse: options.reuse !== false,
      hostKeyChecking: await resolveHostKeyChecking(options),
      json: !!options.json,
    });
  });

program
  .command('reports [action] [id]')
  .description('Review problem reports filed by agents (list, show <id>, open <id>, export, clear [id])')
  .option('--open', 'With open: also launch the prefilled GitHub issue in a browser')
  .option('--json', 'Machine-readable JSON output')
  .action(async (action: string | undefined, id: string | undefined, options: { json?: boolean; open?: boolean }) => {
    const { reportsCommand } = await import('./src/connection/reports');
    return reportsCommand(action, id, options);
  });

program
  .command('output [id]')
  .description('Read spilled output from a truncated run, or list/clear saved outputs')
  .option('--stream <stream>', 'Stream to read: stdout or stderr (default stdout)')
  .option('--offset <line>', 'First line to read (1-based)')
  .option('--limit <lines>', 'Maximum lines to read (default 200)')
  .option('--tail <lines>', 'Read the last N lines')
  .option('--grep <pattern>', 'JavaScript regex to search lines')
  .option('--context <lines>', 'Context lines around grep matches (default 0)')
  .option('--json', 'Machine-readable JSON output')
  .action(async (id: string | undefined, options: {
    stream?: string;
    offset?: string;
    limit?: string;
    tail?: string;
    grep?: string;
    context?: string;
    json?: boolean;
  }) => {
    const { outputCommand } = await import('./src/connection/output');
    return outputCommand(id, options);
  });

program
  .command('pool [action] [alias]')
  .description('Inspect or close pooled SSH connections (list, close)')
  .option('--all', 'Close every pooled connection (with close)')
  .option('--json', 'Machine-readable JSON output')
  .action(async (action: string | undefined, alias: string | undefined, options: { all?: boolean; json?: boolean }) => {
    const { poolCommand } = await import('./src/connection/pool');
    return poolCommand(action, alias, options);
  });

program
  .command('doctor')
  .description('Check the local SSH setup, stored keys, pool, and optionally probe every connection')
  .option('--probe', 'Run `true` on every stored connection')
  .option('--timeout <seconds>', 'Probe timeout in seconds', parseTimeoutSeconds, '5')
  .option('--accept-new-host-key', 'Trust unknown host keys while probing (TOFU)')
  .option('--json', 'Machine-readable JSON output')
  .action(async (options: {
    probe?: boolean;
    timeout?: string;
    acceptNewHostKey?: boolean;
    json?: boolean;
  }) => {
    const { doctorCommand } = await import('./src/connection/doctor');
    return doctorCommand({
      probe: !!options.probe,
      timeoutMs: secondsToMs(options.timeout) ?? 5000,
      acceptNewHostKey: !!options.acceptNewHostKey,
      json: !!options.json,
    });
  });

program
  .command('import [file]')
  .description('Import connections from a JSON file (use - for stdin)')
  .option('--strategy <strategy>', 'Conflict handling: ask, skip, overwrite, or error', 'ask')
  .option('--json', 'Machine-readable JSON output')
  .action(async (file: string | undefined, options: { strategy?: string; json?: boolean }) => {
    if (!file) {
      failCommand('File is required. Use - to read from stdin.', 'invalid_input', jsonEnabled(options.json), {
        hint: 'Pass a JSON file path, or - to read from stdin.',
      });
      return;
    }
    const { importConnectionsPrompt } = await import('./src/connection/import');
    return importConnectionsPrompt(file, {
      strategy: options.strategy as 'ask' | 'skip' | 'overwrite' | 'error' | undefined,
      json: !!options.json,
    });
  });

program
  .command('export [file]')
  .description('Export connections to a JSON file (use - for stdout)')
  .option('--json', 'Machine-readable JSON output')
  .action(async (file: string | undefined, options: { json?: boolean }) => {
    const { exportConnectionsPrompt } = await import('./src/connection/export');
    return exportConnectionsPrompt(file ?? 'sshm-export.json', options);
  });

program
  .command('fzf')
  .description('Select a connection with fzf and connect')
  .action(async () => {
    const { runFzfLauncher } = await import('./src/helpers/fzf');
    return runFzfLauncher();
  });

program
  .command('mcp')
  .description('Start the sshya MCP server on stdio for agent integrations')
  .option('--aliases <patterns>', 'Only expose these aliases (comma-separated, supports simple globs like stg-*)')
  .option('--read-only', 'Expose read-only tools only: no store mutations, remote file writes, or uploads')
  .option('--lock-store', 'Refuse add/update/remove/import; remote execution and file writes stay available')
  .option('--feedback', 'Opt in to the report_issue tool so agents can report sshya problems (saved locally)')
  .action(async (options: { aliases?: string; readOnly?: boolean; lockStore?: boolean; feedback?: boolean }) => {
    const { runMcpServer } = await import('./src/mcp/server');
    await runMcpServer({
      // Presence matters: `--aliases ""` is an empty allowlist (deny all),
      // distinct from omitting the option.
      aliases: options.aliases,
      readOnly: options.readOnly === true ? true : undefined,
      lockStore: options.lockStore === true ? true : undefined,
      feedback: options.feedback === true ? true : undefined,
    });
  });

const link = program
  .command('link')
  .description('Link sshya to a lazybackup instance that manages your servers (web is the source of truth)');

link
  .command('set [url]')
  .description('Configure the lazybackup URL and credentials, then sync')
  .option('--token <token>', 'lazybackup API token (Settings → API / MCP; read_only is enough)')
  .option('--token-stdin', 'Read the API token from stdin')
  .option('--cf-client-id <id>', 'Cloudflare Access service token client id')
  .option('--cf-client-secret <secret>', 'Cloudflare Access service token client secret')
  .option('--ttl <seconds>', 'Auto-sync freshness window (0 disables auto-sync, default 300)')
  .option('--authorize', 'Let lazybackup install this machine\'s sshya key where no local key exists (default)')
  .option('--no-authorize', 'Never ask lazybackup to install the sshya key')
  .option('--no-sync', 'Save the link without syncing now')
  .option('--json', 'Machine-readable JSON output')
  .action(async (url: string | undefined, options) => (await import('./src/link/commands')).linkSetCommand(url, options));

link
  .command('show', { isDefault: true })
  .aliases(['status'])
  .description('Show the link configuration and last sync')
  .option('--json', 'Machine-readable JSON output')
  .action(async (options: { json?: boolean }) => (await import('./src/link/commands')).linkShowCommand(options));

link
  .command('key [key] [path]')
  .aliases(['keys'])
  .description('List lazybackup stored keys, or map one to a local private key file')
  .option('--unset', 'Remove the local mapping for this key')
  .option('--json', 'Machine-readable JSON output')
  .action(async (key: string | undefined, keyPath: string | undefined, options: { unset?: boolean; json?: boolean }) =>
    (await import('./src/link/commands')).linkKeyCommand(key, keyPath, options));

link
  .command('revoke')
  .description('Remove this machine\'s sshya key from every linked server and stop authorizing it')
  .option('--json', 'Machine-readable JSON output')
  .action(async (options: { json?: boolean }) => (await import('./src/link/commands')).linkRevokeCommand(options));

link
  .command('unset')
  .aliases(['remove'])
  .description('Remove the link; linked connections stay as local entries unless --purge')
  .option('--purge', 'Also delete the connections that came from lazybackup')
  .option('--json', 'Machine-readable JSON output')
  .action(async (options: { purge?: boolean; json?: boolean }) => (await import('./src/link/commands')).linkUnsetCommand(options));

program
  .command('sync')
  .description('Pull servers from the linked lazybackup instance now')
  .option('--json', 'Machine-readable JSON output')
  .action(async (options: { json?: boolean }) => (await import('./src/link/commands')).syncCommand(options));

const skill = program
  .command('skill')
  .description('Install or read the Agent Skill that teaches AI agents to use sshya');

skill
  .command('status', { isDefault: true })
  .description('Show where the skill is installed and whether it is up to date')
  .option('--json', 'Machine-readable JSON output')
  .action(async (options: { json?: boolean }) => (await import('./src/skill/commands')).skillStatusCommand(options));

skill
  .command('install')
  .description('Install or refresh the skill for the agents found on this machine')
  .addOption(new Option('--agent <name>', 'claude (~/.claude/skills), agents (~/.agents/skills: Codex, OpenCode, ...), or all')
    .choices(['claude', 'agents', 'all']))
  .option('--project', 'Install in the current project instead of your home folder')
  .option('--dir <path>', 'Install in another skills folder')
  .option('--json', 'Machine-readable JSON output')
  .action(async options => (await import('./src/skill/commands')).skillInstallCommand(options));

skill
  .command('show')
  .description('Print the skill')
  .action(async () => (await import('./src/skill/commands')).skillShowCommand());

program
  .command('upgrade')
  .aliases(['self-update'])
  .description('Check for a newer sshya release and update sshya itself')
  .option('--check', 'Only report the latest version and update command')
  .option('--yes', 'Run the detected package manager update command')
  .option('--json', 'Machine-readable JSON output')
  .action(async (options: { check?: boolean; yes?: boolean; json?: boolean }) => {
    const { upgradeCommand } = await import('./src/update/command');
    return upgradeCommand(options);
  });

// Internal: the detached auto-sync child. Deliberately hidden and absent from
// AUTO_SYNC_COMMANDS so it never recurses into another preAction sync.
program
  .command('__sync', { hidden: true })
  .description('Internal: refresh linked connections in the background')
  .action(async () => (await import('./src/link/autoSync')).backgroundSyncCommand());

program
  .command('__update-check', { hidden: true })
  .description('Internal: refresh the cached sshya update check')
  .action(async () => (await import('./src/update/notice')).backgroundUpdateCheckCommand());

program
  .command('path')
  .description('Provides instructions to make the CLI globally accessible')
  .action(async () => {
    const { default: chalk } = await import('./src/lib/color');
    console.log(chalk.yellow('To make the ' + chalk.bold('s') + ' command globally accessible:'));
    console.log('\n' + chalk.bold('Option 1: Permanent Installation (Recommended)') + '\n');
    console.log('1. Install the package globally: ' + chalk.cyan('npm install -g sshya'));
    console.log('2. Both ' + chalk.bold('sshya') + ' and ' + chalk.bold('s') + ' are now on your PATH.');
    console.log('\n' + chalk.green('After this step, you can run ' + chalk.bold('s') + ' from any directory.'));

    console.log('\n' + chalk.bold('Option 2: Run without installing') + '\n');
    console.log('Use npx (Node) or bunx (Bun) directly:');
    console.log(chalk.cyan('   npx -y sshya --help'));
    console.log(chalk.cyan('   bunx sshya --help'));
    console.log('\n' + chalk.green('Both commands run the same published package.'));
    process.exit(0);
  });

program
  .command('about')
  .description('About this CLI')
  .action(async () => {
    const { default: chalk } = await import('./src/lib/color');
    console.log(chalk.bold('SSHya CLI'));
    console.log(chalk.gray(`Version ${version}`));
    console.log(chalk.gray('https://github.com/ceneka/sshya'));
    process.exit(0);
  });

// Helpers exported for testing primary dispatch logic
export function normalizeUserArgs(rawArgv: string[]): string[] {
  const looksLikeBunShim = rawArgv[0] === 'bun' && rawArgv[1] === 'run';
  return looksLikeBunShim ? rawArgv.slice(3) : rawArgv;
}


const argvRequestsJson = (argv: string[]): boolean => {
  if (jsonEnabled()) {
    return true;
  }
  for (const token of argv) {
    if (token === '--') {
      return false;
    }
    if (token === '--json') {
      return true;
    }
  }
  return false;
};

const usageCommandFor = (argv: string[]): string => {
  for (const token of argv) {
    if (token === '--') {
      break;
    }
    if (token.startsWith('-')) {
      continue;
    }
    const match = program.commands.find(
      command => command.name() === token || command.aliases().includes(token),
    );
    return match ? `sshya ${token}` : 'sshya';
  }
  return 'sshya';
};

async function runFromProcess() {
  // Clean Bun compile shim arguments (e.g., "bun run index.ts") when running the compiled binary
  const rawArgs = process.argv.slice(2);
  const normalizedArgs = normalizeUserArgs(rawArgs);
  // `run web ls -la`: insert `--` before the remote command so its flags are
  // not parsed as sshya options; existing `--` separators stay untouched.
  const userArgs = insertRunCommandSeparator(
    insertRunCommandSeparator(normalizedArgs, RUN_OPTION_SPECS, RUN_COMMAND_NAMES, ROOT_OPTION_SPECS),
    RUN_MANY_OPTION_SPECS,
    [runManyCommand.name()],
    ROOT_OPTION_SPECS,
  );
  const wantsJson = argvRequestsJson(userArgs);
  commanderErrorsSuppressed = wantsJson;
  // The MCP server owns stdout: leave EPIPE handling to the protocol/server
  // instead of tearing the process down from a stream listener.
  if (userArgs[0] !== 'mcp') {
    installPipeErrorHandlers();
  }
  // Reconstruct argv array expected by commander: [node, script, ...userArgs]
  const argvForCommander: string[] = [process.argv[0] ?? '', process.argv[1] ?? '', ...userArgs];
  try {
    await program.parseAsync(argvForCommander);
  } catch (err) {
    if (err instanceof CommanderError) {
      // Help/version print their text through Commander and "exit" 0.
      if (err.exitCode === 0) {
        process.exitCode = 0;
        return;
      }
      if (wantsJson) {
        printJson(commandErrorPayload(err.message, 'usage', {
          hint: `Run \`${usageCommandFor(userArgs)} --help\``,
        }));
        process.exitCode = 1;
      } else {
        process.exitCode = err.exitCode || 1;
      }
      return;
    }
    // Ctrl+C / Esc at an interactive prompt is a cancellation, not a failure.
    if (isExitPromptError(err)) {
      process.exit(130);
    }
    // A corrupt/busy/read-only store is a user-facing condition, not a crash:
    // print the path and the fix instead of a stack trace.
    if (!isStoreError(err)) {
      throw err;
    }
    const payload = commandErrorPayload(err.message, err.errorKind, { hint: err.hint });
    if (wantsJson) {
      printJson(payload);
    } else {
      const { default: chalk } = await import('./src/lib/color');
      console.error(chalk.red(`sshya: ${err.message}`));
      if (err.hint) {
        console.error(chalk.grey(err.hint));
      }
    }
    process.exitCode = 1;
  }
}

/**
 * True when this module is the process entrypoint.
 *
 * Bun exposes `import.meta.main`, but Node 20 does not, and Bun's bundler
 * rewrites a direct `import.meta.main` read into a Bun-only `require` shim that
 * throws under Node. Read the property dynamically and fall back to comparing
 * `argv[1]` with this module's URL so `dist/index.js` also runs under plain
 * Node. Keeping the Bun check first preserves `bun run index.ts` and future
 * standalone Bun builds.
 */
const isMainModule = (): boolean => {
  // Assign to a variable first: Bun rewrites a direct `import.meta.main` read.
  const meta: ImportMeta & { main?: unknown } = import.meta;
  const main = meta['main'];
  if (typeof main === 'boolean') {
    return main;
  }
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    // Node resolves the entry (following npm bin symlinks) before loading it,
    // so its module URL is already the real path. Only argv[1] needs resolving.
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
};

// Only execute when this module is the entrypoint (prevents side effects during tests)
if (isMainModule()) {
  await runFromProcess();
}
