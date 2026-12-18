import chalk from '../lib/color';
import fs from 'fs';
import { isPromptCancellation, cancelPrompt } from '../helpers/promptCancel';
import { errorMessage, failCommand, jsonEnabled, printJson } from '../output';
import { loadConnectionSchema, type ConnectionInput } from '../schema';
import { applyImport, type ImportOutcome } from './importStore';
import type { ImportStrategy } from './importStore';
import { isStoreError } from '../storeError';

export type { ImportStrategy } from './importStore';

export interface ImportOptions {
    /**
     * How to handle aliases that already exist.
     * `error` (the non-interactive default) refuses to write anything.
     */
    strategy?: ImportStrategy;
    json?: boolean;
}

interface ImportSummary {
    ok: boolean;
    total: number;
    imported: number;
    updated: number;
    skipped: number;
    invalid: number;
    errors: string[];
    error?: string;
    errorKind?: string;
    hint?: string;
}

export const importConnectionsPrompt = async (file: string, options: ImportOptions = {}) => {
    const json = jsonEnabled(options.json);

    const validStrategies: ImportStrategy[] = ['ask', 'skip', 'overwrite', 'error'];
    if (options.strategy !== undefined && !validStrategies.includes(options.strategy)) {
        const message = `Invalid strategy "${options.strategy}". Use ask, skip, overwrite, or error.`;
        failCommand(message, 'invalid_input', json, { hint: 'Use ask, skip, overwrite, or error.' });
        return;
    }

    if (file === '-' && process.stdin.isTTY) {
        const message = 'Refusing to read from an interactive terminal. Pipe JSON into stdin or pass a file path.';
        failCommand(message, 'invalid_input', json, {
            hint: 'Pipe JSON into stdin, e.g. cat connections.json | sshya import - --strategy overwrite.',
        });
        return;
    }

    let input: string | undefined;
    try {
        input = file === '-' ? fs.readFileSync(0, 'utf-8') : fs.readFileSync(file, 'utf-8');
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
            input = undefined;
        } else {
            const message = `Could not read ${file}: ${errorMessage(err)}`;
            failCommand(message, 'io_error', json, { hint: 'Check the file path and permissions.' });
            return;
        }
    }
    if (input === undefined) {
        const message = `File not found: ${file}`;
        failCommand(message, 'io_error', json, { hint: 'Check the file path, or use - to read JSON from stdin.' });
        return;
    }

    let connectionsToImport: unknown;
    try {
        connectionsToImport = JSON.parse(input);
    } catch (err) {
        const message = `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`;
        failCommand(message, 'invalid_input', json, { hint: 'Fix the JSON syntax and retry.' });
        return;
    }

    if (!Array.isArray(connectionsToImport)) {
        const message = 'Invalid file format. Expected a JSON array of connections.';
        failCommand(message, 'invalid_input', json, {
            hint: 'Pass a JSON array of connection objects, e.g. [{"alias":"web","user":"root","host":"example.com"}].',
        });
        return;
    }

    const requestedStrategy: ImportStrategy = options.strategy ?? 'ask';
    // Interactive prompting is impossible without a TTY, so fall back to strict.
    const strategy: ImportStrategy = requestedStrategy === 'ask' && !process.stdin.isTTY
        ? 'error'
        : requestedStrategy;

    const connectionSchema = await loadConnectionSchema();
    const valid: ConnectionInput[] = [];
    const summary: ImportSummary = {
        ok: true,
        total: connectionsToImport.length,
        imported: 0,
        updated: 0,
        skipped: 0,
        invalid: 0,
        errors: [],
    };

    for (const conn of connectionsToImport) {
        const validation = connectionSchema.safeParse(conn);
        if (!validation.success) {
            summary.invalid++;
            summary.errors.push(`Skipping invalid connection object: ${JSON.stringify(conn)}`);
            continue;
        }
        valid.push(validation.data);
    }

    const printSummary = (): void => {
        summary.ok = summary.invalid === 0 && summary.ok;
        if (!summary.ok) {
            summary.error ??= summary.errors[0] ?? 'Import failed.';
            summary.errorKind ??= 'invalid_input';
            summary.hint ??= 'Fix the invalid entries and retry, or use --strategy skip/overwrite.';
        }
        if (json) {
            printJson(summary);
        } else {
            for (const message of summary.errors) {
                console.error(chalk.yellow(message));
            }
            console.log(chalk.green('\nImport complete!'));
            console.log(`- ${summary.imported} new connections added.`);
            console.log(`- ${summary.updated} connections overwritten.`);
            console.log(`- ${summary.skipped} connections skipped.`);
            console.log(`- ${summary.invalid} invalid connections skipped.`);
        }
        process.exitCode = summary.ok ? 0 : 1;
    };

    // Strict mode never writes if any entry is invalid: abort before the store
    // is touched instead of importing the valid subset.
    if (strategy === 'error' && summary.invalid > 0) {
        summary.ok = false;
        printSummary();
        return;
    }

    if (!json) {
        console.log(`Found ${connectionsToImport.length} connections to import.`);
    }

    let outcome: ImportOutcome;
    try {
        outcome = await applyImport(valid, strategy, {
            ask: async alias => {
                const { prompt } = await import('../lib/prompts');
                const answer = await prompt([
                    {
                        type: 'select',
                        name: 'action',
                        message: `Connection with alias "${alias}" already exists. What do you want to do?`,
                        choices: ['Skip', 'Overwrite'],
                    },
                ]);
                return answer.action as 'Skip' | 'Overwrite';
            },
        });
    } catch (err) {
        // Ctrl+C / Esc must exit 130 with a stderr notice, not become an
        // import summary error.
        if (isPromptCancellation(err)) {
            cancelPrompt();
        }
        summary.ok = false;
        summary.errors.push(err instanceof Error ? err.message : String(err));
        if (isStoreError(err)) {
            summary.errorKind = err.errorKind;
            if (err.hint) {
                summary.hint = err.hint;
            }
        }
        printSummary();
        return;
    }

    summary.imported = outcome.imported.length;
    summary.updated = outcome.updated.length;
    summary.skipped = outcome.skipped.length;
    summary.ok = outcome.ok;
    summary.errors.push(...outcome.errors);
    printSummary();
};
