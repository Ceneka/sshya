import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { DEFAULT_RUN_TIMEOUT_MS, executeSshCommand, resolveRunTimeoutMs } from './run';
import { MAX_TIMEOUT_MS } from '../helpers/timer';
import { SecretError } from '../helpers/secrets';
import { controlSocketPath } from '../helpers/control';
import { warmMarkerPath } from '../helpers/warm';
import type { Connection } from '../database';

const connection: Connection = {
  id: 1,
  alias: 'fake',
  user: 'tester',
  host: '127.0.0.1',
  port: '2222',
};

let previousSshBinary: string | undefined;
let previousJson: string | undefined;
let previousSpillDir: string | undefined;
let previousSpill: string | undefined;
let tempDir: string;
let cliCounter = 0;

const repoRoot = path.resolve(import.meta.dir, '../..');

const writeScript = (name: string, body: string): string => {
  const file = path.join(tempDir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};

/** Fake ssh that executes the remote command line locally with sh -c. */
const writeExecSsh = (name: string): string =>
  writeScript(name, 'for last; do :; done\nexec sh -c "$last"');

const writeCliDb = (): string => {
  cliCounter += 1;
  const dbPath = path.join(tempDir, `cli-db-${cliCounter}.json`);
  fs.writeFileSync(
    dbPath,
    JSON.stringify([{ id: 1, alias: 'prod-api', user: 'tester', host: '127.0.0.1', port: '2222' }], null, 2),
    'utf8',
  );
  return dbPath;
};

const cliEnv = (env: Record<string, string>): NodeJS.ProcessEnv => {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    SSHYA_REUSE: '0',
    ...env,
  };
  delete childEnv.SSHYA_JSON;
  // Keep the default-cap tests independent of the developer's shell.
  delete childEnv.SSHYA_MAX_OUTPUT;
  return childEnv;
};

const runCli = (args: string[], input?: string, env: Record<string, string> = {}) => {
  return spawnSync(process.execPath, [path.resolve(repoRoot, 'index.ts'), ...args], {
    cwd: repoRoot,
    env: cliEnv(env),
    input,
    encoding: 'utf8',
  });
};

const waitFor = async (predicate: () => boolean, timeoutMs: number): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeAll(() => {
  previousSshBinary = process.env.SSHYA_SSH_BIN;
  previousJson = process.env.SSHYA_JSON;
  previousSpillDir = process.env.SSHYA_SPILL_DIR;
  previousSpill = process.env.SSHYA_SPILL;
  delete process.env.SSHYA_JSON;
  delete process.env.SSHYA_SPILL;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-run-test-'));
  process.env.SSHYA_SPILL_DIR = path.join(tempDir, 'spill-out');
});

