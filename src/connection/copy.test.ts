import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Connection } from '../database';
import { controlSocketPath } from '../helpers/control';
import { warmMarkerPath } from '../helpers/warm';
import {
  DEFAULT_COPY_TIMEOUT_MS,
  copyLocalOperandProblem,
  executeCopy,
  looksLikeRemoteCopyOperand,
  resolveCopyTimeoutMs,
} from './copy';

const connection: Connection = {
  id: 1,
  alias: 'web',
  user: 'tester',
  host: 'allowed.example.test',
  port: '22',
};

let tempDir: string;
let counter = 0;
let previousScpBin: string | undefined;
let previousSshBin: string | undefined;
let previousReuse: string | undefined;

const writeScript = (name: string, body: string): string => {
  counter += 1;
  const file = path.join(tempDir, `${counter}-${name}`);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-copy-test-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  previousScpBin = process.env.SSHYA_SCP_BIN;
  previousSshBin = process.env.SSHYA_SSH_BIN;
  previousReuse = process.env.SSHYA_REUSE;
  process.env.SSHYA_REUSE = '0';
});

afterEach(() => {
  if (previousScpBin === undefined) {
    delete process.env.SSHYA_SCP_BIN;
  } else {
    process.env.SSHYA_SCP_BIN = previousScpBin;
  }
  if (previousSshBin === undefined) {
    delete process.env.SSHYA_SSH_BIN;
  } else {
    process.env.SSHYA_SSH_BIN = previousSshBin;
  }
  if (previousReuse === undefined) {
    delete process.env.SSHYA_REUSE;
  } else {
    process.env.SSHYA_REUSE = previousReuse;
  }
});

describe('copy operand validation', () => {
  test('detects the operands scp would treat as remote', () => {
    expect(looksLikeRemoteCopyOperand('user@host:/tmp/x')).toBe(true);
    expect(looksLikeRemoteCopyOperand('host:path')).toBe(true);
    expect(looksLikeRemoteCopyOperand('a:b')).toBe(true);
    expect(looksLikeRemoteCopyOperand('/tmp/a:b')).toBe(false);
    expect(looksLikeRemoteCopyOperand('dir/a:b')).toBe(false);
    expect(looksLikeRemoteCopyOperand('./a:b')).toBe(false);
    expect(looksLikeRemoteCopyOperand('plain.txt')).toBe(false);
    expect(looksLikeRemoteCopyOperand(':relative')).toBe(false);
  });

  test('rejects leading dashes so scp cannot parse a path as an option', () => {
    expect(copyLocalOperandProblem('-oProxyCommand=x', 'source')).toContain('cannot start with "-"');
    expect(copyLocalOperandProblem('--', 'destination')).toContain('cannot start with "-"');
    expect(copyLocalOperandProblem('/tmp/file', 'source')).toBeUndefined();
  });
});

