import { spawn, type ChildProcess } from 'child_process';
import chalk from '../lib/color';
import { getConnections, type Connection } from '../database';
import {
  controlSocketPath,
  controlTarget,
  getControlDir,
  isMultiplexingSupported,
} from '../helpers/control';
import { failCommand, jsonEnabled, printJson } from '../output';

export interface PoolEntry {
  alias: string;
  target: string;
  socket: string;
  alive: boolean;
  pid?: number;
}

export interface PoolStatus {
  supported: boolean;
  dir: string;
  entries: PoolEntry[];
}

const sshBinary = (): string => process.env.SSHYA_SSH_BIN?.trim() || 'ssh';

/** Aliases that share a target share one ControlMaster socket. */
const PROBE_CONCURRENCY = 8;
const PROBE_TIMEOUT_MS = 2000;
const PROBE_OUTPUT_LIMIT = 16 * 1024;

interface ControlProbeResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface SocketGroup {
  socket: string;
  target: string;
  aliases: string[];
}

/**
 * Run one `ssh -O check|exit` probe with a hard timeout.
 *
 * The old code used one blocking `spawnSync` per alias (3 s check, 5 s exit),
 * so a single wedged master made `pool list` pay that timeout once per alias.
 */
const runControlProbe = (args: string[], timeoutMs: number): Promise<ControlProbeResult> => {
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      child = spawn(sshBinary(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ status: null, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const append = (current: string, chunk: Buffer | string): string =>
      current.length >= PROBE_OUTPUT_LIMIT ? current : current + chunk.toString();

    const finish = (status: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
      // A probe can leave a grandchild (or a script wrapper) holding the pipe
      // write ends. Destroy our read ends and unref the child so the CLI can
      // exit as soon as the timeout resolves instead of waiting for them.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      finish(null);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = append(stderr, chunk);
    });
    child.on('error', (error: Error) => {
      stderr = stderr || error.message;
      finish(null);
    });
    child.on('close', (code: number | null) => finish(code));
  });
};

const groupBySocket = (connections: Connection[]): SocketGroup[] => {
  const groups = new Map<string, SocketGroup>();

  for (const connection of connections) {
    const socket = controlSocketPath(connection);
    const existing = groups.get(socket);
    if (existing) {
      existing.aliases.push(connection.alias);
      continue;
    }
    groups.set(socket, {
      socket,
      target: controlTarget(connection),
      aliases: [connection.alias],
    });
  }

  return [...groups.values()];
};

const mapLimit = async <T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const run = async (): Promise<void> => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) {
        return;
      }
      results[index] = await worker(items[index]!);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
};

interface SocketState {
  alive: boolean;
  pid?: number;
}

const inspectSocket = async (group: SocketGroup): Promise<SocketState> => {
  const result = await runControlProbe(
    ['-S', group.socket, '-O', 'check', group.target],
    PROBE_TIMEOUT_MS,
  );

  const output = `${result.stderr}${result.stdout}`;
  const pidMatch = /pid=(\d+)/.exec(output);

  return {
    alive: result.status === 0,
    ...(pidMatch?.[1] ? { pid: Number(pidMatch[1]) } : {}),
  };
};

export const poolStatus = async (): Promise<PoolStatus> => {
  const connections = getConnections();
  const groups = groupBySocket(connections);
  const states = await mapLimit(groups, PROBE_CONCURRENCY, inspectSocket);
  const stateBySocket = new Map(groups.map((group, index) => [group.socket, states[index]!]));

  return {
    supported: isMultiplexingSupported(),
    dir: getControlDir(),
    entries: connections.map((connection): PoolEntry => {
      const socket = controlSocketPath(connection);
      const state = stateBySocket.get(socket) ?? { alive: false };
      return {
        alias: connection.alias,
        target: controlTarget(connection),
        socket,
        alive: state.alive,
        ...(state.pid ? { pid: state.pid } : {}),
      };
    }),
  };
};

export interface PoolCloseResult {
  alias: string;
  closed: boolean;
  message: string;
}

/**
 * Close every requested alias, probing each distinct socket only once and
 * replicating the result to the aliases that share it.
 */
