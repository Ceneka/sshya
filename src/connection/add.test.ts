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

// A rejected add never writes, and read-only paths no longer create the store.
const readDb = (file: string): Connection[] =>
  fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Connection[]) : [];

const runCli = (args: string[], dbPath: string, env: Record<string, string> = {}) => {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    SSHYA_DB: dbPath,
    SSHYA_LINK_AUTO: '0',
    SSHYA_REUSE: '0',
    ...env,
  };
  delete childEnv.SSHYA_JSON;
  delete childEnv.SSHYA_MAX_OUTPUT;
  return spawnSync(process.execPath, [path.resolve(repoRoot, 'index.ts'), ...args], {
    cwd: repoRoot,
    env: childEnv,
    encoding: 'utf8',
  });
};

interface AddPayload {
  ok: boolean;
  saved?: boolean;
  created?: boolean;
  connection?: Connection;
  error?: string;
  errorKind?: string;
  test?: {
    ok: boolean;
    exitCode?: number;
    errorKind?: string;
    hint?: string;
    stderr?: string;
  };
}

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-add-test-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('add/update input validation', () => {
  test('rejects a whitespace-only alias after trimming', () => {
    const dbPath = nextDbPath();
    const result = runCli(['add', '   ', 'root@x', '--json'], dbPath);
    const payload = JSON.parse(result.stdout) as AddPayload;

    expect(result.status).toBe(1);
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('invalid_input');
    expect(payload.error).toContain('Alias is required');
    expect(readDb(dbPath)).toEqual([]);
  });

  test('rejects an empty user or host after trimming', () => {
    for (const [alias, target] of [['web', '   @x'], ['web', 'root@   ']] as const) {
      const dbPath = nextDbPath();
      const result = runCli(['add', alias, target, '--json'], dbPath);
      const payload = JSON.parse(result.stdout) as AddPayload;

      expect(result.status).toBe(1);
      expect(payload.ok).toBe(false);
      expect(payload.errorKind).toBe('invalid_input');
    }
  });

  test('rejects aliases with control characters', () => {
    const dbPath = nextDbPath();
    const result = runCli(['add', 'bad\talias', 'root@x', '--json'], dbPath);
    const payload = JSON.parse(result.stdout) as AddPayload;

    expect(result.status).toBe(1);
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('invalid_input');
    expect(payload.error).toContain('control characters');
  });

  test('rejects non-integer and out-of-range ports', () => {
    for (const port of ['abc', '22.5', '1e3', '0', '70000', '-1']) {
      const dbPath = nextDbPath();
      const result = runCli(['add', 'web', 'root@x', '--port', port, '--json'], dbPath);
      const payload = JSON.parse(result.stdout) as AddPayload;

      expect(result.status).toBe(1);
      expect(payload.ok).toBe(false);
      expect(payload.errorKind).toBe('invalid_input');
      expect(payload.error).toContain('Port must be an integer');
    }
  });

  test('trims a valid alias before saving', () => {
    const dbPath = nextDbPath();
    const result = runCli(['add', '  web  ', 'root@x', '--port', '2222', '--json'], dbPath);
    const payload = JSON.parse(result.stdout) as AddPayload;

    expect(result.status).toBe(0);
    expect(payload.ok).toBe(true);
    expect(payload.connection?.alias).toBe('web');
    expect(payload.connection?.port).toBe('2222');
  });

  test('an empty --port means no port, not port 0', () => {
    const dbPath = nextDbPath();
    const result = runCli(['add', 'web', 'root@x', '--port', '', '--json'], dbPath);
    const payload = JSON.parse(result.stdout) as AddPayload;

    expect(result.status).toBe(0);
    expect(payload.ok).toBe(true);
    expect(payload.connection?.port).toBeUndefined();
    expect(readDb(dbPath)[0]?.port).toBeUndefined();
  });

  test('update --port "" clears the stored port', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: 'x', port: '2222' }]);
    const result = runCli(['update', 'web', '--port', '', '--json'], dbPath);
    const payload = JSON.parse(result.stdout) as AddPayload;

    expect(result.status).toBe(0);
    expect(payload.ok).toBe(true);
    expect(payload.connection?.port).toBeUndefined();
    expect(readDb(dbPath)[0]?.port).toBeUndefined();
  });

  test('a legacy invalid stored port fails clearly unless --port fixes it', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: 'x', port: 'abc' }]);

    const blocked = runCli(['update', 'web', '--user', 'deploy', '--json'], dbPath);
    const blockedPayload = JSON.parse(blocked.stdout) as AddPayload;
    expect(blocked.status).toBe(1);
    expect(blockedPayload.ok).toBe(false);
    expect(blockedPayload.errorKind).toBe('invalid_input');
    expect(blockedPayload.error).toContain("Stored port 'abc' is invalid; pass --port to fix it");
    expect(readDb(dbPath)[0]).toMatchObject({ user: 'root', port: 'abc' });

    const fixed = runCli(['update', 'web', '--port', '2222', '--json'], dbPath);
    const fixedPayload = JSON.parse(fixed.stdout) as AddPayload;
    expect(fixed.status).toBe(0);
    expect(fixedPayload.ok).toBe(true);
    expect(fixedPayload.connection?.port).toBe('2222');
    expect(readDb(dbPath)[0]?.port).toBe('2222');
  });

  test('update applies the same port and alias validation', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: 'x' }]);

    for (const args of [
      ['update', 'web', '--port', '70000', '--json'],
      ['update', 'web', '--port', 'abc', '--json'],
      ['update', 'web', '--new-alias', '   ', '--json'],
      ['update', 'web', '--user', '   ', '--json'],
    ]) {
      const result = runCli(args, dbPath);
      const payload = JSON.parse(result.stdout) as AddPayload;

      expect(result.status).toBe(1);
      expect(payload.ok).toBe(false);
      expect(payload.errorKind).toBe('invalid_input');
    }

    expect(readDb(dbPath)[0]?.port).toBeUndefined();
  });
});

