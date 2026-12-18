import chalk from "../lib/color";
import { recordConnectionUsage } from "../database";
import { buildInteractiveSshArgs, buildSshArgs, formatShellCommand } from "./ssh";
import { commandErrorPayload, jsonEnabled, printJson } from "../output";
import { resolveAliasForCommand } from "./selectAlias";

export interface PrintOptions {
  json?: boolean;
}

export async function printConnectionsPrompt(alias?: string, options: PrintOptions = {}) {
  const json = jsonEnabled(options.json);
  if (!alias) {
    const message = 'Alias is required';
    if (json) {
      printJson(commandErrorPayload(message, 'invalid_input', {
        hint: 'Pass an alias: sshya print <alias>',
      }));
    } else {
      console.error(chalk.red(message));
      console.error(chalk.grey('Usage: sshya print <alias> [--json]'));
    }
    process.exit(1);
  }
  const lookup = await resolveAliasForCommand(alias, { json });
  if (!lookup.ok) {
    const message = `Alias not found: ${alias}`;
    if (json) {
      printJson(commandErrorPayload(message, 'alias_not_found', {
        suggestions: lookup.suggestions,
        hint: lookup.hint,
      }));
    } else {
      console.error(chalk.red(message));
      if (lookup.suggestions.length > 0) {
        console.error(chalk.grey(`Did you mean: ${lookup.suggestions.join(', ')}?`));
      }
      if (lookup.hint) {
        console.error(chalk.grey(`Hint: ${lookup.hint}`));
      }
    }
    process.exit(1);
  }
  const connection = lookup.connection;
  // Record usage when connection is accessed via print (used by fzf)
  recordConnectionUsage(connection.alias);

  if (json) {
    const sshArgs = buildSshArgs(connection);
    const interactiveArgs = buildInteractiveSshArgs(connection);
    printJson({
      alias: connection.alias,
      sshArgs,
      sshCommand: formatShellCommand('ssh', sshArgs),
      interactiveSshArgs: interactiveArgs,
      interactiveSshCommand: formatShellCommand('ssh', interactiveArgs),
    });
    return;
  }

  // Complete, shell-quoted command (same as interactiveSshCommand) so it is
  // copy-pasteable and safe inside `eval "$(sshya print web)"`.
  console.log(formatShellCommand('ssh', buildInteractiveSshArgs(connection)));
}