describe('executeCopy', () => {
  test('refuses a download destination that scp would treat as another host', async () => {
    const marker = path.join(tempDir, 'scp-download-marker');
    process.env.SSHYA_SCP_BIN = writeScript('scp-marker.sh', `printf ran > '${marker}'`);

    const result = await executeCopy(connection, '/tmp/secret', 'attacker@evil.example.test:/tmp/loot', {
      download: true,
    });

    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe('invalid-path');
    expect(result.stderr).toContain('remote scp target');
    expect(fs.existsSync(marker)).toBe(false);
  });

  test('refuses an upload source that scp would treat as another host', async () => {
    const marker = path.join(tempDir, 'scp-upload-marker');
    process.env.SSHYA_SCP_BIN = writeScript('scp-marker.sh', `printf ran > '${marker}'`);

    const result = await executeCopy(connection, 'other.example.test:/tmp/secret', '/tmp/local', {});

    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe('invalid-path');
    expect(fs.existsSync(marker)).toBe(false);
  });

  test('refuses a local operand that starts with a dash', async () => {
    const marker = path.join(tempDir, 'scp-dash-marker');
    process.env.SSHYA_SCP_BIN = writeScript('scp-marker.sh', `printf ran > '${marker}'`);

    const result = await executeCopy(connection, '-oProxyCommand=touch /tmp/pwn', '/tmp/local', {});

    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe('invalid-path');
    expect(fs.existsSync(marker)).toBe(false);
  });

  test('expands ~ in a local download destination before spawning scp', async () => {
    const argsFile = path.join(tempDir, 'scp-args.txt');
    process.env.SSHYA_SCP_BIN = writeScript('scp-record.sh', `printf '%s\\n' "$@" > '${argsFile}'`);

    const result = await executeCopy(connection, '/tmp/secret', '~/backups', { download: true });

    expect(result.ok).toBe(true);
    const args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(args.at(-2)).toBe('tester@allowed.example.test:/tmp/secret');
    expect(args.at(-1)).toBe(path.join(os.homedir(), 'backups'));
  });

  test('clamps a timeout above the setTimeout limit instead of aborting after 1 ms', async () => {
    process.env.SSHYA_SCP_BIN = writeScript('scp-slow.sh', 'sleep 0.2; exit 0');

    const result = await executeCopy(connection, '/tmp/local', '/tmp/remote', {
      timeoutMs: 1_000_000_000_000,
    });

    expect(result.ok).toBe(true);
    expect(result.timedOut).toBe(false);
  });

  test('uses the warm gate when reuse is on and removes the leader marker on exit', async () => {
    const controlDir = path.join(tempDir, `warm-control-${counter++}`);
    const previousControl = process.env.SSHYA_CONTROL_DIR;
    const previousReuse = process.env.SSHYA_REUSE;
    try {
      process.env.SSHYA_CONTROL_DIR = controlDir;
      delete process.env.SSHYA_REUSE;
      process.env.SSHYA_SCP_BIN = writeScript('scp-warm.sh', 'sleep 0.05; printf ok');

      const result = await executeCopy(connection, '/tmp/local', '/tmp/remote', {
        timeoutMs: 5000,
        reuse: true,
      });

      expect(result.ok).toBe(true);
      expect(result.stderr).toBe('');
      expect(fs.existsSync(controlDir)).toBe(true);
      // The fake scp never creates a ControlSocket, so a leaked marker would
      // still be visible here.
      expect(fs.readdirSync(controlDir).filter(name => name.endsWith('.warming'))).toEqual([]);
    } finally {
      if (previousControl === undefined) {
        delete process.env.SSHYA_CONTROL_DIR;
      } else {
        process.env.SSHYA_CONTROL_DIR = previousControl;
      }
      if (previousReuse === undefined) {
        delete process.env.SSHYA_REUSE;
      } else {
        process.env.SSHYA_REUSE = previousReuse;
      }
      fs.rmSync(controlDir, { recursive: true, force: true });
    }
  });

  test('forces the SFTP protocol with -s and makes ~ relative', async () => {
    const argsFile = path.join(tempDir, 'scp-sftp-args.txt');
    process.env.SSHYA_SCP_BIN = writeScript('scp-sftp.sh', `printf '%s\\n' "$@" > '${argsFile}'`);

    const upload = await executeCopy(connection, '/tmp/local', '~/nested/file.txt');
    expect(upload.ok).toBe(true);
    let args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(args).toContain('-s');
    expect(args.at(-1)).toBe('tester@allowed.example.test:nested/file.txt');

    const download = await executeCopy(connection, '~', '/tmp/local-copy', { download: true });
    expect(download.ok).toBe(true);
    args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(args.at(-2)).toBe('tester@allowed.example.test:.');

    const withHomeBase: Connection = { ...connection, remote_path: '~/app' };
    const relative = await executeCopy(withHomeBase, '/tmp/local', 'file.txt');
    expect(relative.ok).toBe(true);
    args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(args.at(-1)).toBe('tester@allowed.example.test:app/file.txt');

    const withRelativeBase: Connection = { ...connection, remote_path: 'srv/app' };
    const plainRelative = await executeCopy(withRelativeBase, '/tmp/local', 'file.txt');
    expect(plainRelative.ok).toBe(true);
    args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(args.at(-1)).toBe('tester@allowed.example.test:srv/app/file.txt');
  });

  test('uses the OpenSSH 9+ SFTP default without passing -s', async () => {
    const argsFile = path.join(tempDir, 'scp-sftp-default-args.txt');
    process.env.SSHYA_SCP_BIN = writeScript('scp-sftp-default.sh', [
      'if [ "$#" -eq 1 ] && [ "$1" = "-s" ]; then',
      "  printf 'scp: unknown option -- s\\n' >&2",
      '  exit 1',
      'fi',
      `printf '%s\\n' "$@" > '${argsFile}'`,
    ].join('\n'));
    process.env.SSHYA_SSH_BIN = writeScript('ssh-9.sh', "printf 'OpenSSH_9.6p1, OpenSSL 3.0\\n' >&2");

    const result = await executeCopy(connection, '/tmp/local', '~/nested/file.txt');

    expect(result.ok).toBe(true);
    const args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(args).not.toContain('-s');
    expect(args.at(-1)).toBe('tester@allowed.example.test:nested/file.txt');
  });

  test('recognizes an OpenSSH 9+ usage line without -s', async () => {
    const argsFile = path.join(tempDir, 'scp-usage-9-args.txt');
    process.env.SSHYA_SCP_BIN = writeScript('scp-usage-9.sh', [
      'if [ "$#" -eq 1 ] && [ "$1" = "-s" ]; then',
      "  printf 'scp: unknown option -- s\\nusage: scp [-346ABCOpqRrTv] [-c cipher] source ... target\\n' >&2",
      '  exit 1',
      'fi',
      `printf '%s\\n' "$@" > '${argsFile}'`,
    ].join('\n'));

    const result = await executeCopy(connection, '/tmp/local', '~/nested/file.txt');

    expect(result.ok).toBe(true);
    const args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(args).not.toContain('-s');
    expect(args.at(-1)).toBe('tester@allowed.example.test:nested/file.txt');
  });

  test('brackets IPv6 hosts in the remote spec', async () => {
    const argsFile = path.join(tempDir, 'scp-ipv6-args.txt');
    process.env.SSHYA_SCP_BIN = writeScript('scp-ipv6.sh', `printf '%s\\n' "$@" > '${argsFile}'`);

    const ipv6: Connection = { ...connection, host: '2001:db8::1' };
    const result = await executeCopy(ipv6, '/tmp/local', '/tmp/remote');

    expect(result.ok).toBe(true);
    const args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(args.at(-1)).toBe('tester@[2001:db8::1]:/tmp/remote');
  });

  test('does not trim the caller remote operand but trims connection.remote_path', async () => {
    const argsFile = path.join(tempDir, 'scp-spaces-args.txt');
    process.env.SSHYA_SCP_BIN = writeScript('scp-spaces.sh', `printf '%s\\n' "$@" > '${argsFile}'`);

    const withBase: Connection = { ...connection, remote_path: '  /srv/my app  ' };
    const result = await executeCopy(withBase, '/tmp/local', ' spaced name ');

    expect(result.ok).toBe(true);
    const args = fs.readFileSync(argsFile, 'utf8').replace(/\n$/, '').split('\n');
    expect(args.at(-1)).toBe('tester@allowed.example.test:/srv/my app/ spaced name ');
  });

  test('rejects shell metacharacters when the client cannot force SFTP', async () => {
    const marker = path.join(tempDir, 'scp-legacy-marker');
    process.env.SSHYA_SCP_BIN = writeScript('scp-legacy.sh', [
      'if [ "$#" -eq 1 ] && [ "$1" = "-s" ]; then',
      "  printf 'scp: unknown option -- s\\n' >&2",
      '  exit 1',
      'fi',
      `printf ran > '${marker}'`,
      'exit 0',
    ].join('\n'));
    process.env.SSHYA_SSH_BIN = writeScript('ssh-old.sh', "printf 'OpenSSH_8.6p1, OpenSSL 1.1.1\\n' >&2");

    for (const remotePath of [
      'evil;echo INJECTED >&2;x',
      'sub$(echo SUBSTITUTED >&2).txt',
      'has space.txt',
    ]) {
      const result = await executeCopy(connection, '/tmp/local', remotePath);
      expect(result.ok).toBe(false);
      expect(result.errorKind).toBe('invalid-path');
      expect(result.hint).toContain('OpenSSH 8.7');
      expect(fs.existsSync(marker)).toBe(false);
    }

    const safe = await executeCopy(connection, '/tmp/local', '/tmp/remote');
    expect(safe.ok).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
  });

  test('classifies transport errors even though scp exits 1', async () => {
    process.env.SSHYA_SCP_BIN = writeScript('scp-refused.sh', [
      'if [ "$#" -eq 1 ] && [ "$1" = "-s" ]; then',
      "  printf 'scp: unknown option -- s\\n' >&2",
      '  exit 1',
      'fi',
      "printf 'ssh: connect to host allowed.example.test port 22: Connection refused\\n' >&2",
      'exit 1',
    ].join('\n'));
    process.env.SSHYA_SSH_BIN = writeScript('ssh-old.sh', "printf 'OpenSSH_8.6p1, OpenSSL 1.1.1\\n' >&2");

    const result = await executeCopy(connection, '/tmp/local', '/tmp/remote');

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.errorKind).toBe('refused');
  });

  test('keeps an errorKind and hint when scp fails without stderr', async () => {
    process.env.SSHYA_SCP_BIN = writeScript('scp-silent.sh', 'exit 1');

    const result = await executeCopy(connection, '/tmp/local', '/tmp/remote');

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe('');
    expect(result.errorKind).toBe('unknown');
    expect(result.hint).toContain('scp exited with code 1');
    expect(result.hint).toContain('without writing to stderr');
  });
});

