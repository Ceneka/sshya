import { expandHomePath, type Connection } from '../database';
import {
  controlSocketPath,
  ensureControlDir,
  getControlPersistSeconds,
  reuseEnabled,
} from './control';
import { buildRemoteCommand, quoteRemotePath, quoteShellArg } from './shell';
import { buildSecretsPreamble } from './secrets';
export { quoteShellArg, quoteRemotePath } from './shell';

export type HostKeyChecking = 'strict' | 'accept-new' | 'ask';

export interface SshOptionArgsOptions {
  /** Fail instead of prompting for a password. */
  batchMode?: boolean;
  /** SSH ConnectTimeout in seconds. */
  connectTimeout?: number;
  /** Reuse a pooled connection via ControlMaster. */
  reuse?: boolean;
  /** Seconds to keep the multiplexed master alive. */
  controlPersist?: number;
  /** First-contact host key policy. */
  hostKeyChecking?: HostKeyChecking;
  /** Keepalive interval in seconds; 0 disables it. */
  serverAliveInterval?: number;
}

export const DEFAULT_SSH_CONNECT_TIMEOUT_SECONDS = 10;

/** The rounded ConnectTimeout (seconds) actually passed to ssh/scp, if any. */
export const sshConnectTimeoutSeconds = (connectTimeout?: number): number | undefined => {
  if (connectTimeout === undefined || !Number.isFinite(connectTimeout) || connectTimeout <= 0) {
    return undefined;
  }
  return Math.floor(connectTimeout);
};

/**
 * Warm-gate wait deadline in milliseconds. Mirrors buildSshOptionArgs: the
 * rounded seconds when ConnectTimeout is passed, otherwise the 10 s default.
 */
export const resolveWarmConnectTimeoutMs = (connectTimeout?: number): number => {
  const seconds = sshConnectTimeoutSeconds(connectTimeout);
  return (seconds === undefined ? DEFAULT_SSH_CONNECT_TIMEOUT_SECONDS : seconds) * 1000;
};

export interface SshArgsOptions extends SshOptionArgsOptions {
  /**
   * Allocate a TTY. Non-interactive callers get `-tt`, which forces OpenSSH to
   * allocate one even when local stdin is not a terminal (the MCP server always
   * pipes/ignores stdin). Agents should leave this off (`-T`).
   */
  tty?: boolean;
  /** Use `-t` instead of `-tt` (interactive login sessions with a real terminal). */
  interactiveTty?: boolean;
  /** Include the stored port (`-p`). Defaults to true. */
  port?: boolean;
}

/**
 * MCP host-key policy. An explicit caller flag wins; otherwise the operator's
 * `SSHYA_HOST_KEY_CHECKING` applies, and without it OpenSSH decides, exactly like
 * the CLI: under BatchMode an unknown host key is refused, never trusted silently.
 * `false` must force `strict` even when the environment asks for `accept-new`.
 */
export const resolveMcpHostKeyChecking = (acceptNewHostKey?: boolean): HostKeyChecking | undefined => {
  if (acceptNewHostKey === true) {
    return 'accept-new';
  }
  if (acceptNewHostKey === false) {
    return 'strict';
  }
  return envHostKeyChecking();
};

const envHostKeyChecking = (): HostKeyChecking | undefined => {
  const value = process.env.SSHYA_HOST_KEY_CHECKING?.trim().toLowerCase();
  if (value === 'strict' || value === 'yes') {
    return 'strict';
  }
  if (value === 'accept-new' || value === 'accept_new') {
    return 'accept-new';
  }
  if (value === 'ask') {
    return 'ask';
  }
  return undefined;
};

const hostKeyCheckingValue = (mode: HostKeyChecking): string => {
  if (mode === 'strict') {
    return 'yes';
  }
  return mode;
};

/**
 * Connection-level `-o` options shared by ssh and scp (identity/port flags are
 * added by each caller because scp uses `-P` instead of `-p`).
 */
