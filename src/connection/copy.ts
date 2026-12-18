import chalk from '../lib/color';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { expandHomePath, getConnectionByAlias, recordConnectionUsage, type Connection } from '../database';
import { ByteCapture, defaultMaxOutputBytes } from '../helpers/capture';
import {
    controlSocketPath,
    reuseEnabled,
    stripControlSocketNoise,
} from '../helpers/control';
import { classifySshError, spawnFailure, type SshErrorKind } from '../helpers/errors';
import { acquireWarmSlot, type WarmSlotHandle } from '../helpers/warm';
import { resolveAliasForCommand, selectAlias } from '../helpers/selectAlias';
import { installSignalForwarding } from '../helpers/signals';
import {
    buildSshOptionArgs,
    resolveWarmConnectTimeoutMs,
    type HostKeyChecking,
} from '../helpers/ssh';
import { clampTimeoutMs } from '../helpers/timer';
import { commandErrorPayload, jsonEnabled, printJson } from '../output';

export interface CopyOptions {
    download?: boolean;
    recursive?: boolean;
    preserve?: boolean;
    json?: boolean;
    /** Abort the transfer after this many milliseconds. 0 disables the default. */
    timeoutMs?: number;
    /** Fail instead of prompting for a password. Defaults to true. */
    batchMode?: boolean;
    /** Reuse a pooled ControlMaster connection. Defaults to true. */
    reuse?: boolean;
    /** Cancels waiting for a warming ControlSocket. */
    signal?: AbortSignal;
    /** First-contact host key policy. */
    hostKeyChecking?: HostKeyChecking;
    /**
     * Forward SIGINT/SIGTERM/SIGHUP to the scp process group while it runs.
     * CLI-only: the MCP server must never install these handlers.
     */
    forwardSignals?: boolean;
}

interface NormalizedCopyArgs {
    alias?: string;
    source?: string;
    destination?: string;
}

export interface CopyResult {
    ok: boolean;
    alias: string;
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    remoteMayStillRun?: boolean;
    durationMs: number;
    errorKind?: SshErrorKind;
    hint?: string;
}

const isAbsoluteRemotePath = (value: string): boolean => {
    return value.startsWith('/') || value.startsWith('~/') || value === '~';
};

const resolveRemotePath = (connection: Connection, value: string): string => {
    // Do not trim the caller's operand: spaces are part of the file name. Only
    // the stored connection.remote_path is configuration and may be trimmed.
    const remoteBase = connection.remote_path?.trim();

    if (!remoteBase || isAbsoluteRemotePath(value)) {
        return value;
    }

    return path.posix.join(remoteBase, value);
};

/** `<scp>` is the binary copy actually spawns, so probe that one. */
const scpBinary = (): string => process.env.SSHYA_SCP_BIN?.trim() || 'scp';
const sshBinary = (): string => process.env.SSHYA_SSH_BIN?.trim() || 'ssh';

/**
 * How the resolved scp speaks to the remote side:
 * - `legacy`: the remote path is interpolated into the remote login shell.
 * - `sftp-flag`: SFTP exists behind `-s` (OpenSSH 8.7 through 8.9).
 * - `sftp-default`: SFTP is the default and `-s` may no longer exist (9.0+).
 */
export type ScpProtocol = 'legacy' | 'sftp-flag' | 'sftp-default';

const protocolByBinaries = new Map<string, ScpProtocol>();

const scpOptionCluster = (output: string): string | undefined => {
    return /usage:\s*scp\s*\[([^\]]*)\]/i.exec(output)?.[1];
};

const parseOpenSshVersion = (output: string): [number, number] | undefined => {
    const match = /OpenSSH[_\s](\d+)\.(\d+)/i.exec(output);
    if (!match?.[1] || !match[2]) {
        return undefined;
    }
    return [Number(match[1]), Number(match[2])];
};