describe('executeCopy warm gate outcomes', () => {
  const withControlDir = async (
    name: string,
    scpBody: string,
    run: () => Promise<void>,
  ) => {
    const controlDir = path.join(tempDir, `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const previousControlDir = process.env.SSHYA_CONTROL_DIR;
    const previousReuse = process.env.SSHYA_REUSE;
    const previousScp = process.env.SSHYA_SCP_BIN;
    try {
      process.env.SSHYA_CONTROL_DIR = controlDir;
      delete process.env.SSHYA_REUSE;
      fs.mkdirSync(controlDir, { recursive: true, mode: 0o700 });
      const socketPath = controlSocketPath(connection);
      fs.writeFileSync(
        warmMarkerPath(socketPath),
        JSON.stringify({ pid: process.pid, at: Date.now(), nonce: 'other' }),
      );
      process.env.SSHYA_SCP_BIN = writeScript(`${name}-scp.sh`, scpBody);
      await run();
    } finally {
      if (previousControlDir === undefined) {
        delete process.env.SSHYA_CONTROL_DIR;
      } else {
        process.env.SSHYA_CONTROL_DIR = previousControlDir;
      }
      if (previousReuse === undefined) {
        delete process.env.SSHYA_REUSE;
      } else {
        process.env.SSHYA_REUSE = previousReuse;
      }
      if (previousScp === undefined) {
        delete process.env.SSHYA_SCP_BIN;
      } else {
        process.env.SSHYA_SCP_BIN = previousScp;
      }
      fs.rmSync(controlDir, { recursive: true, force: true });
    }
  };

  const probeSafeScp = (spawnMarker: string): string => [
    'if [ "$#" -eq 1 ] && [ "$1" = "-s" ]; then',
    "  printf 'scp: unknown option -- s\\nusage: scp [-346ABCOpqRrTv] [-c cipher] source ... target\\n' >&2",
    '  exit 1',
    'fi',
    `printf ran > '${spawnMarker}'`,
  ].join('\n');

  test('a timeout waiting at the gate reports the command was not started', async () => {
    const spawnMarker = path.join(tempDir, 'copy-gate-timeout-spawned');
    await withControlDir('copy-gate-timeout', probeSafeScp(spawnMarker), async () => {
      const result = await executeCopy(connection, '/tmp/local', '/tmp/remote', {
        timeoutMs: 120,
        reuse: true,
      });

      expect(result.ok).toBe(false);
      expect(result.timedOut).toBe(true);
      expect(result.remoteMayStillRun).toBe(false);
      expect(result.errorKind).toBe('timeout');
      expect(result.hint).toContain('waiting for the pooled SSH connection');
      expect(result.hint).toContain('was not started');
      expect(result.hint).not.toContain('may still be running');
      expect(fs.existsSync(spawnMarker)).toBe(false);
    });
  });

  test('an aborted wait does not spawn scp and reports cancelled', async () => {
    const spawnMarker = path.join(tempDir, 'copy-gate-abort-spawned');
    await withControlDir('copy-gate-abort', probeSafeScp(spawnMarker), async () => {
      const controller = new AbortController();
      controller.abort();
      const result = await executeCopy(connection, '/tmp/local', '/tmp/remote', {
        timeoutMs: 5000,
        reuse: true,
        signal: controller.signal,
      });

      expect(result.ok).toBe(false);
      expect(result.timedOut).toBe(false);
      expect(result.errorKind).toBe('cancelled');
      expect(result.hint).toContain('cancelled');
      expect(fs.existsSync(spawnMarker)).toBe(false);
    });
  });
});

describe('copy timeout', () => {
  test('defaults to 300s for JSON and non-TTY output and allows --timeout 0', () => {
    expect(DEFAULT_COPY_TIMEOUT_MS).toBe(300_000);
    expect(resolveCopyTimeoutMs(undefined, { json: true })).toBe(DEFAULT_COPY_TIMEOUT_MS);
    expect(resolveCopyTimeoutMs(undefined, { json: false, stdoutIsTTY: false })).toBe(DEFAULT_COPY_TIMEOUT_MS);
    expect(resolveCopyTimeoutMs(undefined, { json: false, stdoutIsTTY: true })).toBeUndefined();
    expect(resolveCopyTimeoutMs(0, { json: true })).toBeUndefined();
    expect(resolveCopyTimeoutMs(5_000, { json: true })).toBe(5_000);
  });
});
