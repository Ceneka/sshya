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
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.SSHYA_JSON;
  delete env.SSHYA_MAX_OUTPUT;
  delete env.SSHYA_LINK_URL;
  delete env.SSHYA_LINK_TOKEN;
  return {
    ...env,
    SSHYA_DB: dbPath,
    SSHYA_LINK_AUTO: '0',
    SSHYA_REUSE: '0',
    ...extra,
  };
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
      const payload = JSON.parse(result.stdout) as { ok: boolean; error: string; errorKind?: string; hint?: string };

      expect(result.status).toBe(1);
      expect(payload.ok).toBe(false);
      expect(payload.errorKind).toBe('usage');
      expect(payload.error).toContain('--timeout');
      expect(payload.hint).toContain('--help');
      expect(result.stderr).toBe('');
    }
  });

  test('human mode keeps Commander stderr for invalid option values', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: '127.0.0.1' }]);
    const result = runCli(['run', 'web', '--timeout', 'soon', '--', 'true'], dbPath);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('--timeout');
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

interface FullErrorPayload {
  ok: boolean;
  error?: string;
  errorKind?: string;
  hint?: string;
  suggestions?: string[];
}

describe('alias_not_found JSON contract', () => {
  test('show/print/update/remove/run/test/copy return errorKind, suggestions, and hint', () => {
    const dbPath = nextDbPath([
      { id: 1, alias: 'alpha', user: 'root', host: '127.0.0.1' },
      { id: 2, alias: 'beta', user: 'root', host: '127.0.0.2' },
    ]);

    const cases: string[][] = [
      ['show', 'alph', '--json'],
      ['print', 'alph', '--json'],
      ['update', 'alph', '--port', '2222', '--json'],
      ['remove', 'alph', '--json'],
      ['run', 'alph', '--json', '--', 'true'],
      ['test', 'alph', '--json'],
      ['copy', 'alph', 'local', 'remote', '--json'],
    ];

    for (const args of cases) {
      const result = runCli(args, dbPath);
      const payload = JSON.parse(result.stdout) as FullErrorPayload;

      expect({ args, status: result.status, stderr: result.stderr }).toEqual({
        args,
        status: 1,
        stderr: '',
      });
      expect({ args, ok: payload.ok, errorKind: payload.errorKind }).toEqual({
        args,
        ok: false,
        errorKind: 'alias_not_found',
      });
      expect(payload.suggestions).toContain('alpha');
      expect(payload.hint).toBe('Run `sshya list` to see aliases');
    }
  });
});

describe('missing input JSON contract', () => {
  test('missing arguments return invalid_input with concrete hints', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: '127.0.0.1' }]);
    const cases: string[][] = [
      ['show', '--json'],
      ['print', '--json'],
      ['add', '--json'],
      ['update', '--json'],
      ['update', 'web', '--json'],
      ['copy', '--json'],
      ['run', 'web', '--json'],
    ];

    for (const args of cases) {
      const result = runCli(args, dbPath);
      const payload = JSON.parse(result.stdout) as FullErrorPayload;

      expect(result.status).toBe(1);
      expect(result.stderr).toBe('');
      expect(payload.ok).toBe(false);
      expect(payload.errorKind).toBe('invalid_input');
      expect(payload.hint).toBeTruthy();
    }
  });
});

describe('add duplicate JSON contract', () => {
  test('returns already_exists and tells CLI users to use --force', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: '127.0.0.1' }]);
    const result = runCli(['add', 'web', 'root@127.0.0.2', '--json'], dbPath);
    const payload = JSON.parse(result.stdout) as FullErrorPayload;

    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('already_exists');
    expect(payload.error).toContain('already exists');
    expect(payload.error).not.toContain('overwrite');
    expect(payload.hint).toBe('Use --force to replace it');
  });
});

describe('import invalid input JSON contract', () => {
  test('malformed JSON, non-array input, and invalid strategy return invalid_input', () => {
    const dbPath = nextDbPath();
    const malformed = path.join(tempDir, `malformed-${++counter}.json`);
    fs.writeFileSync(malformed, '{bad', 'utf8');
    const objectFile = path.join(tempDir, `object-${++counter}.json`);
    fs.writeFileSync(objectFile, '{}', 'utf8');

    for (const args of [
      ['import', malformed, '--json'],
      ['import', objectFile, '--json'],
      ['import', malformed, '--strategy', 'bogus', '--json'],
    ]) {
      const result = runCli(args, dbPath);
      const payload = JSON.parse(result.stdout) as FullErrorPayload;

      expect(result.status).toBe(1);
      expect(result.stderr).toBe('');
      expect(payload.ok).toBe(false);
      expect(payload.errorKind).toBe('invalid_input');
      expect(payload.hint).toBeTruthy();
    }
  });
});

describe('Commander parse errors JSON contract', () => {
  test('unknown option, missing option argument, and unknown command return usage JSON', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: '127.0.0.1' }]);
    const cases: Array<{ args: string[]; hint: string }> = [
      { args: ['list', '--bogus', '--json'], hint: 'Run `sshya list --help`' },
      { args: ['add', '--json', '--port'], hint: 'Run `sshya add --help`' },
      { args: ['bogus', '--json'], hint: 'Run `sshya --help`' },
    ];

    for (const { args, hint } of cases) {
      const result = runCli(args, dbPath);
      const payload = JSON.parse(result.stdout) as FullErrorPayload;

      expect(result.status).toBe(1);
      expect(result.stderr).toBe('');
      expect(payload.ok).toBe(false);
      expect(payload.errorKind).toBe('usage');
      expect(payload.hint).toBe(hint);
    }
  });

  test('SSHYA_JSON=1 enables the same JSON error without --json in argv', () => {
    const result = runCli(['list', '--bogus'], nextDbPath(), { SSHYA_JSON: '1' });
    const payload = JSON.parse(result.stdout) as FullErrorPayload;

    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('usage');
    expect(payload.hint).toBe('Run `sshya list --help`');
  });

  test('human mode keeps the usual Commander stderr message', () => {
    const result = runCli(['list', '--bogus'], nextDbPath());

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain("unknown option '--bogus'");
  });
});
