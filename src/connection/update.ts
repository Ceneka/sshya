import chalk from '../lib/color';
import { getConnectionByAlias, updateConnection, type Connection } from '../database';
import { cancelPrompt, confirmPostSaveTest, isPromptCancellation } from '../helpers/promptCancel';
import { resolveAliasForCommand, selectAlias } from '../helpers/selectAlias';
import { commandErrorPayload, errorKindOf, hintOf, jsonEnabled, printJson } from '../output';
import { InvalidConnectionInputError, isValidPortValue, loadConnectionSchema } from '../schema';
import { summarizeTestResult, testConnection, type TestResult } from './test';

export interface UpdateOptions {
  user?: string;
  host?: string;
  port?: string;
  key?: string;
  remotePath?: string;
  newAlias?: string;
  /** Run a connectivity test after saving. */
  test?: boolean;
  json?: boolean;
}

const hasUpdates = (options: UpdateOptions): boolean =>
  options.user !== undefined ||
  options.host !== undefined ||
  options.port !== undefined ||
  options.key !== undefined ||
  options.remotePath !== undefined ||
  options.newAlias !== undefined;

const applyUpdates = async (
  connection: Connection,
  options: UpdateOptions,
): Promise<{ alias: string; user: string; host: string; port?: string; key_path?: string; remote_path?: string }> => {
  // Only validate what the user actually changes. A legacy store can hold an
  // invalid port such as "abc"; that must not make an unrelated `--user` edit
  // fail with a generic port error.
  if (
    options.port === undefined
    && connection.port !== undefined
    && !isValidPortValue(connection.port)
  ) {
    throw new InvalidConnectionInputError(
      `Stored port '${connection.port}' is invalid; pass --port to fix it.`,
    );
  }

  const merged = {
    alias: options.newAlias ?? connection.alias,
    user: options.user ?? connection.user,
    host: options.host ?? connection.host,
    port: options.port !== undefined ? options.port : connection.port,
    key_path: options.key !== undefined ? options.key : connection.key_path,
    remote_path: options.remotePath !== undefined ? options.remotePath : connection.remote_path,
  };

  const connectionSchema = await loadConnectionSchema();
  const parsed = connectionSchema.safeParse(merged);
  if (!parsed.success) {
    throw new InvalidConnectionInputError(parsed.error.issues.map(issue => issue.message).join(', '));
  }

  return {
    alias: parsed.data.alias,
    user: parsed.data.user,
    host: parsed.data.host,
    port: parsed.data.port !== undefined ? String(Number(parsed.data.port)) : undefined,
    key_path: parsed.data.key_path,
    remote_path: parsed.data.remote_path,
  };
};

const reportTestResult = (result: TestResult): void => {
  if (result.ok) {
    console.log(chalk.green('Connection successful!'));
    return;
  }
  console.error(chalk.red('Connection failed.'));
  if (result.stderr.trim()) {
    console.error(chalk.grey(result.stderr.trim()));
  }
  if (result.hint) {
    console.error(chalk.grey(`Hint: ${result.hint}`));
  }
};

const runPostUpdateTest = async (connection: Connection, json: boolean): Promise<TestResult> => {
  const result = await testConnection(connection, { json });
  if (!json) {
    reportTestResult(result);
  }
  return result;
};

