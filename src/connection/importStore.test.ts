import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { addConnection, getConnections, initDB, replaceConnections } from '../database';
import type { ConnectionInput } from '../schema';
import { importConnectionsPrompt } from './import';
import { applyImport } from './importStore';

let previousDb: string | undefined;
let tempDir: string;
let dbPath: string;

const entry = (alias: string, overrides: Partial<ConnectionInput> = {}): ConnectionInput => ({
  alias,
  user: 'u',
  host: `${alias}.example.test`,
  ...overrides,
});

beforeEach(() => {
  previousDb = process.env.SSHYA_DB;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-import-test-'));
  dbPath = path.join(tempDir, 'sshm.json');
  process.env.SSHYA_DB = dbPath;
  initDB();
});

afterEach(() => {
  if (previousDb === undefined) {
    delete process.env.SSHYA_DB;
  } else {
    process.env.SSHYA_DB = previousDb;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const countStoreWrites = (run: () => Promise<void>): Promise<number> => {
  const originalRename = fs.renameSync;
  let writes = 0;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === dbPath) {
      writes += 1;
    }
    return originalRename(from, to);
  }) as typeof fs.renameSync;
  return run().finally(() => {
    fs.renameSync = originalRename;
  }).then(() => writes);
};

const aliases = (): string[] => getConnections().map(connection => connection.alias);

describe('applyImport', () => {
  test('error strategy is all-or-nothing on a conflict', async () => {
    addConnection('one', 'u', 'old.example.test');
    const before = fs.readFileSync(dbPath, 'utf8');

    const outcome = await applyImport([
      entry('one', { host: 'new.example.test' }),
      entry('two'),
    ], 'error');

    expect(outcome.ok).toBe(false);
    expect(outcome.errors[0]).toContain('already exists');
    // Nothing was written, so nothing may be reported as imported/updated.
    expect(outcome.imported).toEqual([]);
    expect(outcome.updated).toEqual([]);
    expect(fs.readFileSync(dbPath, 'utf8')).toBe(before);
    expect(aliases()).toEqual(['one']);
  });

  test('detects duplicate aliases inside the file', async () => {
    const outcome = await applyImport([
      entry('dup', { host: 'first.example.test' }),
      entry('dup', { host: 'second.example.test' }),
    ], 'skip');

    expect(outcome.ok).toBe(false);
    expect(outcome.issues[0]).toMatchObject({ alias: 'dup', errorKind: 'duplicate' });
    expect(outcome.imported).toEqual(['dup']);
    expect(getConnections()).toMatchObject([{ alias: 'dup', host: 'first.example.test' }]);
  });

  test('aborts on duplicates with the error strategy', async () => {
    const before = fs.readFileSync(dbPath, 'utf8');
    const outcome = await applyImport([entry('dup'), entry('dup')], 'error');
    expect(outcome.ok).toBe(false);
    expect(fs.readFileSync(dbPath, 'utf8')).toBe(before);
  });

  test('writes the whole import with one store write', async () => {
    const entries = Array.from({ length: 500 }, (_, index) => entry(`bulk-${index}`));
    const writes = await countStoreWrites(async () => {
      const outcome = await applyImport(entries, 'skip');
      expect(outcome.ok).toBe(true);
      expect(outcome.imported).toHaveLength(500);
    });
    expect(writes).toBe(1);
    expect(aliases()).toHaveLength(500);
  });

  test('overwrite merges fields the file does not provide', async () => {
    addConnection('one', 'u', 'old.example.test', '/keys/k', '2222', '/srv/app');
    const outcome = await applyImport([entry('one', { host: 'new.example.test' })], 'overwrite');

    expect(outcome.updated).toEqual(['one']);
    expect(getConnections()[0]).toMatchObject({
      alias: 'one',
      host: 'new.example.test',
      key_path: '/keys/k',
      port: '2222',
      remote_path: '/srv/app',
    });
  });

  test('skips linked connections in every strategy', async () => {
    replaceConnections([{
      id: 1,
      alias: 'web',
      user: 'root',
      host: '10.0.0.1',
      link: { source: 'lazybackup', id: 's1' },
    }]);

    const outcome = await applyImport([entry('web'), entry('local')], 'overwrite');
    expect(outcome.skipped).toEqual(['web']);
    expect(outcome.updated).toEqual([]);
    expect(outcome.issues[0]).toMatchObject({ alias: 'web', errorKind: 'linked_connection' });
    expect(aliases()).toEqual(['web', 'local']);
    expect(getConnections().find(connection => connection.alias === 'web')?.link?.id).toBe('s1');
  });

  test('does not write when nothing changes', async () => {
    addConnection('one', 'u', 'one.example.test');
    const writes = await countStoreWrites(async () => {
      const outcome = await applyImport([entry('one')], 'skip');
      expect(outcome.skipped).toEqual(['one']);
    });
    expect(writes).toBe(0);
  });
});

describe('sshya import CLI wrapper', () => {
  const runImport = async (contents: unknown[], strategy: string): Promise<void> => {
    const file = path.join(tempDir, 'import.json');
    fs.writeFileSync(file, JSON.stringify(contents));
    const previousExit = process.exitCode;
    const originalStdout = process.stdout.write;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await importConnectionsPrompt(file, { strategy: strategy as never, json: true });
    } finally {
      process.stdout.write = originalStdout;
      process.exitCode = previousExit ?? 0;
    }
  };

  test('strategy error aborts before writing when an entry is invalid', async () => {
    addConnection('one', 'u', 'h');
    const before = fs.readFileSync(dbPath, 'utf8');

    await runImport([entry('two'), { alias: '' }], 'error');

    expect(fs.readFileSync(dbPath, 'utf8')).toBe(before);
  });

  test('strategy error aborts on a conflict', async () => {
    addConnection('one', 'u', 'h');
    const before = fs.readFileSync(dbPath, 'utf8');

    await runImport([entry('one'), entry('two')], 'error');

    expect(fs.readFileSync(dbPath, 'utf8')).toBe(before);
    expect(aliases()).toEqual(['one']);
  });
});
