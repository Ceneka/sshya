import chalk from "../lib/color";
import { fuzzySearch } from "../lib/fuzzy";
import { getConnectionByAlias, getConnections, type Connection } from "../database";
import { commandErrorPayload, jsonEnabled, printJson } from "../output";
import { linkConfigured } from "../link/configured";
import { isPromptCancellation, cancelPrompt } from "./promptCancel";

const getAliasChoices = () => {
    return getConnections()
        .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0))
        .map(c => ({ name: c.alias, value: c.alias }));
};

/**
 * Fuzzy matching uses `src/lib/fuzzy.ts`, a dependency-free port of the
 * Fuse.js 7 scoring sshya used before (keys: ['name'], threshold 0.4), so
 * suggestions and picker ordering are unchanged.
 */
const searchAliasChoices = async (term: string) => {
    const choices = getAliasChoices();
    if (term.trim().length === 0) {
        return choices;
    }

    return fuzzySearch(choices, term, choice => choice.name, { threshold: 0.4 });
};

export const findAliasBySearchTerm = async (term: string): Promise<string | undefined> => {
    return (await searchAliasChoices(term))[0]?.value;
};

/**
 * Top fuzzy candidates for an unknown alias. These are hints only: callers must
 * never execute against them unless an interactive human explicitly chose one.
 */
export const findAliasSuggestions = async (term: string, limit: number = 3): Promise<string[]> => {
    if (term.trim().length === 0) {
        return [];
    }
    return (await searchAliasChoices(term))
        .slice(0, Math.max(0, limit))
        .map(choice => choice.value);
};

export interface AliasResolution {
    ok: true;
    /** Exact alias, or the fuzzy match a human approved in a TTY. */
    alias: string;
    connection: Connection;
    /** True when Fuse resolved a typo instead of an exact alias. */
    fuzzy: boolean;
}

export interface AliasResolutionFailure {
    ok: false;
    /** Top fuzzy candidates so agents can correct the typo themselves. */
    suggestions: string[];
    /** Present when a lazybackup link is configured and a manual refresh may help. */
    hint?: string;
}

export type AliasResolutionResult = AliasResolution | AliasResolutionFailure;

export interface ResolveAliasOptions {
    json?: boolean;
    /** Override TTY detection (tests and interactive-only callers). */
    interactive?: boolean;
}

const ALIAS_MISS_SYNC_TIMEOUT_MS = 3_000;
const ALIAS_MISS_LOCK_TIMEOUT_MS = 1_000;
const ALIAS_MISS_BACKOFF_MS = 30_000;
const ALIAS_MISS_FAILURE_BACKOFF_MS = 60_000;
const SYNC_HINT = 'run `sshya sync` to refresh from lazybackup';

/**
 * One bounded, non-authorizing refresh when a command's alias is missing but a
 * lazybackup link is configured. This covers the gap where a due background
 * sync has not finished yet; it does not bypass the TTL, so typos on a fresh
 * store stay local. Its own 30 s backoff (also after success) stops a run of
 * typos from hitting the network every time. Never throws, so a failure falls
 * through to the original not-found.
 */
export const syncLinkForAliasMiss = async (): Promise<boolean> => {
    try {
        const [{ loadLinkConfig, readLinkState }, { autoSyncDisabled, syncLink }] = await Promise.all([
            import('../link/config'),
            import('../link/sync'),
        ]);
        if (autoSyncDisabled()) {
            return false;
        }
        const config = loadLinkConfig();
        // TTL 0 means auto-sync is off, and that includes this refresh.
        if (!config || !config.ttlSeconds) {
            return false;
        }
        const state = readLinkState();
        const now = Date.now();
        // Synced within the TTL: the alias is really missing, keep it local.
        if (state.lastSyncAt && now - state.lastSyncAt < config.ttlSeconds * 1000) {
            return false;
        }
        if (state.lastAliasMissAt && now - state.lastAliasMissAt < ALIAS_MISS_BACKOFF_MS) {
            return false;
        }
        // lazybackup failed moments ago: don't make every typo wait on it.
        if (state.lastError && state.lastAttemptAt && now - state.lastAttemptAt < ALIAS_MISS_FAILURE_BACKOFF_MS) {
            return false;
        }
        await syncLink({
            config,
            timeoutMs: ALIAS_MISS_SYNC_TIMEOUT_MS,
            // Do not sit behind a background child for the default 15 s: a
            // missing alias is a typo far more often than a new server, and the
            // caller already has a bounded 3 s fetch budget.
            lockTimeoutMs: ALIAS_MISS_LOCK_TIMEOUT_MS,
            authorize: 'off',
            aliasMiss: true,
        });
        return true;
    } catch {
        return false;
    }
};