export async function updateConnectionPrompt(alias?: string, options: UpdateOptions = {}): Promise<void> {
  const json = jsonEnabled(options.json);

  if (!alias) {
    if (!process.stdin.isTTY) {
      const message = 'Alias is required when stdin is not a TTY.';
      if (json) {
        printJson(commandErrorPayload(message, 'invalid_input', {
          hint: 'Pass an alias, or run this command in an interactive terminal.',
        }));
      } else {
        console.error(chalk.red(message));
        console.error(chalk.grey('Usage: sshya update <alias> [--user u] [--host h] [--port p] [--key path] [--remote-path path] [--new-alias name]'));
      }
      process.exit(1);
    }
    alias = await selectAlias('Select a connection to edit');
  }

  const lookup = await resolveAliasForCommand(alias, { json, interactive: false });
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
  const existing = lookup.connection;

  if (!hasUpdates(options)) {
    if (!process.stdin.isTTY) {
      const message = 'No changes supplied. Pass at least one update flag.';
      if (json) {
        printJson(commandErrorPayload(message, 'invalid_input', {
          hint: 'Pass at least one update flag, e.g. sshya update <alias> --port 2222.',
        }));
      } else {
        console.error(chalk.red(message));
        console.error(chalk.grey('Example: sshya update my-server --port 2222 --json'));
      }
      process.exit(1);
    }

    try {
      const { prompt } = await import('../lib/prompts');
      const answers = await prompt([
        {
          type: 'input',
          name: 'alias',
          message: 'Alias:',
          default: existing.alias,
          validate: (input: string) => {
            const trimmed = input.trim();
            if (!trimmed) {
              return 'Alias cannot be empty';
            }
            if (trimmed !== existing.alias && getConnectionByAlias(trimmed)) {
              return `Connection with alias "${trimmed}" already exists.`;
            }
            return true;
          },
        },
        {
          type: 'input',
          name: 'user',
          message: 'User:',
          default: existing.user,
        },
        {
          type: 'input',
          name: 'host',
          message: 'Host/IP:',
          default: existing.host,
        },
        {
          type: 'input',
          name: 'port',
          message: 'Port (optional):',
          default: existing.port,
        },
        {
          type: 'input',
          name: 'key_path',
          message: 'Path to key (optional):',
          default: existing.key_path,
        },
        {
          type: 'input',
          name: 'remote_path',
          message: 'Remote working directory (optional):',
          default: existing.remote_path,
        },
      ]);

      const saved = await saveUpdate(existing.alias, {
        user: answers.user as string | undefined,
        host: answers.host as string | undefined,
        port: answers.port as string | undefined,
        key: answers.key_path as string | undefined,
        remotePath: answers.remote_path as string | undefined,
        newAlias: answers.alias as string | undefined,
      }, json);

      if (!saved) {
        return;
      }

      if (await confirmPostSaveTest('Do you want to test the updated connection now?')) {
        const result = await runPostUpdateTest(saved.connection, json);
        if (!result.ok) {
          process.exitCode = 1;
        }
      }
    } catch (error) {
      // The prompt restored the terminal before rejecting. Ctrl+C / Esc is a
      // cancellation (stderr + 130), not a command failure.
      if (isPromptCancellation(error)) {
        cancelPrompt();
      }
      throw error;
    }
    return;
  }

  if (options.test) {
    // Defer the success payload until the test finishes so JSON callers see the
    // outcome even though the connection is already saved.
    const saved = await saveUpdate(existing.alias, options, json, json);
    if (!saved) {
      return;
    }

    const result = await testConnection(saved.connection, { json });
    if (json) {
      printJson({
        ok: result.ok,
        saved: true,
        renamed: saved.renamed,
        connection: saved.connection,
        test: summarizeTestResult(result),
      });
    } else {
      reportTestResult(result);
    }
    if (!result.ok) {
      process.exitCode = 1;
    }
    return;
  }

  await saveUpdate(existing.alias, options, json);
}

interface SavedUpdate {
  connection: Connection;
  renamed: boolean;
}

const saveUpdate = async (
  alias: string,
  options: UpdateOptions,
  json: boolean,
  deferJson = false,
): Promise<SavedUpdate | undefined> => {
  try {
    const existing = getConnectionByAlias(alias);
    if (!existing) {
      throw new Error(`Alias not found: ${alias}`);
    }

    const next = await applyUpdates(existing, options);
    updateConnection(
      alias,
      next.user,
      next.host,
      next.key_path ?? '',
      next.port,
      next.remote_path,
      next.alias,
    );

    const connection = getConnectionByAlias(next.alias)!;
    const renamed = next.alias !== alias;
    if (json) {
      if (!deferJson) {
        printJson({ ok: true, connection });
      }
    } else {
      console.log(chalk.green(
        renamed
          ? `Connection updated successfully (renamed to "${next.alias}")`
          : 'Connection updated successfully',
      ));
    }
    return { connection, renamed };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errorKind = errorKindOf(err) ?? 'unknown';
    const hint = hintOf(err) ?? (errorKind === 'already_exists'
      ? 'Choose another --new-alias or update the existing connection.'
      : undefined);
    if (json) {
      printJson(commandErrorPayload(message, errorKind, { hint }));
    } else {
      console.error(chalk.red(message));
      if (hint) {
        console.error(chalk.grey(`Hint: ${hint}`));
      }
    }
    process.exitCode = 1;
    return undefined;
  }
};