afterAll(() => {
  if (previousSshBinary === undefined) {
    delete process.env.SSHYA_SSH_BIN;
  } else {
    process.env.SSHYA_SSH_BIN = previousSshBinary;
  }
  if (previousJson === undefined) {
    delete process.env.SSHYA_JSON;
  } else {
    process.env.SSHYA_JSON = previousJson;
  }
  if (previousSpillDir === undefined) {
    delete process.env.SSHYA_SPILL_DIR;
  } else {
    process.env.SSHYA_SPILL_DIR = previousSpillDir;
  }
  if (previousSpill === undefined) {
    delete process.env.SSHYA_SPILL;
  } else {
    process.env.SSHYA_SPILL = previousSpill;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('executeSshCommand', () => {
  test('captures stdout, stderr, and a zero exit code', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('ok.sh', "printf 'hello\\n'; printf 'note\\n' >&2; exit 0");

    const result = await executeSshCommand(connection, 'uptime', { reuse: false });

    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('hello\n');
    expect(result.stderr).toBe('note\n');
    expect(result.reused).toBe(false);
    expect(result.timeoutMs).toBeNull();
    expect(result.errorKind).toBeUndefined();
    expect(result.truncation).toBeUndefined();
  });

  test('strips only the exact OpenSSH ControlSocket race warning for this connection from captured stderr', async () => {
    const controlDir = path.join(tempDir, 'strip-control');
    const previousControlDir = process.env.SSHYA_CONTROL_DIR;
    try {
      process.env.SSHYA_CONTROL_DIR = controlDir;
      const socketPath = controlSocketPath(connection);
      process.env.SSHYA_SSH_BIN = writeScript(
        'mux-warning.sh',
        `printf 'keep this\\nControlSocket ${socketPath} already exists, disabling multiplexing\\nControlSocket /tmp/pool/other already exists, disabling multiplexing\\nkeep that\\n' >&2; printf ok`,
      );

      const result = await executeSshCommand(connection, 'true', { reuse: false });

      expect(result.ok).toBe(true);
      expect(result.stderr).toBe('keep this\nControlSocket /tmp/pool/other already exists, disabling multiplexing\nkeep that\n');
    } finally {
      if (previousControlDir === undefined) {
        delete process.env.SSHYA_CONTROL_DIR;
      } else {
        process.env.SSHYA_CONTROL_DIR = previousControlDir;
      }
    }
  });

  test('leader removes its warm marker when ssh exits, and reuse-off skips the gate', async () => {
    const controlDir = path.join(tempDir, 'warm-control');
    const previousControlDir = process.env.SSHYA_CONTROL_DIR;
    const previousReuse = process.env.SSHYA_REUSE;
    try {
      process.env.SSHYA_CONTROL_DIR = controlDir;
      delete process.env.SSHYA_REUSE;
      process.env.SSHYA_SSH_BIN = writeScript('warm-ssh.sh', 'sleep 0.05; printf ok');

      const pooled = await executeSshCommand(connection, 'true', { timeoutMs: 5000 });
      expect(pooled.ok).toBe(true);
      expect(pooled.stdout).toBe('ok');
      expect(pooled.reused).toBe(false);
      // The fake ssh never creates a ControlSocket; the marker must still be
      // removed when the leader exits instead of being left for followers.
      expect(fs.existsSync(controlDir)).toBe(true);
      expect(fs.readdirSync(controlDir).filter(name => name.endsWith('.warming'))).toEqual([]);

      fs.rmSync(controlDir, { recursive: true, force: true });
      const noReuse = await executeSshCommand(connection, 'true', { reuse: false });
      expect(noReuse.ok).toBe(true);
      expect(fs.existsSync(controlDir)).toBe(false);

      process.env.SSHYA_REUSE = '0';
      const envDisabled = await executeSshCommand(connection, 'true', { reuse: true });
      expect(envDisabled.ok).toBe(true);
      expect(fs.existsSync(controlDir)).toBe(false);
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
      fs.rmSync(controlDir, { recursive: true, force: true });
    }
  });

  test('reports the exit code and classifies auth failures', async () => {
    process.env.SSHYA_SSH_BIN = writeScript(
      'auth.sh',
      "printf 'Permission denied (publickey).\\n' >&2; exit 255",
    );

    const result = await executeSshCommand(connection, 'true', { reuse: false });

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(255);
    expect(result.errorKind).toBe('auth');
    expect(result.hint).toContain('Authentication failed');
  });

  test('caps large output and keeps the tail when asked', async () => {
    process.env.SSHYA_SSH_BIN = writeScript(
      'big.sh',
      "awk 'BEGIN { for (i = 0; i < 5000; i++) printf \"a\" }'",
    );

    const head = await executeSshCommand(connection, 'big', {
      reuse: false,
      maxOutputBytes: 128,
    });
    expect(head.stdoutBytes).toBe(5000);
    expect(head.stdoutTruncated).toBe(true);
    expect(head.stdout).toContain('truncated: showing first 128 B');
    expect(head.stdout).toContain('of 4.9 KiB');

    const tail = await executeSshCommand(connection, 'big', {
      reuse: false,
      maxOutputBytes: 128,
      outputMode: 'tail',
    });
    expect(tail.stdoutTruncated).toBe(true);
    expect(tail.stdout).toContain('truncated: showing last 128 B');
  });

  test('keeps both ends with headtail and reports the mode', async () => {
    process.env.SSHYA_SSH_BIN = writeScript(
      'big-lines.sh',
      "awk 'BEGIN { for (i = 0; i < 500; i++) printf \"line-%03d\\n\", i }'",
    );

    const result = await executeSshCommand(connection, 'big', {
      reuse: false,
      maxOutputBytes: 256,
      outputMode: 'headtail',
    });

    expect(result.stdoutBytes).toBe(4500);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stderrTruncated).toBe(false);
    expect(result.truncation).toBe('headtail');
    expect(result.stdout).toContain('line-000');
    expect(result.stdout).toContain('line-499');
    expect(result.stdout).toContain('[... sshya:');
    expect(result.stdout).not.toContain('line-250');
  });

  test('applies a separate stderr cap and reports stderr truncation', async () => {
    process.env.SSHYA_SSH_BIN = writeScript(
      'noisy-stderr.sh',
      "awk 'BEGIN { for (i = 0; i < 2000; i++) printf \"e\" > \"/dev/stderr\" }'; printf 'ok\\n'",
    );

    const result = await executeSshCommand(connection, 'noisy', {
      reuse: false,
      maxOutputBytes: 512,
      stderrMaxOutputBytes: 64,
      outputMode: 'headtail',
    });

    expect(result.stdout).toBe('ok\n');
    expect(result.stdoutTruncated).toBe(false);
    expect(result.stderrBytes).toBe(2000);
    expect(result.stderrTruncated).toBe(true);
    expect(result.truncation).toBe('headtail');
    expect(result.stderr).toContain('[... sshya: 0 lines / 1.9 KiB omitted');
    expect(result.stderr.length).toBeLessThan(300);
  });

  test('kills the process and reports a timeout', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('slow.sh', 'sleep 10');

    const startedAt = Date.now();
    const result = await executeSshCommand(connection, 'slow', {
      reuse: false,
      timeoutMs: 150,
    });

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.errorKind).toBe('timeout');
    expect(result.timeoutMs).toBe(150);
    expect(Date.now() - startedAt).toBeLessThan(3000);
  });

  test('pipes stdin to the remote process', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('cat.sh', 'cat');

    const result = await executeSshCommand(connection, 'cat', {
      reuse: false,
      stdin: Buffer.from('hola\n'),
    });

    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('hola\n');
  });

  test('streams a readable stdin without buffering it', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('cat-stream.sh', 'cat');

    const result = await executeSshCommand(connection, 'cat', {
      reuse: false,
      stdinStream: Readable.from(['hola\n', 'mundo\n']),
    });

    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('hola\nmundo\n');
  });

  test('ignores stdin when noStdin is set', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('cat-nostdin.sh', 'cat');

    const result = await executeSshCommand(connection, 'cat', {
      reuse: false,
      noStdin: true,
      stdinStream: Readable.from(['hola\n']),
    });

    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('');
  });

  test('settles promptly when a surviving child keeps stdout/stderr open after exit', async () => {
    // Mirrors ControlMaster=auto: the client dies, but a background process it
    // forked (the master) inherited its pipes and keeps them open. `close`
    // never arrives, so waiting for it used to add the SIGKILL grace + settle.
    process.env.SSHYA_SSH_BIN = writeScript(
      'master-pipes.sh',
      [
        "trap '' TERM",
        '( sleep 3 ) &',
        'trap - TERM',
        'exec sleep 60',
      ].join('\n'),
    );

    const startedAt = Date.now();
    const result = await executeSshCommand(connection, 'sleep 60', {
      reuse: false,
      timeoutMs: 500,
    });

    expect(result.timedOut).toBe(true);
    expect(result.errorKind).toBe('timeout');
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });

  test('times out even while the stdin stream stays open', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('cat-idle.sh', 'cat');

    const startedAt = Date.now();
    const result = await executeSshCommand(connection, 'cat', {
      reuse: false,
      // An agent harness can hold stdin open without writing anything.
      stdinStream: new Readable({ read() { /* never pushes */ } }),
      timeoutMs: 150,
    });

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(3000);
  });

  test('swallows EPIPE when the remote command exits before reading inline stdin', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('exit-early.sh', "printf 'done\\n'; exit 0");

    // Larger than the usual 64 KiB pipe buffer so the write actually fails.
    const result = await executeSshCommand(connection, 'cat', {
      reuse: false,
      stdin: Buffer.alloc(1024 * 1024, 'x'),
      timeoutMs: 5000,
    });

    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('done\n');
    expect(result.exitCode).toBe(0);
  });

  test('clamps a timeout above the setTimeout limit instead of aborting after 1 ms', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('short-sleep.sh', 'sleep 0.2; printf ok');

    const result = await executeSshCommand(connection, 'ok', {
      reuse: false,
      timeoutMs: 1_000_000_000_000,
    });

    expect(result.ok).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.timeoutMs).toBe(MAX_TIMEOUT_MS);
  });
});