describe('add/update --test JSON payloads', () => {
  const failingSsh = (): string =>
    writeScript('fail-ssh.sh', "printf 'Permission denied (publickey).\\n' >&2; exit 255");
  const workingSsh = (): string => writeScript('ok-ssh.sh', "printf 'ok\\n'; exit 0");

  test('add --test reports a failed test but keeps the saved connection', () => {
    const dbPath = nextDbPath();
    const result = runCli(
      ['add', 'web', 'root@x', '--test', '--json'],
      dbPath,
      { SSHYA_SSH_BIN: failingSsh() },
    );
    const payload = JSON.parse(result.stdout) as AddPayload;

    expect(result.status).toBe(1);
    expect(payload.ok).toBe(false);
    expect(payload.saved).toBe(true);
    expect(payload.created).toBe(true);
    expect(payload.test?.ok).toBe(false);
    expect(payload.test?.exitCode).toBe(255);
    expect(payload.test?.errorKind).toBe('auth');
    expect(payload.test?.stderr).toContain('Permission denied');
    expect(readDb(dbPath).map(connection => connection.alias)).toEqual(['web']);
  });

  test('add --test succeeds with a readable test summary', () => {
    const dbPath = nextDbPath();
    const result = runCli(
      ['add', 'web', 'root@x', '--test', '--json'],
      dbPath,
      { SSHYA_SSH_BIN: workingSsh() },
    );
    const payload = JSON.parse(result.stdout) as AddPayload;

    expect(result.status).toBe(0);
    expect(payload.ok).toBe(true);
    expect(payload.saved).toBe(true);
    expect(payload.test).toEqual({ ok: true, exitCode: 0 });
  });

  test('update --test reports the failure after saving the update', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: 'x' }]);
    const result = runCli(
      ['update', 'web', '--port', '2222', '--test', '--json'],
      dbPath,
      { SSHYA_SSH_BIN: failingSsh() },
    );
    const payload = JSON.parse(result.stdout) as AddPayload & { renamed?: boolean };

    expect(result.status).toBe(1);
    expect(payload.ok).toBe(false);
    expect(payload.saved).toBe(true);
    expect(payload.renamed).toBe(false);
    expect(payload.connection?.port).toBe('2222');
    expect(payload.test?.ok).toBe(false);
    expect(readDb(dbPath)[0]?.port).toBe('2222');
  });
});

describe('add --force on linked connections', () => {
  test('returns errorKind linked_connection', () => {
    const dbPath = nextDbPath([{
      id: 1,
      alias: 'web',
      user: 'root',
      host: 'x',
      link: { source: 'lazybackup', id: 'srv1', name: 'Web' },
    }]);

    const result = runCli(['add', 'web', 'root@y', '--force', '--json'], dbPath);
    const payload = JSON.parse(result.stdout) as AddPayload;

    expect(result.status).toBe(1);
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('linked_connection');
    expect(readDb(dbPath)[0]?.host).toBe('x');
  });
});
