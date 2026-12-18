import chalk from '../lib/color';
import { resolveAliasForCommand, selectAlias } from '../helpers/selectAlias';
import { buildInteractiveSshArgs, buildSshArgs, formatShellCommand } from '../helpers/ssh';
import { commandErrorPayload, jsonEnabled, printJson } from '../output';

export interface ShowOptions {
  json?: boolean;
}

export async function showConnectionPrompt(alias?: string, options: ShowOptions = {}): Promise<void> {
  const json = jsonEnabled(options.json);

  if (!alias) {
    if (!process.stdin.isTTY) {
      const message = 'Alias is required when stdin is not a TTY.';
      const hint = 'Pass an alias, or run this command in an interactive terminal.';
      if (json) {
        printJson(commandErrorPayload(message, 'invalid_input', { hint }));
      } else {
        console.error(chalk.red(message));
        console.error(chalk.grey('Usage: sshya show <alias> [--json]'));
        console.error(chalk.grey('Pass an alias, or run this command in an interactive terminal.'));
      }
      process.exit(1);
    }
    alias = await selectAlias('Select a connection to show');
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

  const sshArgs = buildSshArgs(connection);
  const interactiveArgs = buildInteractiveSshArgs(connection);
  const payload = {
    connection,
    sshArgs,
    sshCommand: formatShellCommand('ssh', sshArgs),
    interactiveSshArgs: interactiveArgs,
    interactiveSshCommand: formatShellCommand('ssh', interactiveArgs),
  };

  if (json) {
    printJson(payload);
    return;
  }

  const rows: Array<[string, string | undefined]> = [
    ['Alias', connection.alias],
    ['User', connection.user],
    ['Host', connection.host],
    ['Port', connection.port],
    ['Key', connection.key_path],
    ['Remote path', connection.remote_path],
    ['Last used', connection.lastUsed ? new Date(connection.lastUsed).toISOString() : undefined],
    ...(connection.readonly ? [['Readonly', 'yes'] as [string, string]] : []),
    ...(connection.link
      ? [[
          'Link',
          `${connection.link.source}${connection.link.name ? ` (${connection.link.name})` : ''}`,
        ] as [string, string]]
      : []),
  ];

  const width = Math.max(...rows.map(([label]) => label.length));
  for (const [label, value] of rows) {
    console.log(`${chalk.bold(label.padEnd(width))}  ${value ?? chalk.grey('-')}`);
  }

  console.log('\n' + chalk.bold('Run a command:'));
  console.log(chalk.grey(`  sshya run ${connection.alias} -- <command>`));
  console.log(chalk.bold('\nInteractive SSH:'));
  console.log(chalk.grey(`  ${payload.interactiveSshCommand}`));
}