export const poolClose = async (aliases: string[]): Promise<PoolCloseResult[]> => {
  const byAlias = new Map(getConnections().map(connection => [connection.alias, connection]));
  const results = new Map<string, { closed: boolean; message: string }>();
  const groups = new Map<string, SocketGroup>();

  for (const alias of aliases) {
    const connection = byAlias.get(alias);
    if (!connection) {
      results.set(alias, { closed: false, message: `Alias not found: ${alias}` });
      continue;
    }

    const socket = controlSocketPath(connection);
    const existing = groups.get(socket);
    if (existing) {
      existing.aliases.push(alias);
      continue;
    }
    groups.set(socket, {
      socket,
      target: controlTarget(connection),
      aliases: [alias],
    });
  }

  const groupList = [...groups.values()];
  const closedGroups = await mapLimit(groupList, PROBE_CONCURRENCY, async group => {
    const result = await runControlProbe(
      ['-S', group.socket, '-O', 'exit', group.target],
      PROBE_TIMEOUT_MS,
    );
    const message = `${result.stderr}${result.stdout}`.trim();
    return {
      closed: result.status === 0,
      message: message || (result.status === 0 ? 'Exit request sent.' : 'No pooled connection.'),
    };
  });

  groupList.forEach((group, index) => {
    const outcome = closedGroups[index]!;
    for (const alias of group.aliases) {
      results.set(alias, outcome);
    }
  });

  return aliases.map(alias => ({ alias, ...results.get(alias)! }));
};

export interface PoolCommandOptions {
  json?: boolean;
  all?: boolean;
}

export async function poolCommand(
  action: string | undefined,
  alias: string | undefined,
  options: PoolCommandOptions = {},
): Promise<void> {
  const json = jsonEnabled(options.json);
  const normalizedAction = (action ?? 'list').toLowerCase();

  if (normalizedAction === 'list' || normalizedAction === 'status') {
    const status = await poolStatus();
    if (json) {
      printJson(status);
      return;
    }

    if (!status.supported) {
      console.log(chalk.yellow('Connection pooling is not supported on this platform.'));
      return;
    }

    const active = status.entries.filter(entry => entry.alive);
    if (status.entries.length === 0) {
      console.log(chalk.yellow('No connections configured. Add one with "sshya add".'));
      return;
    }

    console.log(chalk.bold(`Control sockets: ${status.dir}`));
    for (const entry of status.entries) {
      const state = entry.alive ? chalk.green('active') : chalk.grey('idle');
      const pid = entry.pid ? chalk.grey(` pid=${entry.pid}`) : '';
      console.log(`${entry.alias.padEnd(24)} ${state}${pid}`);
    }
    console.log(chalk.grey(`${active.length} active of ${status.entries.length}`));
    return;
  }

  if (normalizedAction === 'close' || normalizedAction === 'stop') {
    const aliases = options.all
      ? getConnections().map(connection => connection.alias)
      : alias
        ? [alias]
        : [];

    if (aliases.length === 0) {
      if (!options.all) {
        failCommand('Specify an alias, or pass --all.', 'invalid_input', json, {
          hint: 'Usage: sshya pool close <alias> | --all',
        });
      }

      if (json) {
        printJson({ ok: true, results: [] });
      } else {
        console.log(chalk.yellow('No connections configured.'));
      }
      return;
    }

    const results = await poolClose(aliases);
    const ok = results.every(result => result.closed || !result.message.startsWith('Alias not found'));

    if (json) {
      const missing = results.find(result => !result.closed && result.message.startsWith('Alias not found'));
      printJson({
        ok,
        results,
        ...(missing
          ? {
              error: missing.message,
              errorKind: 'alias_not_found',
              hint: 'Run `sshya list` to see aliases.',
            }
          : {}),
      });
    } else {
      for (const result of results) {
        const label = result.closed ? chalk.green('closed') : chalk.grey('not pooled');
        console.log(`${result.alias}: ${label}${result.closed ? '' : chalk.grey(` (${result.message})`)}`);
      }
    }

    process.exitCode = ok ? 0 : 1;
    return;
  }

  if (json) {
    printJson({
      ok: false,
      error: `Unknown pool action: ${action}`,
      errorKind: 'invalid_input',
      hint: 'Usage: sshya pool [list|close] [alias] [--all]',
    });
  } else {
    console.error(chalk.red(`Unknown pool action: ${action}`));
    console.error(chalk.grey('Usage: sshya pool [list|close] [alias] [--all]'));
  }
  process.exitCode = 1;
}