export const buildSshOptionArgs = (
  connection: Connection,
  options: SshOptionArgsOptions = {},
): string[] => {
  const args: string[] = [];

  if (options.batchMode) {
    args.push('-o', 'BatchMode=yes');
  }

  const connectTimeout = sshConnectTimeoutSeconds(options.connectTimeout);
  if (connectTimeout !== undefined) {
    args.push('-o', `ConnectTimeout=${connectTimeout}`);
  }

  const aliveInterval = options.serverAliveInterval ?? 15;
  if (aliveInterval > 0) {
    args.push('-o', `ServerAliveInterval=${Math.floor(aliveInterval)}`);
    args.push('-o', 'ServerAliveCountMax=3');
  }

  // Deterministic auth: when a key is stored, do not let a crowded ssh-agent
  // produce "Too many authentication failures".
  if (connection.key_path) {
    args.push('-o', 'IdentitiesOnly=yes');
  }

  const hostKeyChecking = options.hostKeyChecking ?? envHostKeyChecking();
  if (hostKeyChecking) {
    args.push('-o', `StrictHostKeyChecking=${hostKeyCheckingValue(hostKeyChecking)}`);
  }

  if (options.reuse === true && reuseEnabled(true)) {
    const dir = ensureControlDir();
    if (dir) {
      const socket = controlSocketPath(connection);
      args.push(
        '-o', 'ControlMaster=auto',
        '-o', `ControlPath=${socket}`,
        '-o', `ControlPersist=${getControlPersistSeconds(options.controlPersist)}`,
      );
    }
  }

  return args;
};

export const buildSshArgs = (connection: Connection, options: SshArgsOptions = {}): string[] => {
  const args: string[] = [];

  if (connection.key_path) {
    args.push('-i', expandHomePath(connection.key_path) ?? connection.key_path);
  }
  if (connection.port && options.port !== false) {
    args.push('-p', String(connection.port));
  }

  args.push(options.tty ? (options.interactiveTty ? '-t' : '-tt') : '-T');
  args.push(...buildSshOptionArgs(connection, options));

  args.push(`${connection.user}@${connection.host}`);
  return args;
};

export interface RemoteCommandOptions {
  /** Prefix the command with `cd <remote_path>`. Defaults to true. */
  cwd?: boolean;
  /**
   * Secrets loaded from stdin into exported environment variables before the
   * `cd` guard and command run. Only names are needed here; the values travel
   * through stdin.
   */
  secrets?: readonly { name: string }[];
}

/**
 * Build the single string OpenSSH passes to the remote login shell.
 *
 * The `cd` gets its own line with `|| exit 1` instead of `cd ... && <command>`:
 * the command is a whole script, so `&&` would only guard its first line and a
 * failed cd would run the remaining lines in `$HOME`, reporting their matches
 * or exit status as if the directory had been entered. `exit 1` fails the
 * whole shell, keeps cd's own stderr, and leaves the caller's command byte for
 * byte (heredocs and a missing final newline included).
 *
 * With secrets, the stdin preamble comes before the `cd` guard and the command
 * on its own lines, so every `$NAME` is exported before either runs.
 */
export const buildRemoteCommandLine = (
  connection: Connection,
  command: string,
  options: RemoteCommandOptions = {},
): string => {
  const remotePath = connection.remote_path?.trim();
  const hasCommand = command.trim().length > 0;
  const preamble = options.secrets && options.secrets.length > 0
    ? buildSecretsPreamble(options.secrets)
    : '';

  if (options.cwd !== false && remotePath) {
    // `--` keeps a path that starts with `-` from being parsed as a cd option.
    const cd = `cd -- ${quoteRemotePath(remotePath)}`;
    const cwdCommand = hasCommand ? `${cd} || exit 1\n${command}` : cd;
    return preamble ? `${preamble}\n${cwdCommand}` : cwdCommand;
  }

  if (!preamble) {
    return command;
  }
  return hasCommand ? `${preamble}\n${command}` : preamble;
};

/**
 * Arguments for a normal interactive login session (`sshya connect`).
 */
export const buildInteractiveSshArgs = (connection: Connection): string[] => {
  const args = buildSshArgs(connection, { tty: true, interactiveTty: true, reuse: false });
  // Without a remote path the default login shell is already what we want;
  // only a `cd` needs the explicit `exec "$SHELL" -l` to keep a login shell.
  if (!connection.remote_path?.trim()) {
    return args;
  }
  const remoteCommand = buildRemoteCommand({
    remotePath: connection.remote_path,
    postCommand: 'exec "$SHELL" -l',
  });
  if (remoteCommand) {
    args.push(remoteCommand);
  }
  return args;
};

/** Render an argv array as a copy-pasteable shell command. */
export const formatShellCommand = (command: string, args: string[]): string => {
  return [command, ...args.map(quoteShellArg)].join(' ');
};
