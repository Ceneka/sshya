import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Connection } from '../database';

const repoRoot = path.resolve(import.meta.dir, '../..');

let tempDir: string;
let counter = 0;

const nextDbPath = (connections?: Connection[]): string => {
  counter += 1;
  const file = path.join(tempDir, `db-${counter}.json`);
  if (connections) {
    fs.writeFileSync(file, JSON.stringify(connections, null, 2), 'utf8');
  }
  return file;
};

const runCli = (args: string[], dbPath: string) => {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    SSHYA_DB: dbPath,
    SSHYA_LINK_AUTO: '0',
    SSHYA_REUSE: '0',
  };
  delete childEnv.SSHYA_JSON;
  return spawnSync(process.execPath, [path.resolve(repoRoot, 'index.ts'), ...args], {
    cwd: repoRoot,
    env: childEnv,
    encoding: 'utf8',
  });
};

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-export-test-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('export', () => {
  test('writes an empty array for "-" on an empty store and exits 0', () => {
    const dbPath = nextDbPath();
    const result = runCli(['export', '-'], dbPath);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('[]\n');
    expect(result.stderr).toBe('');
  });

  test('keeps "-" as a raw JSON document with --json', () => {
    const dbPath = nextDbPath();
    const result = runCli(['export', '-', '--json'], dbPath);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
  });

  test('exports the stored connections to stdout', () => {
    const dbPath = nextDbPath([
      { id: 1, alias: 'web', user: 'root', host: 'example.test', port: '2222' },
    ]);
    const result = runCli(['export', '-'], dbPath);

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as Connection[];
    expect(payload).toHaveLength(1);
    expect(payload[0]?.alias).toBe('web');
  });

  test('reports a directory destination as a clean io_error', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: 'x' }]);
    const result = runCli(['export', tempDir, '--json'], dbPath);
    const payload = JSON.parse(result.stdout) as { ok: boolean; errorKind?: string; error?: string };

    expect(result.status).toBe(1);
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('io_error');
    expect(payload.error).toContain('Could not write');
    expect(result.stderr).toBe('');
  });

  test('reports a missing parent directory as a clean io_error', () => {
    const dbPath = nextDbPath([{ id: 1, alias: 'web', user: 'root', host: 'x' }]);
    const destination = path.join(tempDir, 'missing-parent', 'out.json');
    const result = runCli(['export', destination, '--json'], dbPath);
    const payload = JSON.parse(result.stdout) as { ok: boolean; errorKind?: string };

    expect(result.status).toBe(1);
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('io_error');
  });
});

describe('import file reading', () => {
  test('reports a directory source as a clean io_error', () => {
    const dbPath = nextDbPath();
    const result = runCli(['import', tempDir, '--json'], dbPath);
    const payload = JSON.parse(result.stdout) as { ok: boolean; errorKind?: string; error?: string };

    expect(result.status).toBe(1);
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('io_error');
    expect(payload.error).toContain('Could not read');
    expect(result.stderr).toBe('');
  });

  test('reports a missing file with an errorKind instead of a stack', () => {
    const dbPath = nextDbPath();
    const result = runCli(['import', path.join(tempDir, 'missing.json'), '--json'], dbPath);
    const payload = JSON.parse(result.stdout) as { ok: boolean; errorKind?: string; error?: string };

    expect(result.status).toBe(1);
    expect(payload.ok).toBe(false);
    expect(payload.errorKind).toBe('io_error');
    expect(payload.error).toContain('File not found');
    expect(result.stderr).toBe('');
  });

  test('still reads and imports a valid file', () => {
    const dbPath = nextDbPath();
    const source = path.join(tempDir, 'import.json');
    fs.writeFileSync(
      source,
      JSON.stringify([{ alias: 'web', user: 'root', host: 'example.test', port: '2222' }]),
      'utf8',
    );

    const result = runCli(['import', source, '--strategy', 'skip', '--json'], dbPath);
    const payload = JSON.parse(result.stdout) as { ok: boolean; imported: number };

    expect(result.status).toBe(0);
    expect(payload.ok).toBe(true);
    expect(payload.imported).toBe(1);
    const stored = JSON.parse(fs.readFileSync(dbPath, 'utf8')) as Connection[];
    expect(stored[0]?.alias).toBe('web');
  });
});
