import { spawn, type StdioOptions } from 'child_process';
import fs from 'fs';
import path from 'path';
import chalk from '../lib/color';
import { recordConnectionUsage, type Connection } from '../database';
import { ByteCapture, defaultMaxOutputBytes, type CaptureMode } from '../helpers/capture';
import {
  controlSocketPath,
  controlSocketStat,
  reuseEnabled,
  stripControlSocketNoise,
} from '../helpers/control';
import { acquireWarmSlot, type WarmSlotHandle } from '../helpers/warm';
import { classifySshError, spawnFailure, type SshErrorKind } from '../helpers/errors';
import { installSignalForwarding } from '../helpers/signals';
import { resolveAliasForCommand, selectAlias } from '../helpers/selectAlias';
import {
  buildRemoteCommandLine,
  buildSshArgs,
  resolveWarmConnectTimeoutMs,
  type HostKeyChecking,
} from '../helpers/ssh';
import {
  SecretError,
  encodeSecretsHeader,
  loadCliSecrets,
  redactSecrets,
  secretTtyError,
  type SecretValue,
} from '../helpers/secrets';
import { createOutputSpill, spillPaths } from '../helpers/spill';
import { clampTimeoutMs } from '../helpers/timer';
import { createExitMark, ExitMarkFilter, startsBackgroundJob, withExitMark } from '../helpers/exitMark';
import { commandErrorPayload, jsonEnabled, printJson } from '../output';

export type OutputMode = 'inherit' | 'capture';

export interface RunOptions {
  /** Allocate a remote TTY. Off by default so commands are script-friendly. */
  tty?: boolean;
  /** Fail instead of prompting for a password. Defaults to true. */
  batchMode?: boolean;
  /** SSH ConnectTimeout in seconds. */
  connectTimeout?: number;
  /** `cd` into the connection's remote_path before running. Defaults to true. */
  cwd?: boolean;
  /** Abort the command after this many milliseconds. */
  timeoutMs?: number;
  /** Cancels waiting for a warming ControlSocket (and any future cancellation hooks). */
  signal?: AbortSignal;
  /** Reuse a pooled ControlMaster connection. Defaults to true. */
  reuse?: boolean;
  /** First-contact host key policy. */
  hostKeyChecking?: HostKeyChecking;
  /** Cap captured stdout bytes. Defaults to 16 KiB (SSHYA_MAX_OUTPUT). */
  maxOutputBytes?: number;
  /** Cap captured stderr bytes. Defaults to min(maxOutputBytes, 16 KiB). */
  stderrMaxOutputBytes?: number;
  /** Keep the start, the end, or both ends of a truncated stream (default head). */
  outputMode?: CaptureMode;
  /**
   * Keep the exact stdout bytes on the result (`stdoutBuffer`). MCP file tools
   * need byte-exact reads to reject non-UTF-8 content; ordinary CLI/MCP callers
   * do not pay for this buffer.
   */
  captureStdoutBytes?: boolean;
  /**
   * Save the full stream locally when the capture truncates it and return an
   * `outputId` (default false). Opt-in for callers that surface the id (CLI
   * `run --json`, MCP `run_command`/`run_on_many`, `grep_remote`). Runs with
   * secrets never create a spill.
   */
  spill?: boolean;
  /** Bytes to send to the remote command's stdin. */
  stdin?: string | Buffer;
  /** Stream this readable into the remote command's stdin (CLI pipe mode). */
  stdinStream?: NodeJS.ReadableStream;
  /** Force stdin to be ignored, even when a stream is available. */
  noStdin?: boolean;
  /** Secrets exported as remote env vars via a length-prefixed stdin preamble. */
  secrets?: readonly SecretValue[];
  /**
   * Forward SIGINT/SIGTERM/SIGHUP from this process to the ssh client's
   * process group while it runs. CLI-only: the MCP server must never install
   * these handlers (or exit the process on a signal).
   */
  forwardSignals?: boolean;
  json?: boolean;
}

