import chalk from '../lib/color';
import fs from 'fs';
import { getConnections } from '../database';
import { commandErrorPayload, errorMessage, jsonEnabled, printJson } from '../output';

export interface ExportOptions {
    json?: boolean;
}

export const exportConnectionsPrompt = (file: string = 'sshm-export.json', options: ExportOptions = {}) => {
    const json = jsonEnabled(options.json);
    const connections = getConnections();
    const payload = JSON.stringify(connections, null, 2);

    if (file === '-') {
        // Write only the JSON document to stdout so it can be piped. An empty
        // store is still a valid export: `[]` with exit 0.
        process.stdout.write(`${payload}\n`);
        return;
    }

    if (connections.length === 0) {
        if (json) {
            printJson(commandErrorPayload('No connections to export.', 'no_connections', {
                hint: 'Add connections first with `sshya add <alias> <user@host>`.',
            }));
        } else {
            console.error(chalk.yellow('No connections to export.'));
        }
        process.exit(1);
    }

    try {
        fs.writeFileSync(file, payload);
    } catch (err) {
        const message = `Could not write ${file}: ${errorMessage(err)}`;
        if (json) {
            printJson(commandErrorPayload(message, 'io_error', {
                hint: 'Check the destination path and permissions, or choose another file.',
            }));
        } else {
            console.error(chalk.red(message));
        }
        process.exitCode = 1;
        return;
    }

    if (json) {
        printJson({ ok: true, file, count: connections.length });
        return;
    }

    console.log(chalk.green(`Successfully exported ${connections.length} connections to ${file}`));
};
