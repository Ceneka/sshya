import chalk from '../lib/color';
import { spawn } from 'child_process';
import { connectConnectionPrompt } from '../connection/connect';
import { getConnections } from '../database';
import { commandErrorPayload, jsonEnabled, printJson } from '../output';
import { cancelPrompt } from './promptCancel';

const FZF_ARGS = [
    '--with-nth=1,2',
    '--nth=1,2',
    '--delimiter=\t',
];

export async function runFzfLauncher(): Promise<void> {
    const connections = getConnections()
        .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));

    if (connections.length === 0) {
        console.log(chalk.yellow('No connections found. Add one with "sshya add"'));
        process.exit(0);
    }

    const input = connections
        .map((c) => `${c.alias}\t${c.user}@${c.host}`)
        .join('\n');

    const result = await pickAliasWithFzf(input);
    if (result.cancelled) {
        cancelPrompt();
    }
    if (!result.alias) {
        process.exit(0);
    }

    await connectConnectionPrompt(result.alias);
}

interface FzfSelection {
    alias?: string;
    /** fzf exits 130 on Esc/Ctrl+C. */
    cancelled: boolean;
}

function pickAliasWithFzf(input: string): Promise<FzfSelection> {
    return new Promise((resolve) => {
        const child = spawn('fzf', FZF_ARGS, { stdio: ['pipe', 'pipe', 'inherit'] });

        child.on('error', (error: NodeJS.ErrnoException) => {
            const message = error.code === 'ENOENT'
                ? 'fzf is not installed. Use "s" or "sshya connect" instead.'
                : `Failed to start fzf: ${error.message}`;
            if (jsonEnabled()) {
                printJson(commandErrorPayload(message, 'missing_tool', {
                    hint: 'Use `s` or `sshya connect` for the built-in picker.',
                }));
            } else {
                console.error(chalk.red(message));
            }
            process.exit(1);
        });

        let stdout = '';
        child.stdout.on('data', (chunk: Buffer | string) => {
            stdout += chunk.toString();
        });

        child.stdin.on('error', () => {
            // fzf may close stdin early when the user cancels.
        });
        child.stdin.write(input);
        child.stdin.end();

        child.on('close', (code, signal) => {
            if (code === 130 || signal === 'SIGINT') {
                resolve({ cancelled: true });
                return;
            }
            if (code !== 0) {
                resolve({ cancelled: false });
                return;
            }

            const alias = stdout.trim().split('\t')[0];
            resolve({ alias: alias || undefined, cancelled: false });
        });
    });
}