export interface RunPromptOptions extends RunOptions {
  /** CLI `--secret-file NAME=PATH` specs (repeatable). */
  secretFiles?: readonly string[];
  /** CLI `--secret-env NAME[=LOCALVAR]` specs (repeatable). */
  secretEnvs?: readonly string[];
}

export interface RunResult {
  ok: boolean;
  alias: string;
  command: string;
  remoteCommand: string;
  target: string;
  cwd?: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /**
   * Exact stdout bytes, only present when `captureStdoutBytes` was requested.
   * It is never part of the compact MCP/CLI payloads.
   */
  stdoutBuffer?: Buffer;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutLines: number;
  stderrLines: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  /** Capture mode that produced a truncation marker; absent when nothing was cut. */
  truncation?: CaptureMode;
  timedOut: boolean;
  /** True on timeout: only local waiting stopped; the remote command may still run. */
  remoteMayStillRun?: boolean;
  /** True when the command ended but a job it left running still held the output. */
  backgroundJob?: boolean;
  durationMs: number;
  /** Effective timeout in milliseconds; null when no timeout was set. */
  timeoutMs: number | null;
  /** True when the call attached to an already-running ControlMaster. */
  reused: boolean;
  /** True when secret values were replaced in captured stdout/stderr. */
  secretsRedacted?: boolean;
  /** Saved full output id for a truncated capture (see read_output / `sshya output`). */
  outputId?: string;
  /** True when the spilled copy stopped at the SSHYA_SPILL_MAX cap. */
  spillTruncated?: boolean;
  errorKind?: SshErrorKind;
  hint?: string;
}

/** Non-interactive CLI calls get this safety net unless `--timeout` overrides it. */
export const DEFAULT_RUN_TIMEOUT_MS = 120_000;

/**
 * Resolve the CLI `run` timeout.
 *
 * An explicit `--timeout <seconds>` always wins (`--timeout 0` disables the
 * timeout). Otherwise JSON mode and non-TTY stdout get a 120 s safety net so an
 * agent cannot hang forever on a stuck remote command.
 */
export const resolveRunTimeoutMs = (
  timeoutSeconds: string | undefined,
  options: { json?: boolean; stdoutIsTTY?: boolean } = {},
): number | undefined => {
  if (timeoutSeconds !== undefined) {
    const seconds = Number(timeoutSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return undefined;
    }
    return Math.round(seconds * 1000);
  }

  const json = jsonEnabled(options.json);
  const stdoutIsTTY = options.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
  return json || !stdoutIsTTY ? DEFAULT_RUN_TIMEOUT_MS : undefined;
};

const STDERR_CAPTURE_LIMIT = 16 * 1024;

/**
 * `close` is emitted only after every stdio stream is closed. With
 * ControlMaster=auto the master forked by the first client can inherit that
 * client's stdout/stderr and keep them open while the remote channel lives, so
 * a killed client may emit `exit` but never `close`. After `exit` we wait this
 * long for buffered output, then drop our pipe ends and settle anyway.
 */
const STDIO_DRAIN_MS = 100;

/** Grace between SIGTERM and SIGKILL when a timed-out client ignores SIGTERM. */
const SIGTERM_GRACE_MS = 500;

/** Last-resort settle delay after SIGKILL if the child never emits `exit`. */
const KILL_SETTLE_MS = 500;

/** Silence, after the main remote shell exits, before leaving a background job behind. */
const BACKGROUND_QUIET_MS = 2_000;

const BACKGROUND_JOB_HINT = 'The command finished and left a background job running; later output from that job is not captured. Use `wait` if you need it.';

const resolveSshBinary = (): string => process.env.SSHYA_SSH_BIN?.trim() || 'ssh';

/**
 * Run a command over SSH. Capture mode pipes stdout/stderr for JSON/MCP callers;
 * inherit mode streams straight to the terminal.
 */
