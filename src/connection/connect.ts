import chalk from '../lib/color';
import { spawn } from 'child_process';
import { recordConnectionUsage } from '../database';
import { buildInteractiveSshArgs } from '../helpers/ssh';
import { resolveAliasForCommand, selectAlias } from '../helpers/selectAlias';
import { commandErrorPayload, jsonEnabled, printJson } from '../output';

const resolveSshBinary = (): string => process.env.SSHYA_SSH_BIN?.trim() || 'ssh';

export async function connectConnectionPrompt(alias?: string): Promise<void> {
    if (!alias) {
        alias = await selectAlias('Select a connection to connect');
    }

    // `connect` is interactive by nature: a typo may fuzzy-match when both
    // stdin and stdout are TTYs. JSON mode and pipes stay exact-only.
    const json = jsonEnabled();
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
        process.exit(1);
    }

    const connection = lookup.connection;
    const args = buildInteractiveSshArgs(connection);

    recordConnectionUsage(connection.alias);

    const child = spawn(resolveSshBinary(), args, { stdio: 'inherit' });
    child.on('error', (error) => {
        if (jsonEnabled()) {
            printJson(commandErrorPayload(`Failed to start ssh: ${error.message}`, 'unknown', {
                hint: 'Install OpenSSH client or set SSHYA_SSH_BIN to the ssh binary.',
            }));
        } else {
            console.error(chalk.red(`Failed to start ssh: ${error.message}`));
        }
        process.exit(1);
    });
    child.on('close', (code) => {
        process.exit(code ?? 1);
    });
}
