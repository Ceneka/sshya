import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Connection } from '../database';

const repoRoot = path.resolve(import.meta.dir, '../..');

let tempDir: string;
let counter = 0;

const writeScript = (name: string, body: string): string => {
  counter += 1;
  const file = path.join(tempDir, `${counter}-${name}`);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};

const nextDbPath = (connections?: Connection[]): string => {
  counter += 1;
  const file = path.join(tempDir, `db-${counter}.json`);
  if (connections) {
    fs.writeFileSync(file, JSON.stringify(connections, null, 2), 'utf8');
  }
  return file;
};

const childEnv = (dbPath: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SSHYA_DB: dbPath,
    SSHYA_LINK_AUTO: '0',
    SSHYA_REUSE: '0',
    ...extra,
  };
  delete env.SSHYA_JSON;
  delete env.SSHYA_MAX_OUTPUT;
  return env;
};

const runCli = (args: string[], dbPath: string, extra: Record<string, string> = {}) =>
  spawnSync(process.execPath, [path.resolve(repoRoot, 'index.ts'), ...args], {
    cwd: repoRoot,
    env: childEnv(dbPath, extra),
    encoding: 'utf8',
  });

interface ErrorPayload {
  ok: boolean;
  error?: string;
  errorKind?: string;
}

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-cli-errors-test-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('pool JSON errors', () => {
  test('close without an alias returns a machine-readable error', () => {
    const result = runCli(['pool', 'close', '--json'], nextDbPath());
    const payload = JSON.parse(result.stdout) as ErrorPayload;

    expect(result.status).toBe(1);
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('invalid_input');
    expect(payload.error).toContain('Specify an alias');
    expect(result.stderr).toBe('');
  });

  test('an unknown action returns a machine-readable error', () => {
    const result = runCli(['pool', 'bogus', '--json'], nextDbPath());
    const payload = JSON.parse(result.stdout) as ErrorPayload;

    expect(result.status).toBe(1);
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('invalid_input');
    expect(payload.error).toContain('Unknown pool action');
    expect(result.stderr).toBe('');
  });
});

describe('reports JSON errors', () => {
  test('show/open/clear of a missing report exit 1 with a JSON error', () => {
    const dbPath = nextDbPath();
    for (const action of ['show', 'open', 'clear']) {
      const result = runCli(['reports', action, 'nope', '--json'], dbPath);
      const payload = JSON.parse(result.stdout) as ErrorPayload;

      expect(result.status).toBe(1);
      expect(payload.ok).toBe(false);
      expect(payload.errorKind).toBe('not_found');
      expect(payload.error).toContain('No report with id');
      expect(result.stderr).toBe('');
    }
  });
});

describe('import JSON errors', () => {
  test('missing file argument exits 1 with a JSON error', () => {
    const result = runCli(['import', '--json'], nextDbPath());
    const payload = JSON.parse(result.stdout) as ErrorPayload;

    expect(result.status).toBe(1);
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('invalid_input');
    expect(result.stderr).toBe('');
  });
});

describe('host key flag conflicts', () => {
  test('run/test/copy return a JSON error when both flags are set', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: '127.0.0.1' }]);

    for (const args of [
      ['run', 'web', '--json', '--accept-new-host-key', '--strict-host-key', '--', 'true'],
      ['test', 'web', '--json', '--accept-new-host-key', '--strict-host-key'],
      ['copy', 'web', '--json', '--accept-new-host-key', '--strict-host-key'],
    ]) {
      const result = runCli(args, dbPath);
      const payload = JSON.parse(result.stdout) as ErrorPayload;

      expect(result.status).toBe(1);
      expect(payload.ok).toBe(false);
      expect(payload.errorKind).toBe('invalid_input');
      expect(result.stderr).toBe('');
    }
  });
});

describe('strict --timeout parsing', () => {
  test('run/test/copy/doctor reject invalid, negative, or empty timeouts', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: '127.0.0.1' }]);

    for (const args of [
      ['run', 'web', '--json', '--timeout', 'soon', '--', 'true'],
      ['run', 'web', '--json', '--timeout', '', '--', 'true'],
      ['run', 'web', '--json', '--timeout', '   ', '--', 'true'],
      ['test', 'web', '--timeout', 'soon', '--json'],
      ['test', 'web', '--timeout', '-2', '--json'],
      ['test', 'web', '--timeout', '', '--json'],
      ['copy', 'web', '--timeout', '', '--json'],
      ['copy', 'web', '--timeout', '   ', '--json'],
      ['doctor', '--timeout', 'soon', '--json'],
      ['doctor', '--timeout', '-2', '--json'],
      ['doctor', '--timeout', '', '--json'],
    ]) {
      const result = runCli(args, dbPath);

      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('--timeout');
    }
  });
});

describe('EPIPE on closed stdout', () => {
  const bigDb = (): string => nextDbPath(Array.from({ length: 400 }, (_, index) => ({
    id: index + 1,
    alias: `host-${index}`,
    user: 'root',
    host: '127.0.0.1',
    remote_path: `/very/long/path/${'x'.repeat(400)}`,
  })));

  const runPipeline = (args: string[], dbPath: string) => {
    const command = `"${process.execPath}" "${path.resolve(repoRoot, 'index.ts')}" ${args.join(' ')} | head -1`;
    return spawnSync('bash', ['-o', 'pipefail', '-c', command], {
      cwd: repoRoot,
      env: childEnv(dbPath),
      encoding: 'utf8',
    });
  };

  test('list --json | head -1 exits 0 without an EPIPE stack', () => {
    const result = runPipeline(['list', '--json'], bigDb());

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('EPIPE');
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('[\n');
  });

  test('export - | head -1 exits 0 without an EPIPE stack', () => {
    const result = runPipeline(['export', '-'], bigDb());

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('EPIPE');
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('[\n');
  });
});

describe('show displays link metadata', () => {
  test('prints Readonly and Link rows when present', () => {
    const dbPath = nextDbPath([
      { id: 1, alias: 'plain', user: 'root', host: 'x' },
      {
        id: 2,
        alias: 'linked',
        user: 'root',
        host: 'y',
        readonly: true,
        link: { source: 'lazybackup', id: 'srv1', name: 'Web server' },
      },
    ]);

    const plain = runCli(['show', 'plain'], dbPath);
    expect(plain.status).toBe(0);
    expect(plain.stdout).not.toContain('Readonly');
    expect(plain.stdout).not.toContain('Link');

    const linked = runCli(['show', 'linked'], dbPath);
    expect(linked.status).toBe(0);
    expect(linked.stdout).toContain('Readonly');
    expect(linked.stdout).toContain('yes');
    expect(linked.stdout).toContain('Link');
    expect(linked.stdout).toContain('lazybackup (Web server)');
  });
});

describe('connect honors SSHYA_SSH_BIN', () => {
  test('spawns the configured binary', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: 'example.test' }]);
    counter += 1;
    const marker = path.join(tempDir, `connect-marker-${counter}`);
    const ssh = writeScript('connect-ssh.sh', `printf connected > '${marker}'; exit 0`);

    const result = runCli(['connect', 'web'], dbPath, { SSHYA_SSH_BIN: ssh });

    expect(result.status).toBe(0);
    expect(fs.readFileSync(marker, 'utf8')).toBe('connected');
  });
});
