import chalk from '../lib/color';
import { getConnectionByAlias, upsertConnection, type Connection } from '../database';
import { cancelPrompt, confirmPostSaveTest, isPromptCancellation } from '../helpers/promptCancel';
import { commandErrorPayload, errorKindOf, hintOf, jsonEnabled, printJson } from '../output';
import { InvalidConnectionInputError, loadConnectionSchema } from '../schema';
import { summarizeTestResult, testConnection, type TestResult } from './test';

export interface AddOptions {
  user?: string;
  host?: string;
  port?: string;
  key?: string;
  remotePath?: string;
  /** Replace an existing alias instead of failing. */
  force?: boolean;
  /** Run a connectivity test after saving. */
  test?: boolean;
  json?: boolean;
}

const parseTarget = (target?: string): { user?: string; host?: string } => {
  if (!target) {
    return {};
  }
  const at = target.lastIndexOf('@');
  if (at > 0) {
    return { user: target.slice(0, at), host: target.slice(at + 1) };
  }
  return { host: target };
};

const normalizeAddInput = async (
  alias: string,
  target: string | undefined,
  options: AddOptions,
): Promise<{ alias: string; user: string; host: string; port?: string; key_path?: string; remote_path?: string }> => {
  const parsedTarget = parseTarget(target);
  const connectionSchema = await loadConnectionSchema();
  const parsed = connectionSchema.safeParse({
    alias,
    user: options.user ?? parsedTarget.user ?? 'root',
    host: options.host ?? parsedTarget.host,
    port: options.port,
    key_path: options.key,
    remote_path: options.remotePath,
  });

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

const runPostSaveTest = async (connection: Connection, json: boolean): Promise<TestResult> => {
  const result = await testConnection(connection, { json });
  if (!json) {
    reportTestResult(result);
  }
  return result;
};

export async function addConnectionPrompt(
  alias?: string,
  target?: string,
  options: AddOptions = {},
): Promise<void> {
  const json = jsonEnabled(options.json);
  const parsedTarget = parseTarget(target);
  const canSkipPrompt = Boolean(alias && (options.host ?? parsedTarget.host));

  if (!canSkipPrompt) {
    if (!process.stdin.isTTY) {
      const message = 'Alias and host are required when stdin is not a TTY.';
      if (json) {
        printJson(commandErrorPayload(message, 'invalid_input', {
          hint: 'Pass <alias> <user@host>, or run this command in an interactive terminal.',
        }));
      } else {
        console.error(chalk.red(message));
        console.error(chalk.grey('Usage: sshya add <alias> <user@host> [--port 22] [--key ~/.ssh/id_ed25519] [--json]'));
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
          default: alias,
        },
        {
          type: 'input',
          name: 'user',
          message: 'User:',
          default: options.user ?? parsedTarget.user ?? 'root',
        },
        {
          type: 'input',
          name: 'host',
          message: 'Host/IP:',
          default: options.host ?? parsedTarget.host,
        },
        {
          type: 'input',
          name: 'port',
          message: 'Port (optional):',
          default: options.port,
        },
        {
          type: 'input',
          name: 'key_path',
          message: 'Path to key (optional):',
          default: options.key,
        },
        {
          type: 'input',
          name: 'remote_path',
          message: 'Remote working directory (optional):',
          default: options.remotePath,
        },
      ]);

      alias = (answers.alias as string)?.trim();
      if (!alias) {
        if (json) {
          printJson(commandErrorPayload('Alias is required.', 'invalid_input', {
            hint: 'Enter a non-empty alias or pass it on the command line.',
          }));
        } else {
          console.error(chalk.red('Alias is required.'));
        }
        process.exitCode = 1;
        return;
      }

      const saved = await saveConnection(alias, String(answers.host ?? ''), {
        user: answers.user as string | undefined,
        port: answers.port as string | undefined,
        key: answers.key_path as string | undefined,
        remotePath: answers.remote_path as string | undefined,
        force: options.force,
      }, json);

      if (!saved) {
        return;
      }

      if (await confirmPostSaveTest('Do you want to test the new connection now?')) {
        const result = await runPostSaveTest(saved.connection, json);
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
    const saved = await saveConnection(alias!, target, options, json, json);
    if (!saved) {
      return;
    }

    const result = await testConnection(saved.connection, { json });
    if (json) {
      printJson({
        ok: result.ok,
        saved: true,
        created: saved.created,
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

  await saveConnection(alias!, target, options, json);
}

interface SavedConnection {
  connection: Connection;
  created: boolean;
}

const saveConnection = async (
  alias: string,
  target: string | undefined,
  options: AddOptions,
  json: boolean,
  deferJson = false,
): Promise<SavedConnection | undefined> => {
  try {
    const input = await normalizeAddInput(alias, target, options);
    const existed = Boolean(getConnectionByAlias(input.alias));
    const connection = upsertConnection(input, options.force === true);

    if (json) {
      if (!deferJson) {
        printJson({ ok: true, created: !existed, connection });
      }
    } else {
      console.log(chalk.green(
        existed
          ? `Connection "${connection.alias}" updated successfully`
          : 'Connection added successfully',
      ));
    }

    return { connection, created: !existed };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errorKind = errorKindOf(err) ?? 'unknown';
    const hint = hintOf(err) ?? (errorKind === 'already_exists' ? 'Use --force to replace it' : undefined);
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
