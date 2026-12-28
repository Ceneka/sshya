/**
 * Turn OpenSSH/remote stderr into a stable error class plus an actionable hint.
 * LLM callers can branch on `errorKind` and retry with a concrete fix instead
 * of guessing what a wall of text means.
 */

export type SshErrorKind =
  | 'ssh-missing'
  | 'host-key'
  | 'host-key-changed'
  | 'dns'
  | 'refused'
  | 'timeout'
  | 'auth'
  | 'key'
  | 'algorithm'
  | 'network'
  | 'remote-permission'
  | 'remote-command'
  | 'shell'
  | 'tty'
  | 'sudo_password'
  | 'remote'
  | 'invalid-path'
  | 'cancelled'
  | 'unknown';

export interface SshFailure {
  kind: SshErrorKind;
  hint: string;
  retryable: boolean;
}

interface ClassifyOptions {
  timedOut?: boolean;
  exitCode?: number | null;
  timeoutMs?: number;
  connectTimeoutSeconds?: number;
}

interface Rule {
  kind: SshErrorKind;
  pattern: RegExp;
  hint: string;
  retryable?: boolean;
}

/**
 * Rules that only make sense for the local OpenSSH client. OpenSSH reports its
 * own failures with exit code 255, so these must not run on arbitrary remote
 * stderr: a remote `curl` can print "Connection refused" and a remote tool can
 * print "Broken pipe" without sshd being involved at all.
 */