const versionAtLeast = (version: [number, number], major: number, minor: number): boolean => {
    return version[0] > major || (version[0] === major && version[1] >= minor);
};

/**
 * Detect the scp protocol once per process. With SFTP the remote path travels
 * over the protocol instead of being interpolated into the remote login shell,
 * so spaces, quotes, `$()` and other metacharacters are literal and cannot
 * execute anything.
 *
 * `scp -s` was added in OpenSSH 8.7 to opt into SFTP, and SFTP became the
 * default in 9.0; `-s` still exists there (and `-O` opts back into the legacy
 * protocol). Probe the exact binary copy will spawn with `-s`: without operands
 * it only prints usage, so the option cluster tells us which client this is.
 * `s` means the client accepts the SFTP opt-in (8.7+); `O` without `s` means a
 * 9.0+ client whose usage line no longer advertises `-s`. When the probe yields
 * no usage line (for example a wrapper or a fake test binary), fall back to
 * `ssh -V` from the same OpenSSH installation to recognize 9.0+. Everything
 * else stays on the legacy protocol.
 */
export const scpProtocol = (): ScpProtocol => {
    const scp = scpBinary();
    const ssh = sshBinary();
    const cacheKey = `${scp}\0${ssh}`;
    const cached = protocolByBinaries.get(cacheKey);
    if (cached !== undefined) {
        return cached;
    }

    let protocol: ScpProtocol = 'legacy';
    let optionCluster: string | undefined;
    let probeRan = false;
    try {
        const probe = spawnSync(scp, ['-s'], {
            encoding: 'utf8',
            timeout: 5_000,
            killSignal: 'SIGKILL',
            windowsHide: true,
        });
        probeRan = probe.error === undefined;
        if (probeRan) {
            optionCluster = scpOptionCluster(`${probe.stderr ?? ''}${probe.stdout ?? ''}`);
            if (probe.status === 0 || optionCluster?.includes('s')) {
                protocol = 'sftp-flag';
            } else if (optionCluster?.includes('O')) {
                protocol = 'sftp-default';
            }
        }
    } catch {
        protocol = 'legacy';
    }

    // Unknown client (no recognizable usage): recognize OpenSSH 9.0+, where
    // SFTP is the default even though -s is already gone.
    if (protocol === 'legacy' && probeRan && optionCluster === undefined) {
        try {
            const versionProbe = spawnSync(ssh, ['-V'], {
                encoding: 'utf8',
                timeout: 5_000,
                killSignal: 'SIGKILL',
                windowsHide: true,
            });
            const version = parseOpenSshVersion(`${versionProbe.stderr ?? ''}${versionProbe.stdout ?? ''}`);
            if (version && versionAtLeast(version, 9, 0)) {
                protocol = 'sftp-default';
            }
        } catch {
            // Keep the conservative legacy fallback.
        }
    }

    protocolByBinaries.set(cacheKey, protocol);
    return protocol;
};

/**
 * SFTP starts in the remote home directory and does not expand `~`. Translate
 * the two forms sshya accepted under the legacy SCP protocol into relative
 * paths (`~/x` -> `x`, `~` -> `.`).
 */
const sftpRemotePath = (value: string): string => {
    if (value === '~') {
        return '.';
    }
    if (value.startsWith('~/')) {
        const rest = value.slice(2);
        return rest.length === 0 ? '.' : rest;
    }
    return value;
};

const formatScpHost = (host: string): string => {
    const value = host.trim();
    // scp's `[user@]host:path` syntax needs brackets around IPv6 addresses.
    if (value.startsWith('[') && value.endsWith(']')) {
        return value;
    }
    return value.includes(':') ? `[${value}]` : value;
};

const buildRemoteSpec = (connection: Connection, remotePath: string, sftp: boolean): string => {
    const resolved = resolveRemotePath(connection, remotePath);
    const target = sftp ? sftpRemotePath(resolved) : resolved;
    return `${connection.user}@${formatScpHost(connection.host)}:${target}`;
};