const hasInteractiveTerminal = (): boolean =>
    Boolean(process.stdin.isTTY && process.stdout.isTTY);

/**
 * Resolve an alias for a command.
 *
 * Exact matches always win. Fuzzy matching is a human convenience and is only
 * allowed when both stdin and stdout are TTYs and JSON output is off (including
 * `SSHYA_JSON`). Agents get a failure with suggestions instead, because a
 * near-match could send the command to a different host.
 */
export const resolveAliasForCommand = async (
    term: string,
    options: ResolveAliasOptions = {},
): Promise<AliasResolutionResult> => {
    const exact = getConnectionByAlias(term);
    if (exact) {
        return { ok: true, alias: exact.alias, connection: exact, fuzzy: false };
    }

    const json = jsonEnabled(options.json);
    const interactive = options.interactive ?? hasInteractiveTerminal();

    // Fuzzy matching is local and instant, so try it before any network work:
    // `s sap` must not wait on lazybackup when "sapie-donweb" is already here.
    const matchedAlias = json || !interactive ? undefined : await findAliasBySearchTerm(term);
    const connection = matchedAlias ? getConnectionByAlias(matchedAlias) : undefined;
    if (!connection) {
        // Real miss: refresh once from lazybackup (when linked) and retry the
        // exact lookup before giving up. syncLinkForAliasMiss never throws.
        if (await syncLinkForAliasMiss()) {
            const refreshed = getConnectionByAlias(term);
            if (refreshed) {
                return { ok: true, alias: refreshed.alias, connection: refreshed, fuzzy: false };
            }
        }
        return {
            ok: false,
            suggestions: await findAliasSuggestions(term),
            // Cheap file/env check: no network. The caller decides how to show it.
            ...(linkConfigured()
                ? { hint: SYNC_HINT }
                : { hint: 'Run `sshya list` to see aliases' }),
        };
    }

    console.error(chalk.grey(`Using alias "${connection.alias}" for "${term}"`));
    return { ok: true, alias: connection.alias, connection, fuzzy: true };
};

/**
 * Prompt user to choose a connection alias using fuzzy search.
 * Aborts the process if user presses ESC or if no connections are available.
 * @param message Prompt message to display
 * @returns selected alias as string
 */
export async function selectAlias(message: string = "Select a connection"): Promise<string> {
    if (!process.stdin.isTTY) {
        const text = 'No alias provided and stdin is not a TTY.';
        const hint = 'Pass an alias, or run this command in an interactive terminal.';
        if (jsonEnabled()) {
            printJson(commandErrorPayload(text, 'invalid_input', { hint }));
        } else {
            console.error(chalk.red(text));
            console.error(chalk.grey(hint));
        }
        process.exit(1);
    }

    if (getConnections().length === 0) {
        console.log(chalk.yellow('No connections found. Add one with "sshya add"'));
        process.exit(0);
    }


    try {
        // Inquirer is a heavy interactive-only dependency; load it only when a
        // human is actually about to be prompted.
        const { prompt } = await import('../lib/prompts');
        const { alias } = await prompt([
            {
                type: 'search',
                name: 'alias',
                message,
                // Fuzzy-search the aliases using Fuse.js as the user types.
                // The signature matches SearchConfig.source in src/lib/prompts.ts:
                //   (term: string | undefined, { signal }) => Promise<ChoiceInput[]>
                source: async (term: unknown) => {
                    // When term is undefined or empty, return the full, recently-used-sorted list.
                    if (typeof term !== 'string' || term.trim().length === 0) {
                        return searchAliasChoices('');
                    }

                    return searchAliasChoices(term);
                },
            },
        ]);
        return alias as string;
    } catch (error) {
        // Ctrl+C / Esc reject with ExitPromptError after the prompt restored
        // the terminal; report on stderr and exit 130.
        if (isPromptCancellation(error)) {
            cancelPrompt();
        }
        throw error;
    }
}