describe('executeSshCommand warm gate outcomes', () => {
  const withControlDir = async (name: string, run: () => Promise<void>) => {
    const controlDir = path.join(tempDir, `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const previousControlDir = process.env.SSHYA_CONTROL_DIR;
    const previousReuse = process.env.SSHYA_REUSE;
    try {
      process.env.SSHYA_CONTROL_DIR = controlDir;
      delete process.env.SSHYA_REUSE;
      fs.mkdirSync(controlDir, { recursive: true, mode: 0o700 });
      const socketPath = controlSocketPath(connection);
      fs.writeFileSync(
        warmMarkerPath(socketPath),
        JSON.stringify({ pid: process.pid, at: Date.now(), nonce: 'other' }),
      );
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
      fs.rmSync(controlDir, { recursive: true, force: true });
    }
  };

  test('a timeout waiting at the gate reports the command was not started', async () => {
    const spawnMarker = path.join(tempDir, 'gate-timeout-spawned');
    process.env.SSHYA_SSH_BIN = writeScript('gate-timeout-ssh.sh', `printf ran > '${spawnMarker}'`);
    await withControlDir('gate-timeout', async () => {
      const result = await executeSshCommand(connection, 'true', {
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

  test('an aborted wait does not spawn ssh and reports cancelled', async () => {
    const spawnMarker = path.join(tempDir, 'gate-abort-spawned');
    process.env.SSHYA_SSH_BIN = writeScript('gate-abort-ssh.sh', `printf ran > '${spawnMarker}'`);
    await withControlDir('gate-abort', async () => {
      const controller = new AbortController();
      controller.abort();
      const result = await executeSshCommand(connection, 'true', {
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

describe('executeSshCommand secrets', () => {
  test('exports secrets over stdin, keeps user stdin, and redacts captured output', async () => {
    process.env.SSHYA_SSH_BIN = writeExecSsh('secrets-exec.sh');

    const result = await executeSshCommand(connection, 'printf "out:%s" "$TOKEN"; cat', {
      reuse: false,
      secrets: [{ name: 'TOKEN', value: 's3cr3t-token' }],
      stdin: Buffer.from('payload\n'),
    });

    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('out:[REDACTED:TOKEN]payload\n');
    expect(result.secretsRedacted).toBe(true);
    expect(result.remoteCommand).not.toContain('s3cr3t-token');
  });

  test('streams a readable stdin after the header and redacts stderr', async () => {
    process.env.SSHYA_SSH_BIN = writeExecSsh('secrets-stream.sh');

    const result = await executeSshCommand(
      connection,
      'test "$TOKEN" = tokenvalue && cat; printf "%s" "$TOKEN" >&2',
      {
        reuse: false,
        secrets: [{ name: 'TOKEN', value: 'tokenvalue' }],
        stdinStream: Readable.from(['chunk1\n', 'chunk2\n']),
      },
    );

    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('chunk1\nchunk2\n');
    expect(result.stderr).toBe('[REDACTED:TOKEN]');
    expect(result.secretsRedacted).toBe(true);
  });

  test('does not redact values shorter than 4 bytes', async () => {
    process.env.SSHYA_SSH_BIN = writeExecSsh('secrets-short.sh');

    const result = await executeSshCommand(connection, 'printf "%s" "$TOKEN"', {
      reuse: false,
      secrets: [{ name: 'TOKEN', value: 'abc' }],
      stdin: 'ignored',
    });

    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('abc');
    expect(result.secretsRedacted).toBeUndefined();
  });

  test('noStdin still sends the secret header and closes the user stdin', async () => {
    process.env.SSHYA_SSH_BIN = writeExecSsh('secrets-nostdin.sh');

    const result = await executeSshCommand(connection, 'test "$TOKEN" = tok && cat', {
      reuse: false,
      secrets: [{ name: 'TOKEN', value: 'tok' }],
      noStdin: true,
      stdinStream: Readable.from(['hola\n']),
      stdin: 'also-dropped',
    });

    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('');
  });

  test('rejects secrets with tty: true', async () => {
    let error: unknown;
    try {
      await executeSshCommand(connection, 'true', {
        reuse: false,
        tty: true,
        secrets: [{ name: 'TOKEN', value: 'tok' }],
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(SecretError);
    expect((error as SecretError).errorKind).toBe('invalid_input');
    expect((error as SecretError).hint).toContain('tty');
  });
});

describe('background jobs', () => {
  /** Like real ssh: returns only once every holder of the remote stdout/stderr is gone. */
  const writeWaitingSsh = (): string =>
    writeScript('waiting-ssh', 'for last; do :; done\n( sh -c "$last" 2>&1 1>&4 | cat >&2 ) 4>&1 | cat');
  const LEFTOVER = 'cd / && sleep 20 >/dev/null 2>&1 </dev/null &';

  const withSsh = async <T>(run: () => Promise<T>): Promise<T> => {
    const previous = process.env.SSHYA_SSH_BIN;
    process.env.SSHYA_SSH_BIN = writeWaitingSsh();
    try {
      return await run();
    } finally {
      if (previous === undefined) delete process.env.SSHYA_SSH_BIN;
      else process.env.SSHYA_SSH_BIN = previous;
    }
  };

  test('returns with the real exit code instead of waiting for the job', async () => {
    const result = await withSsh(() => executeSshCommand(connection, `${LEFTOVER} echo out; echo err >&2; exit 3`, { reuse: false, timeoutMs: 15_000 }));
    expect(result).toMatchObject({ ok: false, exitCode: 3, stdout: 'out\n', stderr: 'err\n', timedOut: false, backgroundJob: true });
    expect(result.hint).toContain('background job');
    expect(result.remoteCommand).not.toContain('__sshya_exit');
    expect(result.durationMs).toBeLessThan(8_000);
  }, 20_000);

  test('keeps output from jobs that are still writing', async () => {
    const result = await withSsh(() => executeSshCommand(
      connection, '(for i in 1 2 3; do sleep 1; echo "tick $i"; done) & echo started', { reuse: false, timeoutMs: 15_000 }));
    expect(result).toMatchObject({ ok: true, exitCode: 0, stdout: 'started\ntick 1\ntick 2\ntick 3\n' });
    expect(result.backgroundJob).toBeUndefined();
  }, 20_000);

  test('covers scripts sent over inline stdin', async () => {
    const result = await withSsh(() => executeSshCommand(connection, 'sh -s', { stdin: `${LEFTOVER}\necho sent\n`, reuse: false, timeoutMs: 15_000 }));
    expect(result).toMatchObject({ ok: true, stdout: 'sent\n', backgroundJob: true });
  }, 20_000);

  test('an ampersand in an argument changes nothing', async () => {
    const result = await withSsh(() => executeSshCommand(connection, "echo 'a=1&b=2'", { reuse: false }));
    expect(result).toMatchObject({ ok: true, stdout: 'a=1&b=2\n', stderr: '' });
    expect(result.backgroundJob).toBeUndefined();
  });

  test('streamed CLI output passes through without the mark, however large', () => {
    const env = { SSHYA_DB: writeCliDb(), SSHYA_SSH_BIN: writeWaitingSsh() };
    const big = runCli(['run', 'prod-api', 'seq 1 60000 & wait; echo done'], undefined, env);
    expect(big.status).toBe(0);
    expect(big.stdout).toBe(`${Array.from({ length: 60_000 }, (_, i) => i + 1).join('\n')}\ndone\n`);
    expect(big.stderr).toBe('');

    const left = runCli(['run', 'prod-api', `${LEFTOVER} echo started`], undefined, env);
    expect(left).toMatchObject({ status: 0, stdout: 'started\n' });
    expect(left.stderr).toContain('background job');
  }, 20_000);
});

describe('run-many CLI', () => {
  const fleet = () => {
    const dbPath = writeCliDb();
    fs.writeFileSync(dbPath, JSON.stringify(['web', 'db', 'cache'].map((alias, i) => ({ id: i + 1, alias, user: 'tester', host: `${alias}.test` }))));
    // Runs the command locally with $H set to the target host; cache.test refuses.
    const ssh = writeScript('fleet-ssh', 'for last; do t=$prev; prev=$last; done\nexport H=${t#*@}\n[ "$H" = cache.test ] && { echo "ssh: connect to host cache.test port 22: Connection refused" >&2; exit 255; }\nexec sh -c "$last"');
    return { SSHYA_DB: dbPath, SSHYA_SSH_BIN: ssh };
  };

  test('prints one block per host in the given order and fails if any host failed', () => {
    const result = runCli(['run-many', 'db,cache,web,db,wbe', 'echo', '--', '$H'], undefined, fleet());
    expect(result.status).toBe(1);
    const blocks = result.stdout.split(/^== /m).slice(1);
    expect(blocks.map(block => block.split(' ')[0])).toEqual(['db', 'cache', 'web', 'wbe']);
    expect(blocks[0]).toContain('(ok)\n');
    expect(blocks[0]).toContain('db.test');
    expect(blocks[1]).toContain('failed: refused, exit 255');
    expect(blocks[1]).toContain('Hint:');
    expect(blocks[3]).toContain('alias_not_found');
  });

  test('leaves command flags to the remote command and reports JSON', () => {
    const env = fleet();
    const result = runCli(['run-many', '--json', 'web,db', 'printf', '%s', '--json'], undefined, env);
    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload).toMatchObject({ ok: true, summary: { total: 2, succeeded: 2, failed: 0 } });
    expect(payload.results.map((host: { alias: string; stdout: string }) => [host.alias, host.stdout])).toEqual([['web', '--json'], ['db', '--json']]);
    const stored = JSON.parse(fs.readFileSync(env.SSHYA_DB, 'utf8')) as Array<{ alias: string; lastUsed?: number }>;
    expect(stored.filter(entry => entry.lastUsed).map(entry => entry.alias)).toEqual(['web', 'db']);
  });

  test('rejects a missing command', () => {
    const result = runCli(['run-many', '--json', 'web'], undefined, fleet());
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, errorKind: 'invalid_input' });
  });
});

describe('resolveRunTimeoutMs', () => {
  test('defaults to 120s for JSON or non-TTY output', () => {
    expect(resolveRunTimeoutMs(undefined, { json: true, stdoutIsTTY: true })).toBe(DEFAULT_RUN_TIMEOUT_MS);
    expect(resolveRunTimeoutMs(undefined, { json: false, stdoutIsTTY: false })).toBe(DEFAULT_RUN_TIMEOUT_MS);
  });

  test('leaves interactive runs without a timeout', () => {
    expect(resolveRunTimeoutMs(undefined, { json: false, stdoutIsTTY: true })).toBeUndefined();
  });

  test('honors an explicit timeout and treats 0 as disabled', () => {
    expect(resolveRunTimeoutMs('2', { json: true, stdoutIsTTY: true })).toBe(2000);
    expect(resolveRunTimeoutMs('0.25', { json: true, stdoutIsTTY: true })).toBe(250);
    expect(resolveRunTimeoutMs('0', { json: true, stdoutIsTTY: true })).toBeUndefined();
  });
});

describe('run CLI for agents', () => {
  test('refuses a fuzzy alias in JSON mode and returns suggestions', () => {
    const ssh = writeScript('cli-unused.sh', 'exit 0');

    const result = runCli(
      ['run', 'prodap', '--json', '--no-reuse', '--', 'uptime'],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(1);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      error: string;
      suggestions: string[];
    };
    expect(payload.ok).toBe(false);
    expect(payload.error).toBe('Alias not found: prodap');
    expect(payload.suggestions).toContain('prod-api');
  });

  test('applies the 120s default timeout in JSON mode', () => {
    const ssh = writeScript('cli-ok.sh', 'exit 0');

    const result = runCli(
      ['run', 'prod-api', '--json', '--no-reuse', '--', 'uptime'],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as { ok: boolean; timeoutMs: number | null; truncation?: string };
    expect(payload.ok).toBe(true);
    expect(payload.timeoutMs).toBe(DEFAULT_RUN_TIMEOUT_MS);
    expect(payload.truncation).toBeUndefined();
  });

  test('--json caps large output at 16 KiB head+tail by default', () => {
    const ssh = writeScript(
      'cli-headtail.sh',
      "awk 'BEGIN { for (i = 0; i < 20000; i++) printf \"x\" }'",
    );

    const result = runCli(
      ['run', 'prod-api', '--json', '--no-reuse', '--', 'big'],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      stdout: string;
      stdoutBytes: number;
      stdoutTruncated: boolean;
      truncation?: string;
    };
    expect(payload.ok).toBe(true);
    expect(payload.stdoutBytes).toBe(20000);
    expect(payload.stdoutTruncated).toBe(true);
    expect(payload.truncation).toBe('headtail');
    expect(payload.stdout.startsWith('x'.repeat(64))).toBe(true);
    expect(payload.stdout.endsWith('x'.repeat(64))).toBe(true);
    expect(payload.stdout).toContain('[... sshya:');
    expect(payload.stdout.length).toBeLessThan(20000);
  });

  test('--truncate tail and the deprecated --tail alias keep the end', () => {
    const ssh = writeScript(
      'cli-tail.sh',
      "awk 'BEGIN { for (i = 0; i < 20000; i++) printf \"y\" }'",
    );

    for (const modeArgs of [['--truncate', 'tail'], ['--tail']]) {
      const result = runCli(
        ['run', 'prod-api', '--json', '--no-reuse', '--max-output', '64', ...modeArgs, '--', 'big'],
        undefined,
        { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
      );

      expect(result.status).toBe(0);
      const payload = JSON.parse(result.stdout) as { stdout: string; truncation?: string };
      expect(payload.truncation).toBe('tail');
      expect(payload.stdout).toContain('truncated: showing last 64 B');
    }
  });

  test('rejects an invalid --truncate value', () => {
    const ssh = writeScript('cli-unused-truncate.sh', 'exit 0');

    const result = runCli(
      ['run', 'prod-api', '--json', '--no-reuse', '--truncate', 'middle', '--', 'uptime'],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    const payload = JSON.parse(result.stdout) as { ok: boolean; error: string; errorKind?: string; hint?: string };
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('usage');
    expect(payload.error).toContain('head, tail, or headtail');
    expect(payload.hint).toContain('--help');
  });

  test('forwards piped stdin to the remote command', () => {
    const ssh = writeScript('cli-cat.sh', 'cat');

    const result = runCli(
      ['run', 'prod-api', '--json', '--no-reuse', '--', 'cat'],
      'hola\n',
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as { ok: boolean; stdout: string };
    expect(payload.ok).toBe(true);
    expect(payload.stdout).toBe('hola\n');
  });

  test('--no-stdin keeps piped stdin away from the remote command', () => {
    const ssh = writeScript('cli-cat-no-stdin.sh', 'cat');

    const result = runCli(
      ['run', 'prod-api', '--json', '--no-reuse', '--no-stdin', '--', 'cat'],
      'hola\n',
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as { ok: boolean; stdout: string };
    expect(payload.ok).toBe(true);
    expect(payload.stdout).toBe('');
  });

  test('times out and exits 124 while the caller keeps stdin open', async () => {
    const ssh = writeScript('cli-cat-idle.sh', 'cat');
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        path.resolve(repoRoot, 'index.ts'),
        'run',
        'prod-api',
        '--json',
        '--no-reuse',
        '--timeout',
        '0.2',
        '--',
        'cat',
      ],
      cwd: repoRoot,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: cliEnv({ SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() }),
    });

    // Deliberately never write to child.stdin: an agent harness can hold the
    // pipe open without sending anything, and the timeout must still fire.
    const exitCode = await child.exited;
    const payload = JSON.parse(await new Response(child.stdout).text()) as {
      timedOut: boolean;
      timeoutMs: number | null;
    };

    expect(exitCode).toBe(124);
    expect(payload.timedOut).toBe(true);
    expect(payload.timeoutMs).toBe(200);
  });

  test('rejects an invalid --timeout instead of silently disabling the default', () => {
    const ssh = writeScript('cli-unused-timeout.sh', 'exit 0');

    const result = runCli(
      ['run', 'prod-api', '--json', '--no-reuse', '--timeout', 'soon', '--', 'uptime'],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    const payload = JSON.parse(result.stdout) as { ok: boolean; error: string; errorKind?: string; hint?: string };
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('usage');
    expect(payload.error).toContain('--timeout');
    expect(payload.hint).toContain('--help');

    const human = runCli(
      ['run', 'prod-api', '--no-reuse', '--timeout', 'soon', '--', 'uptime'],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );
    expect(human.status).toBe(1);
    expect(human.stdout).toBe('');
    expect(human.stderr).toContain('--timeout');
  });

  test('exits 124 promptly when a surviving holder keeps the client pipes open', () => {
    const ssh = writeScript(
      'cli-master-pipes.sh',
      [
        "trap '' TERM",
        '( sleep 3 ) &',
        'trap - TERM',
        'exec sleep 60',
      ].join('\n'),
    );

    const startedAt = Date.now();
    const result = runCli(
      ['run', 'prod-api', '--json', '--no-reuse', '--timeout', '0.5', '--', 'sleep 60'],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(124);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    const payload = JSON.parse(result.stdout) as {
      timedOut: boolean;
      errorKind?: string;
      remoteMayStillRun?: boolean;
      hint?: string;
    };
    expect(payload.timedOut).toBe(true);
    expect(payload.errorKind).toBe('timeout');
    expect(payload.remoteMayStillRun).toBe(true);
    expect(payload.hint).toContain('stopped waiting locally');
    expect(payload.hint).toContain('may still be running');
  });

  test('--secret-file strips one newline, exports $NAME, and redacts JSON output', () => {
    const ssh = writeExecSsh('cli-secrets-exec.sh');
    const secretFile = path.join(tempDir, 'cli-token.txt');
    fs.writeFileSync(secretFile, 'tok-from-file\n');

    const result = runCli(
      [
        'run', 'prod-api', '--json', '--no-reuse',
        '--secret-file', `TOKEN=${secretFile}`,
        '--', 'test "${#TOKEN}" = 13 && printf "%s" "$TOKEN"',
      ],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      stdout: string;
      secretsRedacted?: boolean;
    };
    expect(payload.ok).toBe(true);
    expect(payload.stdout).toBe('[REDACTED:TOKEN]');
    expect(payload.secretsRedacted).toBe(true);
    expect(result.stdout).not.toContain('tok-from-file');
  });

  test('--secret-env forwards a local env var and fails on a missing one', () => {
    const ssh = writeExecSsh('cli-secrets-env.sh');
    const db = writeCliDb();

    const ok = runCli(
      [
        'run', 'prod-api', '--json', '--no-reuse',
        '--secret-env', 'TOKEN=LOCAL_TOKEN',
        '--', 'test "$TOKEN" = env-secret-value && printf ok',
      ],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: db, LOCAL_TOKEN: 'env-secret-value' },
    );
    expect(ok.status).toBe(0);
    const okPayload = JSON.parse(ok.stdout) as { ok: boolean; stdout: string; secretsRedacted?: boolean };
    expect(okPayload.ok).toBe(true);
    expect(okPayload.stdout).toBe('ok');
    expect(okPayload.secretsRedacted).toBeUndefined();

    const missing = runCli(
      [
        'run', 'prod-api', '--json', '--no-reuse',
        '--secret-env', 'TOKEN=NOT_SET_FOR_SSHYA',
        '--', 'true',
      ],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: db },
    );
    expect(missing.status).toBe(1);
    const missingPayload = JSON.parse(missing.stdout) as { ok: boolean; error: string; errorKind: string };
    expect(missingPayload.ok).toBe(false);
    expect(missingPayload.errorKind).toBe('invalid_input');
    expect(missingPayload.error).toContain('NOT_SET_FOR_SSHYA');
    expect(missing.stderr).toBe('');
  });

  test('a missing secret file returns invalid_input with the path and no content', () => {
    const ssh = writeExecSsh('cli-secrets-missing.sh');
    const missingFile = path.join(tempDir, 'missing-cli-token.txt');

    const result = runCli(
      [
        'run', 'prod-api', '--json', '--no-reuse',
        '--secret-file', `TOKEN=${missingFile}`,
        '--', 'true',
      ],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(1);
    const payload = JSON.parse(result.stdout) as { ok: boolean; error: string; errorKind: string };
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('invalid_input');
    expect(payload.error).toContain(missingFile);
    expect(result.stderr).toBe('');
  });

  test('--tty with secrets is rejected with invalid_input and a hint', () => {
    const ssh = writeExecSsh('cli-secrets-tty.sh');
    const secretFile = path.join(tempDir, 'cli-tty-token.txt');
    fs.writeFileSync(secretFile, 'tty-secret\n');

    const result = runCli(
      [
        'run', 'prod-api', '--json', '--no-reuse', '--tty',
        '--secret-file', `TOKEN=${secretFile}`,
        '--', 'true',
      ],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(1);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      error: string;
      errorKind: string;
      hint?: string;
    };
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('invalid_input');
    expect(payload.hint).toContain('tty');
    expect(result.stderr).toBe('');
  });

  test('piped stdin is forwarded after the secret header, and --no-stdin drops it', () => {
    const ssh = writeExecSsh('cli-secrets-stdin.sh');
    const secretFile = path.join(tempDir, 'cli-stdin-token.txt');
    fs.writeFileSync(secretFile, 'tok\n');
    const db = writeCliDb();

    const forwarded = runCli(
      [
        'run', 'prod-api', '--json', '--no-reuse',
        '--secret-file', `TOKEN=${secretFile}`,
        '--', 'test "$TOKEN" = tok && cat',
      ],
      'hola\n',
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: db },
    );
    expect(forwarded.status).toBe(0);
    const forwardedPayload = JSON.parse(forwarded.stdout) as { ok: boolean; stdout: string };
    expect(forwardedPayload.ok).toBe(true);
    expect(forwardedPayload.stdout).toBe('hola\n');

    const dropped = runCli(
      [
        'run', 'prod-api', '--json', '--no-reuse', '--no-stdin',
        '--secret-file', `TOKEN=${secretFile}`,
        '--', 'test "$TOKEN" = tok && cat',
      ],
      'hola\n',
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: db },
    );
    expect(dropped.status).toBe(0);
    const droppedPayload = JSON.parse(dropped.stdout) as { ok: boolean; stdout: string };
    expect(droppedPayload.ok).toBe(true);
    expect(droppedPayload.stdout).toBe('');
  });

  test('run --help shows the Secrets block', () => {
    const result = spawnSync(process.execPath, [path.resolve(repoRoot, 'index.ts'), 'run', '--help'], {
      cwd: repoRoot,
      env: cliEnv({}),
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Secrets:');
    expect(result.stdout).toContain('--secret-file NAME=PATH');
    expect(result.stdout).toContain('--secret-env NAME[=LOCALVAR]');
    expect(result.stdout).toContain('[REDACTED:NAME]');
    expect(result.stdout).toContain('single quotes');
    expect(result.stdout).toContain('--secret-file TOKEN=/path/to/token');
    expect(result.stdout).toContain('run|exec [options] <alias> [command...]');
    expect(result.stdout).toContain('sshya run web -- uptime');
    expect(result.stdout).toContain('sshya run web ls -la');
  });
});

describe('output CLI', () => {
  test('run --json spills truncated output and output reads, lists, and clears it', () => {
    const spillDir = path.join(tempDir, 'cli-spill');
    const ssh = writeScript(
      'cli-spill.sh',
      "awk 'BEGIN { for (i = 0; i < 1500; i++) printf \"line-%04d\\n\", i; print \"NEEDLE-middle\"; for (i = 1501; i < 3000; i++) printf \"line-%04d\\n\", i }'",
    );
    const db = writeCliDb();
    const run = runCli(
      ['run', 'prod-api', '--json', '--no-reuse', '--max-output', '128', '--', 'big'],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: db, SSHYA_SPILL_DIR: spillDir },
    );

    expect(run.status).toBe(0);
    const payload = JSON.parse(run.stdout) as {
      ok: boolean;
      outputId?: string;
      stdoutTruncated: boolean;
      stdoutPath?: string;
      stderrPath?: string;
      hint?: string;
      stdout: string;
    };
    expect(payload.ok).toBe(true);
    expect(payload.stdoutTruncated).toBe(true);
    expect(payload.outputId).toMatch(/^o[a-z0-9]{6,32}$/);
    const id = payload.outputId!;
    expect(payload.stdoutPath).toBe(path.resolve(spillDir, `${id}.stdout`));
    expect(payload.stderrPath).toBeUndefined();
    expect(fs.existsSync(payload.stdoutPath!)).toBe(true);
    expect(payload.stdout).toContain(`read_output id=${id}`);
    expect(payload.stdout).toContain(`sshya output ${id}`);
    expect(payload.hint).toContain('read_output');
    expect(payload.hint).toContain('grep');
    expect(payload.hint).toContain('offset');

    const grep = runCli(['output', id, '--grep', 'NEEDLE', '--json'], undefined, { SSHYA_SPILL_DIR: spillDir });
    expect(grep.status).toBe(0);
    const grepPayload = JSON.parse(grep.stdout) as {
      ok: boolean;
      matches: number;
      content: string;
      totalLines: number;
    };
    expect(grepPayload.ok).toBe(true);
    expect(grepPayload.matches).toBe(1);
    expect(grepPayload.totalLines).toBe(3000);
    expect(grepPayload.content).toContain('1501\tNEEDLE-middle');

    const range = runCli(
      ['output', id, '--offset', '1500', '--limit', '3', '--json'],
      undefined,
      { SSHYA_SPILL_DIR: spillDir },
    );
    expect(range.status).toBe(0);
    const rangePayload = JSON.parse(range.stdout) as {
      content: string;
      startLine: number;
      endLine: number;
      hasMore: boolean;
      nextOffset?: number;
    };
    expect(rangePayload.startLine).toBe(1500);
    expect(rangePayload.endLine).toBe(1502);
    expect(rangePayload.hasMore).toBe(true);
    expect(rangePayload.nextOffset).toBe(1503);
    expect(rangePayload.content).toContain('1501\tNEEDLE-middle');

    const raw = runCli(['output', id], undefined, { SSHYA_SPILL_DIR: spillDir });
    expect(raw.status).toBe(0);
    expect(raw.stdout.startsWith('line-0000\n')).toBe(true);
    expect(raw.stdout).toContain('NEEDLE-middle');
    expect(raw.stdout).toContain('line-2999\n');

    const listed = runCli(['output', 'list', '--json'], undefined, { SSHYA_SPILL_DIR: spillDir });
    const listPayload = JSON.parse(listed.stdout) as Array<{
      id: string;
      alias: string;
      stdoutLines: number;
    }>;
    expect(listPayload).toHaveLength(1);
    expect(listPayload[0]).toMatchObject({ id, alias: 'prod-api', stdoutLines: 3000 });

    const missing = runCli(['output', 'omissing00001', '--json'], undefined, { SSHYA_SPILL_DIR: spillDir });
    expect(missing.status).toBe(1);
    const missingPayload = JSON.parse(missing.stdout) as {
      ok: boolean;
      errorKind: string;
      hint?: string;
    };
    expect(missingPayload.ok).toBe(false);
    expect(missingPayload.errorKind).toBe('output_not_found');
    expect(missingPayload.hint).toContain('SSHYA_SPILL_TTL');

    const cleared = runCli(['output', 'clear', '--json'], undefined, { SSHYA_SPILL_DIR: spillDir });
    expect(cleared.status).toBe(0);
    expect(JSON.parse(cleared.stdout)).toEqual({ ok: true, removed: 1 });
    const listedAfter = runCli(['output', 'list', '--json'], undefined, { SSHYA_SPILL_DIR: spillDir });
    expect(JSON.parse(listedAfter.stdout)).toEqual([]);
  });
});

describe('run CLI argv parsing', () => {
  const nextOut = (): string => {
    cliCounter += 1;
    return path.join(tempDir, `argv-${cliCounter}.txt`);
  };
  const recordingSsh = (name: string, out: string): string =>
    writeScript(name, `for last; do :; done\nprintf '%s' "$last" > '${out}'\nexit 0`);

  test('runs a command with flags without requiring --', () => {
    const out = nextOut();
    const ssh = recordingSsh('argv-ls.sh', out);
    const result = runCli(
      ['run', 'prod-api', '--json', '--no-reuse', 'ls', '-la'],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as { ok: boolean; command: string; remoteCommand: string };
    expect(payload.ok).toBe(true);
    expect(payload.command).toBe('ls -la');
    expect(payload.remoteCommand).toBe('ls -la');
    expect(fs.readFileSync(out, 'utf8')).toBe('ls -la');
  });

  test('keeps sshya options between the alias and the command', () => {
    const out = nextOut();
    const ssh = recordingSsh('argv-tail.sh', out);
    const result = runCli(
      ['run', 'prod-api', '--json', '--no-reuse', '--timeout', '30', 'tail', '-n', '50', '/var/log/syslog'],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      command: string;
      remoteCommand: string;
      timeoutMs: number | null;
    };
    expect(payload.ok).toBe(true);
    expect(payload.timeoutMs).toBe(30_000);
    expect(payload.command).toBe('tail -n 50 /var/log/syslog');
    expect(payload.remoteCommand).toBe('tail -n 50 /var/log/syslog');
    expect(fs.readFileSync(out, 'utf8')).toBe('tail -n 50 /var/log/syslog');
  });

  test('treats flags after the first command token as part of the remote command', () => {
    const out = nextOut();
    const ssh = recordingSsh('argv-after.sh', out);
    const result = runCli(
      ['run', 'prod-api', '--json', '--no-reuse', 'ls', '--tty'],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as { ok: boolean; command: string; remoteCommand: string };
    expect(payload.ok).toBe(true);
    expect(payload.command).toBe('ls --tty');
    expect(payload.remoteCommand).toBe('ls --tty');
    expect(fs.readFileSync(out, 'utf8')).toBe('ls --tty');

    const jsonAfterOut = nextOut();
    const jsonAfterSsh = recordingSsh('argv-after-json.sh', jsonAfterOut);
    const nonJson = runCli(
      ['run', 'prod-api', '--no-reuse', 'ls', '--json'],
      undefined,
      { SSHYA_SSH_BIN: jsonAfterSsh, SSHYA_DB: writeCliDb() },
    );
    expect(nonJson.status).toBe(0);
    expect(nonJson.stdout).toBe('');
    expect(fs.readFileSync(jsonAfterOut, 'utf8')).toBe('ls --json');
  });

  test('supports the exec alias and --opt=value forms', () => {
    const out = nextOut();
    const ssh = recordingSsh('argv-exec.sh', out);
    const result = runCli(
      ['exec', 'prod-api', '--json', '--no-reuse', '--max-output=64k', 'echo', 'hi'],
      undefined,
      { SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as { ok: boolean; command: string; remoteCommand: string };
    expect(payload.ok).toBe(true);
    expect(payload.command).toBe('echo hi');
    expect(payload.remoteCommand).toBe('echo hi');
    expect(fs.readFileSync(out, 'utf8')).toBe('echo hi');
  });
});

describe('signal forwarding', () => {
  test('relays SIGINT from the CLI to the detached ssh client', async () => {
    const pidFile = path.join(tempDir, 'signal-ssh.pid');
    const marker = path.join(tempDir, 'signal-marker');
    fs.rmSync(marker, { force: true });

    const ssh = writeScript(
      'signal.sh',
      [
        `trap 'echo INT >> "${marker}"; exit 130' INT`,
        `trap 'echo TERM >> "${marker}"; exit 143' TERM`,
        `echo $$ > "${pidFile}"`,
        'sleep 30',
      ].join('\n'),
    );

    const cli = spawn(
      process.execPath,
      [path.resolve(repoRoot, 'index.ts'), 'run', 'prod-api', '--no-reuse', '--', 'sleep 30'],
      {
        cwd: repoRoot,
        env: cliEnv({ SSHYA_SSH_BIN: ssh, SSHYA_DB: writeCliDb() }),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      },
    );
    cli.stdout?.resume();
    cli.stderr?.resume();

    let sshPid: number | undefined;
    try {
      await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', 5000);
      sshPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(Number.isInteger(sshPid)).toBe(true);

      // A terminal sends Ctrl+C to the CLI's process group; ssh lives in its
      // own group because of `detached`, so it only dies if sshya relays it.
      process.kill(-cli.pid!, 'SIGINT');

      const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        resolve => cli.once('exit', (code, signal) => resolve({ code, signal })),
      );
      expect(outcome.signal === 'SIGINT' || outcome.code === 130).toBe(true);

      await waitFor(() => fs.existsSync(marker), 2000);
      expect(fs.readFileSync(marker, 'utf8').trim()).toBe('INT');
      await waitFor(() => !isAlive(sshPid!), 2000);
    } finally {
      if (sshPid !== undefined) {
        try {
          process.kill(sshPid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      if (cli.exitCode === null && cli.signalCode === null) {
        try {
          process.kill(-cli.pid!, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
  }, 10_000);
});
