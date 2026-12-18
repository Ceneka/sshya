import chalk from '../lib/color';
import { LinkedConnectionError, removeConnection } from '../database';
import { resolveAliasForCommand, selectAlias } from '../helpers/selectAlias';
import { commandErrorPayload, hintOf, jsonEnabled, printJson } from '../output';

export interface RemoveOptions {
  json?: boolean;
}

export async function removeConnectionPrompt(alias?: string, options: RemoveOptions = {}): Promise<void> {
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
        console.error(chalk.grey('Usage: sshya remove <alias> [--json]'));
      }
      process.exit(1);
    }
    alias = await selectAlias('Select a connection to remove');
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

  try {
    removeConnection(alias);
  } catch (err) {
    if (!(err instanceof LinkedConnectionError)) {
      throw err;
    }
    const payload = commandErrorPayload(err.message, err.errorKind, { hint: hintOf(err) });
    if (json) {
      printJson(payload);
    } else {
      console.error(chalk.red(err.message));
      if (hintOf(err)) {
        console.error(chalk.grey(`Hint: ${hintOf(err)}`));
      }
    }
    process.exitCode = 1;
    return;
  }

  if (json) {
    printJson({ ok: true, removed: existing });
  } else {
    console.log(chalk.green(`Connection "${alias}" removed successfully`));
  }
}