const clientRules: Rule[] = [
  {
    kind: 'host-key-changed',
    pattern: /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .+ has changed|host key .* changed/i,
    hint: 'The server key differs from known_hosts. Verify the change out of band; if legitimate, remove the old entry with `ssh-keygen -R <host>` (or `ssh-keygen -R [host]:port`). Do not disable host key checking blindly.',
  },
  {
    kind: 'host-key',
    pattern: /Host key verification failed|No .+ host key is known|not a valid known_hosts/i,
    hint: 'This host is not in known_hosts yet. Do not trust it blindly: have the user or a trusted record confirm its key fingerprint first. Then retry with `--accept-new-host-key` on the CLI or `acceptNewHostKey: true` in MCP to save the key; later calls need no flag. If nobody can confirm it, report the host as unverified.',
    retryable: true,
  },
  {
    kind: 'algorithm',
    pattern: /no matching host key type found/i,
    hint: 'The client and server share no host key algorithm. If the server is old but trusted, pin it in `~/.ssh/config` for that host with `HostKeyAlgorithms=+ssh-rsa` (add `PubkeyAcceptedAlgorithms=+ssh-rsa` if the server also rejects RSA auth); otherwise update OpenSSH on either side.',
    retryable: false,
  },
  {
    kind: 'algorithm',
    pattern: /no matching key exchange method found/i,
    hint: 'The client and server share no key exchange method. If the server is old but trusted, add the algorithm it offers (for example `KexAlgorithms=+diffie-hellman-group14-sha1`) to `~/.ssh/config` for that host; otherwise update OpenSSH on either side.',
    retryable: false,
  },
  {
    kind: 'algorithm',
    pattern: /no matching cipher found/i,
    hint: 'The client and server share no cipher. If the server is old but trusted, add the cipher it offers (for example `Ciphers=+aes128-cbc`) to `~/.ssh/config` for that host; otherwise update OpenSSH on either side.',
    retryable: false,
  },
  {
    kind: 'algorithm',
    pattern: /no matching MAC found/i,
    hint: 'The client and server share no MAC. If the server is old but trusted, add the MAC it offers (for example `MACs=+hmac-sha1`) to `~/.ssh/config` for that host; otherwise update OpenSSH on either side.',
    retryable: false,
  },
  {
    kind: 'dns',
    pattern: /Could not resolve hostname|Name or service not known|Temporary failure in name resolution|nodename nor servname provided/i,
    hint: 'DNS/name resolution failed. Check the stored host, /etc/hosts, or the VPN/DNS resolver.',
    retryable: true,
  },
  {
    kind: 'refused',
    pattern: /Connection refused|connect to host .+ port .+: Connection refused/i,
    hint: 'The host is reachable but nothing is listening on that port. Verify the stored port and that sshd is running.',
    retryable: true,
  },
  {
    kind: 'timeout',
    pattern: /Connection timed out|Operation timed out|connect to host .+ timed out|No route to host|Network is unreachable/i,
    hint: 'The host did not answer. Check the VPN/firewall and the stored host/port. The SSH connect timeout only covers the TCP handshake.',
    retryable: true,
  },
  {
    kind: 'auth',
    pattern: /Too many authentication failures/i,
    hint: 'The server rejected too many keys. Store the right `key_path` on the connection: sshya passes `-i` and `IdentitiesOnly=yes` when a key is stored, so this usually means the key is not in the remote authorized_keys, the username is wrong, or no key_path is stored and ssh offered every agent key.',
    retryable: false,
  },
  {
    kind: 'auth',
    pattern: /Permission denied \((?:publickey|password|keyboard-interactive|gssapi)/i,
    hint: 'Authentication failed. Verify the username, the key path, and that the public key is in the remote `~/.ssh/authorized_keys`. Inspect the target with `get_connection` (MCP) or `sshya show <alias>` (CLI).',
    retryable: false,
  },
  {
    kind: 'key',
    pattern: /no such identity|Identity file .+ not accessible|Load key .+ No such file or directory|Could not open a connection to your authentication agent/i,
    hint: 'The private key is missing or unreadable. Check `key_path`, expand `~`, and make sure the file exists locally.',
    retryable: false,
  },
  {
    kind: 'key',
    pattern: /Load key .*: invalid format/i,
    hint: 'The private key exists but OpenSSH cannot parse it (wrong or corrupt format, an SSH1/PuTTY key, or an unsupported cipher). Convert or rewrite it with `ssh-keygen -p -f <key_path>` (export .ppk keys to OpenSSH format first), or regenerate it with `ssh-keygen -t ed25519 -f <key_path>` and reinstall the public key.',
    retryable: false,
  },
  {
    kind: 'key',
    pattern: /Bad permissions|UNPROTECTED PRIVATE KEY|Permissions .+ for '.+' are too open/i,
    hint: 'The private key permissions are too open. Run `chmod 600 <key_path>`.',
    retryable: false,
  },
  {
    kind: 'network',
    pattern: /kex_exchange_identification|Connection closed by remote host|Connection reset by peer|Broken pipe|Software caused connection abort|client_loop: send disconnect/i,
    hint: 'The TCP session dropped or the SSH banner was unreadable. Retry; if it repeats, check the network, fail2ban, or sshd MaxStartups.',
    retryable: true,
  },
];

/**
 * Rules for the remote command itself. These can apply to any exit code,
 * including 255 when a remote command (for example a nested ssh) uses it.
 */
const remoteRules: Rule[] = [
  {
    kind: 'tty',
    pattern: /sudo: a terminal is required|sudo: no tty present|must have a tty to run sudo/i,
    hint: 'sudo needs a terminal here. Retry with `tty: true`, or use `sudo -n` with passwordless sudo so an agent never waits on a prompt.',
    retryable: true,
  },
  {
    kind: 'sudo_password',
    pattern: /sudo: a password is required/i,
    hint: 'sudo asked for a password. Configure passwordless sudo (NOPASSWD) for this command or use `sudo -n`; an MCP agent cannot answer an interactive prompt.',
    retryable: false,
  },
  {
    kind: 'shell',
    pattern: /This account is currently not available/i,
    hint: 'The remote account has no usable login shell (for example `/usr/sbin/nologin`). Use an account with a shell, or pass `tty: true` if the command needs a terminal.',
    retryable: false,
  },
  {
    kind: 'remote-command',
    pattern: /command not found|: not found$/im,
    hint: 'The remote shell could not find the command. Check the remote PATH or install it; the non-interactive shell does not use your local PATH.',
    retryable: false,
  },
  {
    kind: 'remote-permission',
    pattern: /Permission denied|Operation not permitted|must be root|are you root\?/i,
    hint: 'The remote command was denied. It may need sudo, a different user, or broader file permissions.',
    retryable: false,
  },
  {
    kind: 'remote',
    pattern: /No space left on device/i,
    hint: 'The remote filesystem is full. Free space before retrying.',
    retryable: false,
  },
  {
    kind: 'remote',
    pattern: /Read-only file system/i,
    hint: 'The remote filesystem is mounted read-only. Check mounts or use a writable path.',
    retryable: false,
  },
];

/** OpenSSH exits 255 for its own failures; a killed client has no exit code. */
const isTransportExit = (exitCode: number | null | undefined): boolean =>
  exitCode === 255 || exitCode === undefined || exitCode === null;

/**
 * Kinds that mean the SSH client, the transport, or the remote login shell
 * failed before the requested command could do its job: missing local binary,
 * host key, negotiation, DNS, TCP, auth, key, network, a shell-less account, or
 * an unrecognized transport failure (`unknown` only comes from that branch).
 * Callers that add their own fallback hints (the MCP file tools) must surface
 * these instead of blaming the utility they ran.
 */
const TRANSPORT_ERROR_KINDS: ReadonlySet<SshErrorKind> = new Set<SshErrorKind>([
  'ssh-missing',
  'host-key',
  'host-key-changed',
  'algorithm',
  'dns',
  'refused',
  'timeout',
  'auth',
  'key',
  'network',
  'shell',
  'unknown',
]);

export const isTransportErrorKind = (kind: string | undefined): boolean =>
  kind !== undefined && TRANSPORT_ERROR_KINDS.has(kind as SshErrorKind);

export const classifySshError = (
  stderr: string,
  options: ClassifyOptions = {},
): SshFailure | undefined => {
  if (options.timedOut) {
    const seconds = options.timeoutMs ? Math.round(options.timeoutMs / 1000) : undefined;
    return {
      kind: 'timeout',
      hint: `sshya stopped waiting locally${seconds ? ` after ${seconds}s` : ''}; the remote command may still be running. Raise \`timeoutMs\` (MCP) or \`--timeout\` (CLI), or run a narrower command (for example, add \`| tail -n 50\`).`,
      retryable: true,
    };
  }

  if (options.exitCode === 0) {
    return undefined;
  }

  const text = stderr.trim();
  if (!text) {
    if (options.exitCode === undefined || options.exitCode === null) {
      return undefined;
    }
    return {
      kind: 'remote',
      hint: `The remote command exited with code ${options.exitCode} without writing to stderr. Re-run it with more logging.`,
      retryable: false,
    };
  }

  const transportFailure = isTransportExit(options.exitCode);
  const applicableRules = transportFailure ? [...clientRules, ...remoteRules] : remoteRules;

  for (const rule of applicableRules) {
    if (rule.pattern.test(text)) {
      return {
        kind: rule.kind,
        hint: rule.hint,
        retryable: rule.retryable ?? false,
      };
    }
  }

  if (transportFailure) {
    return {
      kind: 'unknown',
      hint: 'The SSH client or remote command failed. Inspect stderr; retry with a larger `timeoutMs` (MCP) or `--timeout` (CLI), and run `sshya doctor --probe` locally to isolate the cause.',
      retryable: false,
    };
  }

  return {
    kind: 'remote',
    hint: `The remote command failed with exit code ${options.exitCode}; this is not an SSH transport error, so check the command, its inputs, and stderr. If it was slow rather than wrong, raise \`timeoutMs\` (MCP) or \`--timeout\` (CLI).`,
    retryable: false,
  };
};

export const spawnFailure = (message: string): SshFailure => {
  if (/ENOENT/i.test(message)) {
    return {
      kind: 'ssh-missing',
      hint: 'The local `ssh` binary was not found. Install OpenSSH client or set SSHYA_SSH_BIN to its path.',
      retryable: false,
    };
  }

  return {
    kind: 'unknown',
    hint: `Could not start the SSH client: ${message}`,
    retryable: false,
  };
};