/**
 * The legacy SCP protocol builds `scp -t <path>` on the remote side, so the
 * remote login shell interprets metacharacters and word-splits spaces. When
 * the client cannot use SFTP, refuse those paths instead of letting the remote
 * shell execute them. `*` and `?` stay allowed because legacy scp treated them
 * as remote globs.
 */
const LEGACY_REMOTE_PATH_UNSAFE = /[\s\x00-\x1f\x7f`$;&|<>(){}[\]'"\\!#]/;

export const legacyRemotePathProblem = (remotePath: string): string | undefined => {
    if (remotePath.startsWith('-')) {
        return `Refusing remote path "${remotePath}": it starts with "-", which the remote scp would parse as an option.`;
    }
    if (LEGACY_REMOTE_PATH_UNSAFE.test(remotePath)) {
        return `Refusing remote path "${remotePath}": the local scp has no SFTP support (OpenSSH 8.7+ uses scp -s; 9.0+ uses SFTP by default), so the path would be interpreted by the remote login shell. Upgrade the local OpenSSH client or rename the remote path to avoid whitespace and shell metacharacters.`;
    }
    return undefined;
};

/**
 * scp decides whether an operand is remote by looking for a colon before any
 * slash (`[user@]host:path`). sshya builds the remote side itself, so a *local*
 * operand with that shape would make scp open an SSH connection to a second
 * host — which turns a read-only "download" into an upload to an arbitrary
 * host. Reject those operands instead of letting scp reinterpret them.
 */
export const looksLikeRemoteCopyOperand = (value: string): boolean => {
    // Windows drive paths are local even though they contain a colon.
    if (process.platform === 'win32' && /^[A-Za-z]:[\\/]/.test(value)) {
        return false;
    }
    const colon = value.indexOf(':');
    if (colon <= 0) {
        return false;
    }
    const slash = value.indexOf('/');
    return slash === -1 || colon < slash;
};

export const copyLocalOperandProblem = (
    value: string,
    role: 'source' | 'destination',
): string | undefined => {
    if (value.startsWith('-')) {
        return `Refusing ${role} "${value}": a local path cannot start with "-" (prefix it with "./" if it is a real file name).`;
    }
    if (looksLikeRemoteCopyOperand(value)) {
        return `Refusing ${role} "${value}": it looks like a remote scp target (host:path). Local paths cannot contain ":" before a "/"; prefix it with "./" to force a local path.`;
    }
    return undefined;
};

export const buildCopyArgs = (
    connection: Connection,
    source: string,
    destination: string,
    options: Pick<CopyOptions, 'download' | 'recursive' | 'preserve' | 'batchMode' | 'reuse' | 'hostKeyChecking'> & {
        /** Force a protocol instead of probing the scp binary. */
        protocol?: ScpProtocol;
    } = {},
): string[] => {
    const args: string[] = [];
    const protocol = options.protocol ?? scpProtocol();
    const sftp = protocol !== 'legacy';
    if (connection.key_path) {
        args.push('-i', expandHomePath(connection.key_path) ?? connection.key_path);
    }
    if (connection.port) {
        args.push('-P', String(connection.port));
    }
    args.push(...buildSshOptionArgs(connection, {
        batchMode: options.batchMode ?? true,
        connectTimeout: 10,
        reuse: options.reuse,
        hostKeyChecking: options.hostKeyChecking,
    }));
    if (options.recursive) {
        args.push('-r');
    }
    if (options.preserve) {
        args.push('-p');
    }
    if (protocol === 'sftp-flag') {
        args.push('-s');
    }

    if (options.download) {
        args.push(buildRemoteSpec(connection, source, sftp), destination);
    } else {
        args.push(source, buildRemoteSpec(connection, destination, sftp));
    }

    return args;
};

/** Non-interactive copies get this safety net unless `--timeout` overrides it. */
export const DEFAULT_COPY_TIMEOUT_MS = 300_000;

/**
 * Resolve the CLI copy timeout. An explicit value always wins (`--timeout 0`
 * disables the timeout). Otherwise JSON mode and non-TTY stdout get a 300 s
 * safety net so an agent cannot hang forever on a stuck scp.
 */
export const resolveCopyTimeoutMs = (
    timeoutMs: number | undefined,
    options: { json?: boolean; stdoutIsTTY?: boolean } = {},
): number | undefined => {
    if (timeoutMs !== undefined) {
        return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : undefined;
    }
    const json = jsonEnabled(options.json);
    const stdoutIsTTY = options.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
    return json || !stdoutIsTTY ? DEFAULT_COPY_TIMEOUT_MS : undefined;
};

const invalidPathResult = (connection: Connection, problem: string): CopyResult => ({
    ok: false,
    alias: connection.alias,
    exitCode: -1,
    stdout: '',
    stderr: `${problem}\n`,
    timedOut: false,
    durationMs: 0,
    errorKind: 'invalid-path',
    hint: problem,
});

export const executeCopy = async (
    connection: Connection,
    source: string,
    destination: string,
    options: CopyOptions = {},
    mode: 'inherit' | 'capture' = 'capture',
): Promise<CopyResult> => {
    const startedAt = Date.now();
    const download = options.download === true;
    const localRole = download ? 'destination' : 'source';
    const localOperand = expandHomePath(download ? destination : source) ?? (download ? destination : source);
    const problem = copyLocalOperandProblem(localOperand, localRole);
    if (problem) {
        return invalidPathResult(connection, problem);
    }

    const protocol = scpProtocol();
    const sftp = protocol !== 'legacy';
    const remoteOperand = download ? source : destination;
    const remotePath = resolveRemotePath(connection, remoteOperand);
    const remoteProblem = sftp ? undefined : legacyRemotePathProblem(remotePath);
    if (remoteProblem) {
        return invalidPathResult(connection, remoteProblem);
    }

    const args = buildCopyArgs(
        connection,
        download ? source : localOperand,
        download ? localOperand : destination,
        {
            ...options,
            batchMode: options.batchMode ?? true,
            reuse: options.reuse ?? true,
            protocol,
        },
    );
    const timeoutMs = clampTimeoutMs(options.timeoutMs);
    const reuse = reuseEnabled(options.reuse ?? true);

    const socketPath = controlSocketPath(connection);
    let warmHandle: WarmSlotHandle | undefined;
    let remainingTimeoutMs = timeoutMs;
    if (reuse && args.includes('ControlMaster=auto')) {
        const slot = await acquireWarmSlot(socketPath, {
            reuse: true,
            connectTimeoutMs: resolveWarmConnectTimeoutMs(10),
            timeoutMs,
            ...(options.signal ? { signal: options.signal } : {}),
        });
        warmHandle = slot.handle;
        const waitedMs = slot.waitedMs;
        const exceededCallTimeout = timeoutMs !== undefined && timeoutMs - waitedMs <= 0;
        if (slot.aborted) {
            warmHandle?.release();
            return {
                ok: false,
                alias: connection.alias,
                exitCode: null,
                stdout: '',
                stderr: '',
                timedOut: false,
                durationMs: Date.now() - startedAt,
                errorKind: 'cancelled',
                hint: 'The transfer was cancelled before it started.',
            };
        }
        if (slot.timedOut || exceededCallTimeout) {
            warmHandle?.release();
            return {
                ok: false,
                alias: connection.alias,
                exitCode: null,
                stdout: '',
                stderr: '',
                timedOut: true,
                remoteMayStillRun: false,
                durationMs: Date.now() - startedAt,
                errorKind: 'timeout',
                hint: `Timed out after ${timeoutMs} ms waiting for the pooled SSH connection to another call's login; the command was not started. Raise \`timeoutMs\` (MCP) or \`--timeout\` (CLI), or pass \`reuse: false\` / \`--no-reuse\`.`,
            };
        }
        remainingTimeoutMs = timeoutMs === undefined ? undefined : Math.max(0, timeoutMs - waitedMs);
    }

    const maxBytes = defaultMaxOutputBytes();
    const stdoutCapture = new ByteCapture({ maxBytes });
    const stderrCapture = new ByteCapture({ maxBytes: Math.min(maxBytes, 16 * 1024) });

    try {
      return await new Promise<CopyResult>((resolve) => {
        const child = spawn(scpBinary(), args, {
            stdio: mode === 'inherit' ? ['inherit', 'inherit', 'pipe'] : ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
        });

        const killChild = (signal: NodeJS.Signals) => {
            if (child.pid === undefined) {
                return;
            }
            try {
                if (process.platform !== 'win32') {
                    process.kill(-child.pid, signal);
                } else {
                    child.kill(signal);
                }
            } catch {
                try {
                    child.kill(signal);
                } catch {
                    // The process already exited.
                }
            }
        };

        let timedOut = false;
        let settled = false;
        let spawnError: string | undefined;

        // scp runs detached so a timeout can kill its whole process group.
        // CLI runs opt in to relaying Ctrl+C/SIGTERM so it cannot outlive
        // sshya; the MCP server must never install process-level handlers.
        const uninstallSignals = options.forwardSignals === true
            ? installSignalForwarding(killChild)
            : undefined;

        child.stdout?.on('data', (chunk: Buffer | string) => {
            stdoutCapture.write(chunk);
        });
        child.stderr?.on('data', (chunk: Buffer | string) => {
            stderrCapture.write(chunk);
            if (mode === 'inherit') {
                process.stderr.write(chunk);
            }
        });

        let killTimer: NodeJS.Timeout | undefined;
        let forceKillTimer: NodeJS.Timeout | undefined;

        if (remainingTimeoutMs) {
            killTimer = setTimeout(() => {
                timedOut = true;
                killChild('SIGTERM');
                forceKillTimer = setTimeout(() => {
                    killChild('SIGKILL');
                    const settleTimer = setTimeout(() => finish(null), 500);
                    settleTimer.unref?.();
                }, 2000);
                forceKillTimer.unref?.();
            }, remainingTimeoutMs);
        }

        const finish = (exitCode: number | null) => {
            if (settled) {
                return;
            }
            settled = true;
            warmHandle?.release();
            if (killTimer) clearTimeout(killTimer);
            if (forceKillTimer) clearTimeout(forceKillTimer);
            uninstallSignals?.();
            const ok = exitCode === 0 && !timedOut;
            const stderr = stripControlSocketNoise(stderrCapture.text(), socketPath);
            const failure = spawnError
                ? spawnFailure(spawnError)
                // scp exits 1 for nearly every failure, including connection
                // refused, DNS, host-key, and auth errors. Passing 0 on success
                // and undefined on failure keeps the shared SSH transport rules
                // eligible (they only run for 255 or null/undefined) instead of
                // hiding them behind scp's exit code.
                : classifySshError(stderr, { timedOut, exitCode: exitCode === 0 ? 0 : undefined, timeoutMs });
            // A silent failure (scp exited non-zero without stderr) leaves
            // classifySshError undefined because the real code was hidden.
            // Build a stable generic failure so the caller still gets an
            // errorKind and hint with the actual exit code.
            const silentFailure = failure === undefined && !ok
                ? {
                    kind: 'unknown' as SshErrorKind,
                    hint: exitCode === null
                        ? 'scp exited without a status or stderr output. Check the connection with `sshya doctor --probe` and retry with a terminal to see scp diagnostics.'
                        : `scp exited with code ${exitCode} without writing to stderr. Check the path, permissions, and free space, or run scp by hand to see its diagnostics.`,
                }
                : undefined;
            const effectiveFailure = failure ?? silentFailure;

            resolve({
                ok,
                alias: connection.alias,
                exitCode,
                stdout: stdoutCapture.text(),
                stderr,
                timedOut,
                durationMs: Date.now() - startedAt,
                ...(effectiveFailure ? { errorKind: effectiveFailure.kind, hint: effectiveFailure.hint } : {}),
            });
        };

        child.on('error', (error: Error) => {
            spawnError = error.message;
            finish(-1);
        });
        child.on('close', (code) => finish(code));
    });
    } finally {
        // Covers a synchronous spawn throw before the child handlers are attached.
        warmHandle?.release();
    }
};

