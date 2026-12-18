import chalk from '../lib/color';
import type { Connection } from '../database';
import type { SshErrorKind } from '../helpers/errors';
import { resolveAliasForCommand, selectAlias } from '../helpers/selectAlias';
import type { HostKeyChecking } from '../helpers/ssh';
import { clampTimeoutMs } from '../helpers/timer';
import { commandErrorPayload, jsonEnabled, printJson } from '../output';
import { executeSshCommand } from './run';

export interface TestOptions {
  timeoutMs?: number;
  /** Reuse a pooled connection. Defaults to true. */
  reuse?: boolean;
  /** First-contact host key policy. */
  hostKeyChecking?: HostKeyChecking;
  json?: boolean;
}

export interface TestResult {
  alias: string;
  ok: boolean;
  exitCode: number | null;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  reused: boolean;
  errorKind?: SshErrorKind;
  hint?: string;
}

/** Compact test outcome embedded in add/update `--test` JSON payloads. */
export const summarizeTestResult = (result: TestResult): {
  ok: boolean;
  exitCode?: number;
  errorKind?: SshErrorKind;
  hint?: string;
  stderr?: string;
} => ({
  ok: result.ok,
  ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}),
  ...(result.errorKind ? { errorKind: result.errorKind } : {}),
  ...(result.hint ? { hint: result.hint } : {}),
  ...(result.stderr.trim() ? { stderr: result.stderr.trim() } : {}),
});

export const testConnection = async (
  connection: Connection,
  options: TestOptions = {},
): Promise<TestResult> => {
  const timeoutMs = clampTimeoutMs(options.timeoutMs ?? 5000) ?? 5000;
  const result = await executeSshCommand(connection, 'true', {
    batchMode: true,
    tty: false,
    cwd: true,
    connectTimeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
    timeoutMs,
    reuse: options.reuse,
    hostKeyChecking: options.hostKeyChecking,
    maxOutputBytes: 16 * 1024,
  });

  return {
    alias: connection.alias,
    ok: result.ok,
    exitCode: result.exitCode,
    stderr: result.stderr,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    reused: result.reused,
    ...(result.errorKind ? { errorKind: result.errorKind } : {}),
    ...(result.hint ? { hint: result.hint } : {}),
  };
};

export async function testConnectionPrompt(alias?: string, options: TestOptions = {}): Promise<void> {
  const json = jsonEnabled(options.json);

  if (!alias) {
    if (!process.stdin.isTTY) {
      if (json) {
        printJson(commandErrorPayload('Alias is required when stdin is not a TTY.', 'invalid_input', {
          hint: 'Pass an alias, or run this command in an interactive terminal.',
        }));
      } else {
        console.error(chalk.red('Alias is required when stdin is not a TTY.'));
      }
      process.exit(1);
    }
    alias = await selectAlias('Select a connection to test');
  }

  const lookup = await resolveAliasForCommand(alias, { json });

  if (!lookup.ok) {
    if (json) {
      printJson(commandErrorPayload(`Alias not found: ${alias}`, 'alias_not_found', {
        suggestions: lookup.suggestions,
        hint: lookup.hint,
      }));
    } else {
      console.error(chalk.red(`Alias not found: ${alias}`));
      if (lookup.suggestions.length > 0) {
        console.error(chalk.grey(`Did you mean: ${lookup.suggestions.join(', ')}?`));
      }
      if (lookup.hint) {
        console.error(chalk.grey(`Hint: ${lookup.hint}`));
      }
    }
    process.exitCode = 1;
    return;
  }

  const connection = lookup.connection;

  if (!json) {
    console.log(`\nTesting connection to ${chalk.blue(connection.alias)}...`);
  }

  const result = await testConnection(connection, options);

  if (json) {
    printJson(result);
  } else if (result.ok) {
    console.log(chalk.green(`Connection successful!${result.reused ? chalk.grey(' (pooled connection)') : ''}`));
  } else {
    console.error(chalk.red('Connection failed.'));
    if (result.stderr.trim()) {
      console.error(chalk.grey(result.stderr.trim()));
    }
    if (result.hint) {
      console.error(chalk.grey(`Hint: ${result.hint}`));
    }
  }

  process.exitCode = result.ok ? 0 : 1;
}
