import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * End-to-end Ctrl+C / Esc coverage for the real CLI under a pseudo-terminal.
 *
 * `script` (util-linux) provides the PTY that makes stdin/stdout TTYs; without
 * it the CLI correctly refuses to prompt, so the whole suite is skipped on
 * systems that do not have it.
 */

const repoRoot = path.resolve(import.meta.dir, '..');
const hasScript =
  process.platform !== 'win32' &&
  spawnSync('script', ['--version'], { encoding: 'utf8' }).status === 0;

let tempDir: string;
let dbPath: string;
let sshPath: string;
let scpPath: string;
let pathSshDir: string;

const delay = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

const shellQuote = (value: string): string =>
  `'${value.replace(/'/g, `'\\''`)}'`;

const writeExecutable = (file: string, body: string): void => {
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};

/** A stand-in ssh/scp that records its PID and blocks until it is signalled. */
const sleepingStub = (pidFile: string): string =>
  `echo $$ > ${shellQuote(pidFile)}\nexec sleep 30`;

const readPid = (pidFile: string): number | undefined => {
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const killRecorded = (pidFile: string): void => {
  const pid = readPid(pidFile);
  if (pid !== undefined && isAlive(pid)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }
};

const waitForDead = async (pidFile: string, timeoutMs = 8000): Promise<void> => {
  const pid = readPid(pidFile);
  if (pid === undefined) {
    throw new Error(`No pid was recorded in ${pidFile}`);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) {
      return;
    }
    await delay(25);
  }
  throw new Error(`Process ${pid} from ${pidFile} is still alive`);
};

interface PtyResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface PtyRun {
  child: ChildProcessWithoutNullStreams;
  output(): string;
  waitFor(predicate: () => boolean, label: string, timeoutMs?: number): Promise<void>;
  send(data: string): void;
  result: Promise<PtyResult>;
}

const startPty = (
  args: string[],
  env: Record<string, string>,
  stderrPath: string,
  timeoutMs = 15_000,
): PtyRun => {
  const command =
    [process.execPath, ...args].map(shellQuote).join(' ') +
    ` 2>${shellQuote(stderrPath)}`;

  const child = spawn('script', ['-q', '-e', '-c', command, '/dev/null'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      SSHYA_DB: dbPath,
      SSHYA_LINK_AUTO: '0',
      SSHYA_REUSE: '0',
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {
    // `script` may close its stdin before the test sends a key.
  });

  let output = '';
  child.stdout.on('data', (chunk: Buffer | string) => {
    output += chunk.toString();
  });

  const readStderr = (): string => {
    try {
      return fs.readFileSync(stderrPath, 'utf8');
    } catch {
      return '';
    }
  };

  const result = new Promise<PtyResult>((resolve) => {
    let timedOut = false;
    let forced:
      | ReturnType<typeof setTimeout>
      | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      // `close` can lag behind SIGKILL when a grandchild keeps the PTY open.
      forced = setTimeout(() => {
        resolve({
          code: null,
          signal: 'SIGKILL',
          stdout: output,
          stderr: readStderr(),
          timedOut: true,
        });
      }, 2000);
    }, timeoutMs);

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (forced !== undefined) {
        clearTimeout(forced);
      }
      resolve({ code, signal, stdout: output, stderr: readStderr(), timedOut });
    });
  });

  return {
    child,
    output: () => output,
    async waitFor(predicate, label, waitMs = 8000) {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        if (predicate()) {
          return;
        }
        await delay(25);
      }
      throw new Error(`Timed out waiting for ${label}. Output so far:\n${output}`);
    },
    send(data) {
      child.stdin.write(data);
    },
    result,
  };
};

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-cli-cancel-'));
  dbPath = path.join(tempDir, 'sshm.json');
  fs.writeFileSync(
    dbPath,
    JSON.stringify(
      [{ id: 1, alias: 'web', user: 'tester', host: '127.0.0.1', port: '2222' }],
      null,
      2,
    ),
    'utf8',
  );

  sshPath = path.join(tempDir, 'fake-ssh.sh');
  scpPath = path.join(tempDir, 'fake-scp.sh');
  writeExecutable(sshPath, sleepingStub(path.join(tempDir, 'ssh.pid')));
  writeExecutable(scpPath, sleepingStub(path.join(tempDir, 'scp.pid')));

  // `connect` (unlike run) spawns plain `ssh` from PATH.
  pathSshDir = path.join(tempDir, 'bin');
  fs.mkdirSync(pathSshDir);
  writeExecutable(path.join(pathSshDir, 'ssh'), sleepingStub(path.join(tempDir, 'connect.pid')));
});

afterAll(() => {
  for (const name of ['ssh.pid', 'scp.pid', 'connect.pid']) {
    killRecorded(path.join(tempDir, name));
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('CLI cancellation', () => {
  test.skipIf(!hasScript)('run --json exits 130 on Ctrl+C, keeps stdout clean, and kills ssh', async () => {
    const pidFile = path.join(tempDir, 'ssh.pid');
    const stderrPath = path.join(tempDir, 'run.stderr');
    const pty = startPty(
      ['index.ts', 'run', 'web', '--json', '--no-reuse', '--', 'x'],
      { SSHYA_SSH_BIN: sshPath },
      stderrPath,
    );

    try {
      await pty.waitFor(() => fs.existsSync(pidFile), 'the fake ssh pid file');
      // The stub writes its pid immediately after exec, which can race the
      // CLI's synchronous signal-handler installation on a loaded machine.
      // Give the handler a moment so Ctrl+C is forwarded instead of killing
      // the CLI by default and leaving the stub alive.
      await delay(150);
      pty.send('\u0003');

      const result = await pty.result;
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(130);
      expect(result.stdout).not.toContain('Cancelled by user');
      expect(result.stdout).not.toContain('"ok"');
      expect(result.stderr).not.toContain('Cancelled by user');
      await waitForDead(pidFile);
    } finally {
      pty.child.kill('SIGKILL');
      killRecorded(pidFile);
    }
  }, 20_000);

  test.skipIf(!hasScript)('copy --json exits 130 on Ctrl+C and kills scp', async () => {
    const pidFile = path.join(tempDir, 'scp.pid');
    const stderrPath = path.join(tempDir, 'copy.stderr');
    const pty = startPty(
      ['index.ts', 'copy', 'web', './src', 'remote.txt', '--json'],
      { SSHYA_SCP_BIN: scpPath },
      stderrPath,
    );

    try {
      await pty.waitFor(() => fs.existsSync(pidFile), 'the fake scp pid file');
      await delay(150);
      pty.send('\u0003');

      const result = await pty.result;
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(130);
      expect(result.stdout).not.toContain('Cancelled by user');
      expect(result.stdout).not.toContain('"ok"');
      await waitForDead(pidFile);
    } finally {
      pty.child.kill('SIGKILL');
      killRecorded(pidFile);
    }
  }, 20_000);

  test.skipIf(!hasScript)('connect forwards Ctrl+C to ssh instead of exiting 0', async () => {
    const pidFile = path.join(tempDir, 'connect.pid');
    const stderrPath = path.join(tempDir, 'connect.stderr');
    const pty = startPty(
      ['index.ts', 'connect', 'web'],
      { PATH: `${pathSshDir}:${process.env.PATH ?? ''}` },
      stderrPath,
    );

    try {
      await pty.waitFor(() => fs.existsSync(pidFile), 'the fake ssh pid file');
      await delay(150);
      pty.send('\u0003');

      const result = await pty.result;
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(130);
      await waitForDead(pidFile);
    } finally {
      pty.child.kill('SIGKILL');
      killRecorded(pidFile);
    }
  }, 20_000);

  test.skipIf(!hasScript)('s picker exits 130 with a stderr notice on Esc', async () => {
    const stderrPath = path.join(tempDir, 'picker.stderr');
    const pty = startPty(['s.ts'], {}, stderrPath);

    try {
      await pty.waitFor(
        () => pty.output().includes('Select a connection'),
        'the connection picker',
      );
      pty.send('\u001B');

      const result = await pty.result;
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(130);
      expect(result.stderr).toContain('Cancelled by user.');
      expect(result.stdout).not.toContain('Cancelled by user.');
    } finally {
      pty.child.kill('SIGKILL');
    }
  }, 20_000);

  test.skipIf(!hasScript)('add accepts an empty port and Esc at the post-save test exits 0', async () => {
    const alias = 'empty-port';
    const stderrPath = path.join(tempDir, 'add-empty-port.stderr');
    const pty = startPty(['index.ts', 'add'], {}, stderrPath);

    try {
      await pty.waitFor(() => pty.output().includes('Alias:'), 'the alias prompt');
      pty.send(`${alias}\r`);
      await pty.waitFor(() => pty.output().includes('User:'), 'the user prompt');
      pty.send('\r');
      await pty.waitFor(() => pty.output().includes('Host/IP:'), 'the host prompt');
      pty.send('127.0.0.2\r');
      await pty.waitFor(() => pty.output().includes('Port (optional):'), 'the port prompt');
      pty.send('\r');
      await pty.waitFor(() => pty.output().includes('Path to key (optional):'), 'the key prompt');
      pty.send('\r');
      await pty.waitFor(
        () => pty.output().includes('Remote working directory (optional):'),
        'the remote path prompt',
      );
      pty.send('\r');
      await pty.waitFor(
        () => pty.output().includes('Do you want to test the new connection now?'),
        'the post-save test confirmation',
      );
      // The connection is already saved; cancelling the optional test is not a
      // command failure.
      pty.send('\u001B');

      const result = await pty.result;
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(0);
      expect(result.stderr).not.toContain('Cancelled by user.');

      const saved = (JSON.parse(fs.readFileSync(dbPath, 'utf8')) as Array<{
        alias: string;
        host: string;
        port?: string;
      }>).find(connection => connection.alias === alias);
      expect(saved).toMatchObject({ alias, host: '127.0.0.2' });
      expect(saved?.port).toBeUndefined();
    } finally {
      pty.child.kill('SIGKILL');
    }
  }, 20_000);
});