const normalizeCopyArgs = (first?: string, second?: string, third?: string): NormalizedCopyArgs => {
    if (third) {
        return { alias: first, source: second, destination: third };
    }

    if (first && second) {
        const maybeConnection = getConnectionByAlias(first);
        if (maybeConnection) {
            return { alias: first, source: second };
        }

        return { source: first, destination: second };
    }

    return { alias: first, source: second, destination: third };
};

export async function copyConnectionPrompt(
    first?: string,
    second?: string,
    third?: string,
    options: CopyOptions = {},
): Promise<void> {
    const json = jsonEnabled(options.json);
    const { download = false, recursive = false, preserve = false } = options;
    let { alias, source, destination } = normalizeCopyArgs(first, second, third);

    if (!source || !destination) {
        const message = 'Source and destination are required';
        if (json) {
            printJson(commandErrorPayload(message, 'invalid_input', {
                hint: 'Usage: sshya copy [alias] <source> <destination> (use --download for remote to local)',
            }));
        } else {
            console.error(chalk.red(message));
            console.error(chalk.grey('Usage: sshya copy [alias] <source> <destination>'));
            console.error(chalk.grey('       sshya copy --download [alias] <remote-source> <local-destination>'));
        }
        process.exit(1);
    }

    if (!alias) {
        if (!process.stdin.isTTY) {
            const message = 'Alias is required when stdin is not a TTY.';
            if (json) {
                printJson(commandErrorPayload(message, 'invalid_input', {
                    hint: 'Pass an alias, or run this command in an interactive terminal.',
                }));
            } else {
                console.error(chalk.red(message));
                console.error(chalk.grey('Usage: sshya copy [alias] <source> <destination>'));
            }
            process.exit(1);
        }
        alias = await selectAlias(download ? 'Select a connection to copy from' : 'Select a connection to copy to');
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
        process.exit(1);
    }

    const connection = lookup.connection;
    recordConnectionUsage(connection.alias);

    const timeoutMs = resolveCopyTimeoutMs(options.timeoutMs, { json });
    const result = await executeCopy(
        connection,
        source,
        destination,
        {
            download,
            recursive,
            preserve,
            timeoutMs,
            reuse: options.reuse,
            hostKeyChecking: options.hostKeyChecking,
            // The CLI owns the terminal: relay Ctrl+C / SIGTERM to the detached
            // scp client instead of leaving it running.
            forwardSignals: true,
        },
        json ? 'capture' : 'inherit',
    );

    if (json) {
        printJson(result);
    } else if (result.timedOut) {
        console.error(chalk.red(`Transfer timed out after ${timeoutMs}ms`));
        if (result.hint) {
            console.error(chalk.grey(result.hint));
        }
    } else if (!result.ok) {
        console.error(chalk.red(result.exitCode === -1 ? (result.stderr.trim() || 'scp failed.') : `scp exited with code ${result.exitCode}`));
        if (result.hint) {
            console.error(chalk.grey(`Hint: ${result.hint}`));
        }
    }

    process.exitCode = result.timedOut ? 124 : result.exitCode === -1 ? 1 : (result.exitCode ?? 1);
}