export const executeSshCommand = async (
  connection: Connection,
  command: string,
  options: RunOptions = {},
  mode: OutputMode = 'capture',
): Promise<RunResult> => {
  const startedAt = Date.now();
  const secrets = options.secrets ?? [];
  if (secrets.length > 0 && options.tty === true) {
    throw secretTtyError();
  }
  const secretHeader = secrets.length > 0 ? encodeSecretsHeader(secrets) : undefined;
  const maxOutputBytes = options.maxOutputBytes ?? defaultMaxOutputBytes();
  const stderrMaxOutputBytes = Math.min(
    options.stderrMaxOutputBytes ?? maxOutputBytes,
    STDERR_CAPTURE_LIMIT,
  );
  const outputMode = options.outputMode ?? 'head';
  const batchMode = options.batchMode ?? true;
  const reuse = reuseEnabled(options.reuse);
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const connectTimeoutSeconds = options.connectTimeout ?? 10;
  const socketPath = controlSocketPath(connection);

  const args = buildSshArgs(connection, {
    tty: options.tty,
    batchMode,
    connectTimeout: connectTimeoutSeconds,
    reuse,
    hostKeyChecking: options.hostKeyChecking,
  });

  const remoteCommand = buildRemoteCommandLine(connection, command, { cwd: options.cwd, secrets });
  // An inline stdin script (`bash -s`) can start the background job too.
  const exitMark = options.tty !== true && remoteCommand
    && (startsBackgroundJob(command) || (options.stdin !== undefined && startsBackgroundJob(options.stdin.toString())))
    ? createExitMark()
    : undefined;
  if (remoteCommand) {
    args.push(exitMark ? withExitMark(remoteCommand, exitMark) : remoteCommand);
  }

  // Spill is opt-in and disabled when secrets are present: a saved copy could
  // hold the secret value in a prefix that straddles SSHYA_SPILL_MAX.
  const outputSpill = mode === 'capture' && options.spill === true && secrets.length === 0
    ? createOutputSpill(connection.alias)
    : undefined;
  const stdoutCapture = mode === 'capture'
    ? new ByteCapture({
      maxBytes: maxOutputBytes,
      mode: outputMode,
      ...(outputSpill ? { spill: outputSpill.stream('stdout') } : {}),
    })
    : undefined;
  const stdoutChunks: Buffer[] = [];
  let stdoutBuffered = 0;
  const keepStdoutBytes = options.captureStdoutBytes === true && mode === 'capture';
  const stderrCapture = new ByteCapture({
    maxBytes: stderrMaxOutputBytes,
    mode: outputMode,
    ...(outputSpill ? { spill: outputSpill.stream('stderr') } : {}),
  });

  // `--no-stdin` wins over the user's stdin. Secrets still need a pipe so
  // their length-prefixed header can be written before the command runs;
  // otherwise inline bytes and a readable stream both need a pipe and
  // interactive mode inherits the terminal.
  const noStdin = options.noStdin === true;
  const hasInlineStdin = !noStdin && options.stdin !== undefined;
  const hasStdinStream = !noStdin && options.stdinStream !== undefined;
  const hasSecrets = secretHeader !== undefined;
  const stdinMode = hasSecrets || hasInlineStdin || hasStdinStream
    ? 'pipe'
    : mode === 'inherit' ? 'inherit' : 'ignore';
  // The exit mark has to be filtered out, so stdout cannot go straight to ours.
  const stdio: StdioOptions = mode === 'inherit' && !exitMark
    ? [stdinMode, 'inherit', 'pipe']
    : [stdinMode, 'pipe', 'pipe'];

  let warmHandle: WarmSlotHandle | undefined;
  let remainingTimeoutMs = timeoutMs;
  if (reuse && args.includes('ControlMaster=auto')) {
    const slot = await acquireWarmSlot(socketPath, {
      reuse: true,
      connectTimeoutMs: resolveWarmConnectTimeoutMs(options.connectTimeout),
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
        command,
        remoteCommand,
        target: `${connection.user}@${connection.host}:${connection.port ?? '22'}`,
        cwd: options.cwd !== false ? connection.remote_path : undefined,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        ...(keepStdoutBytes ? { stdoutBuffer: Buffer.alloc(0) } : {}),
        stdoutBytes: 0,
        stderrBytes: 0,
        stdoutLines: 0,
        stderrLines: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        timeoutMs: timeoutMs ?? null,
        reused: false,
        errorKind: 'cancelled',
        hint: 'The command was cancelled before it started.',
      };
    }
    if (slot.timedOut || exceededCallTimeout) {
      warmHandle?.release();
      const stderr = `[sshya] timed out after ${timeoutMs} ms\n`;
      return {
        ok: false,
        alias: connection.alias,
        command,
        remoteCommand,
        target: `${connection.user}@${connection.host}:${connection.port ?? '22'}`,
        cwd: options.cwd !== false ? connection.remote_path : undefined,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr,
        ...(keepStdoutBytes ? { stdoutBuffer: Buffer.alloc(0) } : {}),
        stdoutBytes: 0,
        stderrBytes: Buffer.byteLength(stderr),
        stdoutLines: 0,
        stderrLines: 1,
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: true,
        remoteMayStillRun: false,
        durationMs: Date.now() - startedAt,
        timeoutMs: timeoutMs ?? null,
        reused: false,
        errorKind: 'timeout',
        hint: `Timed out after ${timeoutMs} ms waiting for the pooled SSH connection to another call's login; the command was not started. Raise \`timeoutMs\` (MCP) or \`--timeout\` (CLI), or pass \`reuse: false\` / \`--no-reuse\`.`,
      };
    }
    remainingTimeoutMs = timeoutMs === undefined ? undefined : Math.max(0, timeoutMs - waitedMs);
  }

  // Capture the socket stat after the warm gate: a follower that waited for the
  // leader's socket sees it before spawning, so it reports `reused: true`,
  // while the leader still sees no socket and creates the master.
  const socketBefore = reuse ? controlSocketStat(connection) : undefined;

  try {
    return await new Promise<RunResult>((resolve) => {
    const child = spawn(resolveSshBinary(), args, {
      stdio,
      // Put ssh in its own process group so a timeout also kills helpers it
      // spawned (ssh ProxyCommand, a remote shell wrapper, etc.).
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
    let drainTimer: NodeJS.Timeout | undefined;
    const uninstallSignals = options.forwardSignals === true
      ? installSignalForwarding(killChild)
      : undefined;

    const stdoutFilter = exitMark ? new ExitMarkFilter(exitMark) : undefined;
    const stderrFilter = exitMark ? new ExitMarkFilter(exitMark) : undefined;
    let backgroundTimer: NodeJS.Timeout | undefined;
    let backgroundJob = false;

    /** Once the main shell is gone, wait only while a leftover job still writes. */
    const watchBackgroundJob = (): void => {
      drainTimer?.refresh();
      const code = stdoutFilter?.exitCode;
      if (settled || code === undefined || stderrFilter?.exitCode === undefined) {
        return;
      }
      if (backgroundTimer) {
        backgroundTimer.refresh();
        return;
      }
      backgroundTimer = setTimeout(() => {
        backgroundJob = true;
        finish(code, null);
        killChild('SIGTERM');
        child.unref();
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) killChild('SIGKILL');
        }, SIGTERM_GRACE_MS).unref?.();
      }, BACKGROUND_QUIET_MS);
    };

    const onStdout = (chunk: Buffer): void => {
      stdoutCapture?.write(chunk);
      if (mode === 'inherit') {
        process.stdout.write(chunk);
      }
      if (keepStdoutBytes && stdoutBuffered < maxOutputBytes) {
        const take = Math.min(chunk.length, maxOutputBytes - stdoutBuffered);
        stdoutChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
        stdoutBuffered += take;
      }
    };
    const onStderr = (chunk: Buffer): void => {
      stderrCapture.write(chunk);
      if (mode === 'inherit') {
        process.stderr.write(chunk);
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      onStdout(stdoutFilter ? stdoutFilter.push(chunk) : chunk);
      if (exitMark) watchBackgroundJob();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      onStderr(stderrFilter ? stderrFilter.push(chunk) : chunk);
      if (exitMark) watchBackgroundJob();
    });

    let activeStdinStream: NodeJS.ReadableStream | undefined;

    if (hasSecrets || hasInlineStdin || hasStdinStream) {
      const childStdin = child.stdin;
      if (childStdin) {
        // The remote command can exit before it reads the payload (permission
        // denied, early failure). Writing the rest then raises EPIPE; swallow it
        // instead of crashing the CLI/MCP process with an unhandled 'error'.
        childStdin.on('error', () => {
          activeStdinStream?.unpipe();
        });
        if (secretHeader) {
          childStdin.write(secretHeader);
        }
        if (hasInlineStdin) {
          childStdin.end(options.stdin);
        } else if (hasStdinStream && options.stdinStream) {
          activeStdinStream = options.stdinStream;
          activeStdinStream.pipe(childStdin);
        } else {
          childStdin.end();
        }
      }
    }

    let killTimer: NodeJS.Timeout | undefined;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let settleTimer: NodeJS.Timeout | undefined;

    if (remainingTimeoutMs) {
      killTimer = setTimeout(() => {
        timedOut = true;
        killChild('SIGTERM');
        forceKillTimer = setTimeout(() => {
          killChild('SIGKILL');
          // Guarantee progress even if a helper escaped the process group and
          // keeps the stdio pipes open (and `exit` never arrives).
          settleTimer = setTimeout(() => finish(null, 'SIGKILL'), KILL_SETTLE_MS);
          settleTimer.unref?.();
        }, SIGTERM_GRACE_MS);
        forceKillTimer.unref?.();
      }, remainingTimeoutMs);
    }

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      warmHandle?.release();
      if (killTimer) clearTimeout(killTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (settleTimer) clearTimeout(settleTimer);
      if (drainTimer) clearTimeout(drainTimer);
      if (backgroundTimer) clearTimeout(backgroundTimer);
      uninstallSignals?.();

      // Drop our ends of the pipes. A ControlMaster that outlived the client
      // can hold the write ends open forever, and an open read handle keeps
      // the CLI (or MCP server) event loop alive.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();

      if (activeStdinStream) {
        activeStdinStream.unpipe();
        if (activeStdinStream === process.stdin) {
          // Stop reading fd 0 so the CLI can exit even if the caller (often an
          // agent harness) keeps the other end of the pipe open forever.
          process.stdin.pause();
        }
        activeStdinStream = undefined;
      }

      const heldStdout = stdoutFilter?.flush();
      if (heldStdout?.length) onStdout(heldStdout);
      const heldStderr = stderrFilter?.flush();
      if (heldStderr?.length) onStderr(heldStderr);

      if (timedOut) {
        stderrCapture.write(`[sshya] timed out after ${timeoutMs} ms\n`);
      }

      const stdoutBytes = stdoutCapture?.totalBytes ?? 0;
      const stderrBytes = stderrCapture.totalBytes;
      const stdoutLines = stdoutCapture?.lineCount ?? 0;
      const stderrLines = stderrCapture.lineCount;
      // Finalize (close, write meta) before rendering markers so the
      // outputId in a marker only appears when that stream's copy is readable.
      const spillSummary = outputSpill?.finish({
        exitCode,
        stdoutBytes,
        stderrBytes,
        stdoutLines,
        stderrLines,
      }) ?? {};
      const rawStdout = stdoutCapture?.text() ?? '';
      const rawStderr = stripControlSocketNoise(stderrCapture.text(), socketPath);
      const stdoutTruncated = stdoutCapture?.truncated ?? false;
      const stderrTruncated = stderrCapture.truncated;
      const ok = exitCode === 0 && !timedOut;
      const socketAfter = reuse ? controlSocketStat(connection) : undefined;
      const reused = socketBefore !== undefined
        && socketAfter !== undefined
        && socketBefore.inode === socketAfter.inode
        && socketBefore.mtimeMs === socketAfter.mtimeMs
        && socketBefore.ctimeMs === socketAfter.ctimeMs;
      const failure = spawnError
        ? spawnFailure(spawnError)
        : classifySshError(rawStderr, {
          timedOut,
          exitCode,
          timeoutMs,
          connectTimeoutSeconds: options.connectTimeout,
        });
      // Stream mode (non-JSON CLI) writes straight to inherited stdout/stderr
      // and is documented as not redacted; only captured output is scrubbed.
      let stdout = rawStdout;
      let stderr = rawStderr;
      let secretsRedacted = false;
      if (mode === 'capture' && secrets.length > 0) {
        const stdoutResult = redactSecrets(rawStdout, secrets);
        const stderrResult = redactSecrets(rawStderr, secrets);
        stdout = stdoutResult.text;
        stderr = stderrResult.text;
        secretsRedacted = stdoutResult.redacted || stderrResult.redacted;
      }
      const spilledStreams = outputSpill?.persistedStreams() ?? [];
      const outputId = spillSummary.outputId && spilledStreams.length > 0
        ? spillSummary.outputId
        : undefined;
      let hint = failure?.hint;
      if (backgroundJob) {
        hint = hint ? `${hint} ${BACKGROUND_JOB_HINT}` : BACKGROUND_JOB_HINT;
      }
      if (outputId) {
        const retrieval = `Output was truncated; use read_output with grep or offset on outputId ${outputId} (saved: ${spilledStreams.join(', ')}) instead of re-running the command.`
          + (spillSummary.spillTruncated ? ' The saved copy was capped at SSHYA_SPILL_MAX.' : '');
        hint = hint ? `${hint} ${retrieval}` : retrieval;
      }

      resolve({
        ok,
        alias: connection.alias,
        command,
        remoteCommand,
        target: `${connection.user}@${connection.host}:${connection.port ?? '22'}`,
        cwd: options.cwd !== false ? connection.remote_path : undefined,
        exitCode,
        signal,
        stdout,
        stderr,
        ...(keepStdoutBytes ? { stdoutBuffer: Buffer.concat(stdoutChunks) } : {}),
        stdoutBytes,
        stderrBytes,
        stdoutLines,
        stderrLines,
        stdoutTruncated,
        stderrTruncated,
        ...(stdoutTruncated || stderrTruncated ? { truncation: outputMode } : {}),
        timedOut,
        ...(timedOut ? { remoteMayStillRun: true } : {}),
        ...(backgroundJob ? { backgroundJob: true } : {}),
        durationMs: Date.now() - startedAt,
        timeoutMs: timeoutMs ?? null,
        reused,
        ...(secretsRedacted ? { secretsRedacted: true } : {}),
        ...(outputId ? { outputId } : {}),
        ...(spillSummary.spillTruncated ? { spillTruncated: true } : {}),
        ...(failure ? { errorKind: failure.kind } : {}),
        ...(hint ? { hint } : {}),
      });
    };

    child.on('error', (error: Error) => {
      spawnError = error.message;
      finish(-1, null);
    });
    // `exit` fires when the process is gone; `close` waits for the stdio
    // streams. Give the pipe a short drain so a normal exit still delivers its
    // buffered output, then settle without waiting for a master that may keep
    // the pipes open forever. `close` cancels the drain when it arrives in time.
    child.on('exit', (code, signal) => {
      if (settled || drainTimer) {
        return;
      }
      drainTimer = setTimeout(() => {
        drainTimer = undefined;
        finish(code, signal);
      }, STDIO_DRAIN_MS);
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
  } finally {
    // Covers a synchronous spawn throw before the child handlers are attached.
    warmHandle?.release();
  }
};

export async function runConnectionPrompt(
  alias?: string,
  commandParts: string[] = [],
  options: RunPromptOptions = {},
): Promise<void> {
  const { secretFiles, secretEnvs, ...runOptions } = options;
  const json = jsonEnabled(options.json);

  if (!alias) {
    if (!process.stdin.isTTY) {
      const message = 'Alias is required when stdin is not a TTY.';
      if (json) {
        printJson(commandErrorPayload(message, 'invalid_input', {
          hint: 'Pass an alias: sshya run <alias> -- <command...>',
        }));
      } else {
        console.error(chalk.red(message));
        console.error(chalk.grey('Usage: sshya run <alias> [options] -- <command...>'));
      }
      process.exitCode = 1;
      return;
    }
    alias = await selectAlias('Select a connection to run a command on');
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

  const command = commandParts.join(' ').trim();
  if (!command) {
    if (json) {
      printJson(commandErrorPayload('No command provided.', 'invalid_input', {
        hint: 'Pass a remote command: sshya run <alias> -- <command...>',
      }));
    } else {
      console.error(chalk.red('No command provided.'));
      console.error(chalk.grey('Usage: sshya run <alias> [options] -- <command...>'));
    }
    process.exitCode = 1;
    return;
  }

  let secrets: SecretValue[] = [];
  const hasSecretInput = (secretFiles?.length ?? 0) > 0 || (secretEnvs?.length ?? 0) > 0;
  try {
    if (hasSecretInput && options.tty === true) {
      throw secretTtyError();
    }
    secrets = loadCliSecrets({ secretFiles, secretEnvs });
  } catch (error) {
    if (!(error instanceof SecretError)) {
      throw error;
    }
    if (json) {
      printJson(commandErrorPayload(error.message, error.errorKind, { hint: error.hint }));
    } else {
      console.error(chalk.red(error.message));
      if (error.hint) {
        console.error(chalk.grey(`Hint: ${error.hint}`));
      }
    }
    process.exitCode = 1;
    return;
  }

  recordConnectionUsage(connection.alias);

  const mode = json ? 'capture' : 'inherit';
  // In capture mode a non-TTY stdin is usually piped data from a shell
  // pipeline or an agent. Forward it unless --no-stdin was passed. A TTY in
  // JSON mode stays 'ignore' so the command never waits on a human. With
  // secrets stdin is a pipe in both modes, so non-TTY input is forwarded in
  // stream mode too; a TTY is never forwarded (the header closes stdin).
  const forwardStdin = options.noStdin !== true
    && !process.stdin.isTTY
    && (mode === 'capture' || secrets.length > 0);

  const result = await executeSshCommand(
    connection,
    command,
    {
      ...runOptions,
      ...(secrets.length > 0 ? { secrets } : {}),
      // JSON capture defaults to head+tail; a terminal run streams stdout and
      // only keeps stderr, so its old head behavior is irrelevant there.
      ...(runOptions.outputMode === undefined ? { outputMode: json ? 'headtail' : 'head' } : {}),
      // CLI `run --json` surfaces outputId (and stdoutPath/stderrPath).
      ...(mode === 'capture' ? { spill: true } : {}),
      ...(forwardStdin ? { stdinStream: process.stdin } : {}),
      // The CLI owns the terminal: relay Ctrl+C / SIGTERM to the detached ssh
      // client instead of leaving it (and the remote command) running.
      forwardSignals: true,
    },
    mode,
  );

  if (json) {
    if (result.outputId) {
      const payload: Record<string, unknown> = { ...result };
      const paths = spillPaths(result.outputId);
      if (fs.existsSync(paths.stdout)) {
        payload.stdoutPath = path.resolve(paths.stdout);
      }
      if (fs.existsSync(paths.stderr)) {
        payload.stderrPath = path.resolve(paths.stderr);
      }
      printJson(payload);
    } else {
      printJson(result);
    }
  } else if (result.timedOut) {
    console.error(chalk.red(`Command timed out after ${result.timeoutMs}ms`));
    if (result.hint) {
      console.error(chalk.grey(result.hint));
    }
  } else if (!result.ok) {
    if (result.exitCode === -1) {
      console.error(chalk.red(result.stderr.trim() || 'SSH failed.'));
    } else {
      console.error(chalk.red(`Remote command exited with code ${result.exitCode}`));
    }
    if (result.hint) {
      console.error(chalk.grey(`Hint: ${result.hint}`));
    }
  } else if (result.backgroundJob && result.hint) {
    console.error(chalk.grey(`Hint: ${result.hint}`));
  }

  process.exitCode = result.timedOut ? 124 : (result.exitCode ?? 1);
}
