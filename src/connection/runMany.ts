import { getConnectionByAlias, recordConnectionsUsage } from '../database';
import type { HostKeyChecking } from '../helpers/ssh';
import { findAliasSuggestions } from '../helpers/selectAlias';
import chalk from '../lib/color';
import { failCommand, jsonEnabled, printJson } from '../output';
import { executeSshCommand } from './run';

const CONCURRENCY = 8;

export interface RunManyOptions {
  connectTimeout?: number;
  timeoutMs?: number;
  cwd?: boolean;
  hostKeyChecking?: HostKeyChecking;
  json?: boolean;
}

interface HostResult {
  alias: string;
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  errorKind?: string;
  hint?: string;
  suggestions?: string[];
}

const runHost = async (alias: string, command: string, options: RunManyOptions): Promise<HostResult> => {
  const connection = getConnectionByAlias(alias);
  if (!connection) {
    const suggestions = await findAliasSuggestions(alias);
    return {
      alias,
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: `Alias not found: ${alias}`,
      errorKind: 'alias_not_found',
      hint: suggestions.length > 0 ? `Did you mean: ${suggestions.join(', ')}?` : 'Run `sshya list` to see aliases.',
      ...(suggestions.length > 0 ? { suggestions } : {}),
    };
  }
  const result = await executeSshCommand(connection, command, {
    noStdin: true,
    outputMode: 'headtail',
    forwardSignals: true,
    ...(options.connectTimeout !== undefined ? { connectTimeout: options.connectTimeout } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.hostKeyChecking ? { hostKeyChecking: options.hostKeyChecking } : {}),
  });
  return {
    alias,
    ok: result.ok,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.timedOut ? { timedOut: true } : {}),
    ...(result.errorKind ? { errorKind: result.errorKind } : {}),
    ...(result.hint ? { hint: result.hint } : {}),
  };
};

const printHost = (result: HostResult): void => {
  const status = result.ok
    ? chalk.green('ok')
    : chalk.red(`failed: ${result.errorKind ?? 'remote'}${result.exitCode === null ? '' : `, exit ${result.exitCode}`}`);
  const parts = [`== ${result.alias} (${status})`, result.stdout.trimEnd(), result.stderr.trimEnd()];
  if (result.hint) {
    parts.push(chalk.grey(`Hint: ${result.hint}`));
  }
  console.log(parts.filter(Boolean).join('\n'));
};

/**
 * `sshya run-many a,b,c <command>`: the CLI twin of MCP `run_on_many`. Hosts run in
 * parallel and print in the order given; one failure never stops the others.
 */
export async function runManyCommand(list: string, commandParts: string[], options: RunManyOptions): Promise<void> {
  const json = jsonEnabled(options.json);
  const aliases = [...new Set(list.split(',').map(alias => alias.trim()).filter(Boolean))];
  const command = commandParts.join(' ');
  if (aliases.length === 0 || command.trim().length === 0) {
    failCommand(
      aliases.length === 0 ? 'No aliases provided.' : 'No command provided.',
      'invalid_input',
      json,
      { hint: 'Usage: sshya run-many web,db,cache uptime' },
    );
  }

  const results: HostResult[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, aliases.length) }, async () => {
    for (let index = next++; index < aliases.length; index = next++) {
      results[index] = await runHost(aliases[index]!, command, options);
    }
  }));
  recordConnectionsUsage(results.filter(result => result.errorKind !== 'alias_not_found').map(result => result.alias));

  const succeeded = results.filter(result => result.ok).length;
  if (json) {
    printJson({
      ok: succeeded === results.length,
      summary: { total: results.length, succeeded, failed: results.length - succeeded },
      results,
    });
  } else {
    results.forEach(printHost);
  }
  process.exitCode = succeeded === results.length ? 0 : 1;
}
