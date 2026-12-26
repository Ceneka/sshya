import { describe, expect, test } from 'bun:test';
import { stripControlSocketNoise } from './control';
import { classifySshError, isTransportErrorKind } from './errors';

describe('classifySshError', () => {
  test('returns undefined for success', () => {
    expect(classifySshError('', { exitCode: 0 })).toBeUndefined();
  });

  test('the ControlSocket race warning does not confuse classification', () => {
    const warning = 'ControlSocket /tmp/pool/abc already exists, disabling multiplexing';
    expect(classifySshError(warning, { exitCode: 0 })).toBeUndefined();
    expect(classifySshError(`${warning}\nPermission denied (publickey).`, { exitCode: 255 })?.kind).toBe('auth');
  });

  test('strips only the exact OpenSSH ControlSocket race warning line for this connection', () => {
    const socket = '/tmp/pool/abc';
    expect(
      stripControlSocketNoise(
        'before\nControlSocket /tmp/pool/abc already exists, disabling multiplexing\nafter\n',
        socket,
      ),
    ).toBe('before\nafter\n');
    expect(
      stripControlSocketNoise('ControlSocket /tmp/pool/abc already exists, disabling multiplexing', socket),
    ).toBe('');
    // A remote command printing something similar, or the warning for another
    // path, is not stripped.
    expect(stripControlSocketNoise('ControlSocket /tmp/x exists\n', socket)).toBe('ControlSocket /tmp/x exists\n');
    expect(
      stripControlSocketNoise('ControlSocket /tmp/pool/other already exists, disabling multiplexing\n', socket),
    ).toBe('ControlSocket /tmp/pool/other already exists, disabling multiplexing\n');
    expect(
      stripControlSocketNoise('warning: ControlSocket /tmp/pool/abc already exists, disabling multiplexing\n', socket),
    ).toBe('warning: ControlSocket /tmp/pool/abc already exists, disabling multiplexing\n');
  });

  test('classifies host key failures with a retry hint', () => {
    const result = classifySshError('Host key verification failed.', { exitCode: 255 });
    expect(result?.kind).toBe('host-key');
    expect(result?.retryable).toBe(true);
    expect(result?.hint).toContain('accept-new-host-key');
    // Verification comes before the flag, so an agent does not retry blindly.
    expect(result?.hint.indexOf('fingerprint')).toBeLessThan(result!.hint.indexOf('accept-new-host-key'));
  });

  test('classifies authentication failures', () => {
    const result = classifySshError('root@example.com: Permission denied (publickey).', { exitCode: 255 });
    expect(result?.kind).toBe('auth');
  });

  test('explains how sshya constrains agent keys on auth failures', () => {
    const result = classifySshError('Received disconnect: Too many authentication failures', { exitCode: 255 });
    expect(result?.kind).toBe('auth');
    expect(result?.hint).toContain('IdentitiesOnly=yes');
    expect(result?.hint).not.toContain('IdentitiesOnly is not set');
  });

  test('classifies DNS and port problems apart', () => {
    expect(classifySshError('ssh: Could not resolve hostname nope: Name or service not known', { exitCode: 255 })?.kind).toBe('dns');
    expect(classifySshError('ssh: connect to host example.com port 22: Connection refused', { exitCode: 255 })?.kind).toBe('refused');
  });

  test('keeps SSH client rules for exit 255', () => {
    expect(classifySshError('Host key verification failed.', { exitCode: 255 })?.kind).toBe('host-key');
    expect(classifySshError('client_loop: send disconnect: Broken pipe', { exitCode: 255 })?.kind).toBe('network');
    expect(classifySshError('Load key "/home/me/.ssh/id_rsa": invalid format', { exitCode: 255 })?.kind).toBe('key');
  });

  test('does not blame sshd for failures reported by the remote command', () => {
    // Remote curl: exit 7, "Connection refused" is the target of the remote
    // command, not the SSH connection.
    const refused = classifySshError('curl: (7) Failed to connect: Connection refused', { exitCode: 7 });
    expect(refused?.kind).toBe('remote');
    expect(refused?.hint).not.toContain('sshd');

    // A config tool that could not find a file is not a missing command.
    const missingFile = classifySshError('error: file not found: /etc/app.conf', { exitCode: 1 });
    expect(missingFile?.kind).toBe('remote');
    expect(missingFile?.hint).not.toContain('install');

    // A broken pipe inside the remote pipeline is not a dropped SSH session.
    const brokenPipe = classifySshError('tar: write error: Broken pipe', { exitCode: 1 });
    expect(brokenPipe?.kind).toBe('remote');
    expect(brokenPipe?.retryable).toBe(false);

    // A remote file's permissions are not the local private key's.
    const permissions = classifySshError('warning: Bad permissions on /srv/data', { exitCode: 1 });
    expect(permissions?.kind).toBe('remote');
    expect(permissions?.hint).not.toContain('chmod 600');

    // A nested ssh that fails does not describe this connection's host key.
    const nested = classifySshError('Host key verification failed.', { exitCode: 1 });
    expect(nested?.kind).toBe('remote');
  });

  test('treats a missing exit code as a transport failure', () => {
    expect(classifySshError('ssh: connect to host example.com port 22: Connection refused', { exitCode: null })?.kind)
      .toBe('refused');
    expect(classifySshError('client_loop: send disconnect: Broken pipe')?.kind).toBe('network');
  });

  test('timeouts win over other text', () => {
    const result = classifySshError('Permission denied', { timedOut: true, exitCode: null, timeoutMs: 5000 });
    expect(result?.kind).toBe('timeout');
    expect(result?.hint).toContain('5s');
  });

  test('local sshya timeouts win over SSH transport text', () => {
    const result = classifySshError('Permission denied (publickey).', {
      timedOut: true,
      exitCode: 255,
      timeoutMs: 2000,
    });
    expect(result?.kind).toBe('timeout');
    expect(result?.hint).toContain('stopped waiting locally');
    expect(result?.hint).toContain('may still be running');
  });

  test('explains an empty stderr failure', () => {
    const result = classifySshError('', { exitCode: 42 });
    expect(result?.kind).toBe('remote');
    expect(result?.hint).toContain('42');
  });

  test('classifies remote command-not-found', () => {
    expect(classifySshError('bash: line 1: htop: command not found', { exitCode: 127 })?.kind)
      .toBe('remote-command');
    expect(classifySshError('sh: 1: htop: not found', { exitCode: 127 })?.kind)
      .toBe('remote-command');
  });

  test('keeps remote-command rules available on remote exit codes', () => {
    expect(classifySshError('sudo: a password is required', { exitCode: 1 })?.kind).toBe('sudo_password');
    expect(classifySshError('cp: cannot create regular file: Permission denied', { exitCode: 1 })?.kind)
      .toBe('remote-permission');
    expect(classifySshError('write error: No space left on device', { exitCode: 1 })?.kind).toBe('remote');
  });

  test('classifies algorithm negotiation failures with actionable hints', () => {
    const hostKey = classifySshError(
      'Unable to negotiate with 203.0.113.10 port 22: no matching host key type found. Their offer: ssh-rsa',
      { exitCode: 255 },
    );
    expect(hostKey?.kind).toBe('algorithm');
    expect(hostKey?.hint).toContain('HostKeyAlgorithms=+ssh-rsa');
    expect(hostKey?.hint).toContain('PubkeyAcceptedAlgorithms');

    const kex = classifySshError(
      'Unable to negotiate with 203.0.113.10 port 22: no matching key exchange method found.',
      { exitCode: 255 },
    );
    expect(kex?.kind).toBe('algorithm');
    expect(kex?.hint).toContain('KexAlgorithms');

    const cipher = classifySshError(
      'Unable to negotiate with 203.0.113.10 port 22: no matching cipher found.',
      { exitCode: 255 },
    );
    expect(cipher?.kind).toBe('algorithm');
    expect(cipher?.hint).toContain('Ciphers');
  });

  test('explains an invalid private key format', () => {
    const result = classifySshError('Load key "/home/me/.ssh/id_rsa": invalid format', { exitCode: 255 });
    expect(result?.kind).toBe('key');
    expect(result?.hint).toContain('ssh-keygen -p');
    expect(result?.hint).toContain('ssh-keygen -t ed25519');
  });

  test('classifies sudo tty requirements with an MCP-friendly hint', () => {
    const terminal = classifySshError(
      'sudo: a terminal is required to read the password; either use the -S option to read from standard input or configure an askpass helper',
      { exitCode: 1 },
    );
    expect(terminal?.kind).toBe('tty');
    expect(terminal?.hint).toContain('tty: true');
    expect(terminal?.hint).toContain('sudo -n');

    const noTty = classifySshError(
      'sudo: no tty present and no askpass program specified',
      { exitCode: 1 },
    );
    expect(noTty?.kind).toBe('tty');
  });

  test('classifies sudo password prompts apart from tty failures', () => {
    const password = classifySshError('sudo: a password is required', { exitCode: 1 });
    expect(password?.kind).toBe('sudo_password');
    expect(password?.hint).toContain('sudo -n');
    expect(password?.hint).toContain('NOPASSWD');
  });

  test('falls back to remote for non-transport failures and unknown for transport ones', () => {
    const remote = classifySshError('something unexpected', { exitCode: 1 });
    expect(remote?.kind).toBe('remote');
    expect(remote?.hint).toContain('timeoutMs');
    expect(remote?.hint).toContain('--timeout');

    const transport = classifySshError('something unexpected', { exitCode: 255 });
    expect(transport?.kind).toBe('unknown');
    expect(transport?.hint).toContain('timeoutMs');
    expect(transport?.hint).toContain('--timeout');
  });

  test('marks every client-side failure kind as a transport error', () => {
    // Callers such as grep_remote replace classifySshError's hint with their
    // own, so the set must cover every kind the client rules can produce,
    // including algorithm negotiation and an unrecognized transport failure.
    for (const kind of [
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
    ]) {
      expect({ kind, transport: isTransportErrorKind(kind) }).toEqual({ kind, transport: true });
    }
    for (const kind of ['remote', 'remote-command', 'remote-permission', 'tty', 'sudo_password', 'invalid-path', 'grep_failed']) {
      expect({ kind, transport: isTransportErrorKind(kind) }).toEqual({ kind, transport: false });
    }
    expect(isTransportErrorKind(undefined)).toBe(false);
  });
});
