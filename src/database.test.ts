import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  addConnection,
  getConnectionByAlias,
  getConnections,
  getStoreLockPath,
  initDB,
  LinkedConnectionError,
  readConnectionsUncached,
  recordConnectionsUsage,
  replaceConnections,
  StoreError,
  upsertConnection,
  withStoreLock,
} from './database';

let previousDb: string | undefined;
let tempDir: string;
let dbPath: string;

const dbSource = path.join(import.meta.dir, 'database.ts');

beforeEach(() => {
  previousDb = process.env.SSHYA_DB;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-db-test-'));
  dbPath = path.join(tempDir, 'sshm.json');
  process.env.SSHYA_DB = dbPath;
});

afterEach(() => {
  if (previousDb === undefined) {
    delete process.env.SSHYA_DB;
  } else {
    process.env.SSHYA_DB = previousDb;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/** Count atomic-store renames (the only way a write can change the store). */
const countStoreWrites = (run: () => void): number => {
  const originalRename = fs.renameSync;
  let writes = 0;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === dbPath) {
      writes += 1;
    }
    return originalRename(from, to);
  }) as typeof fs.renameSync;
  try {
    run();
  } finally {
    fs.renameSync = originalRename;
  }
  return writes;
};

describe('initDB', () => {
  test('does not rewrite an already normalized store', () => {
    fs.writeFileSync(
      dbPath,
      JSON.stringify([{ id: 1, alias: 'lab', user: 'cnk', host: '127.0.0.1', port: '22' }], null, 2),
      'utf8',
    );

    const old = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(dbPath, old, old);

    initDB();

    expect(fs.statSync(dbPath).mtimeMs).toBe(old.getTime());
  });

  test('normalizes a store once when a field needs coercion', () => {
    fs.writeFileSync(
      dbPath,
      JSON.stringify([{ id: 1, alias: 'lab', user: 'cnk', host: '127.0.0.1', port: 22 }], null, 2),
      'utf8',
    );

    initDB();

    const parsed = JSON.parse(fs.readFileSync(dbPath, 'utf8')) as Array<{ port: string }>;
    expect(parsed[0]?.port).toBe('22');
  });

  test('keeps readonly on overwrite unless it is explicitly cleared', () => {
    fs.writeFileSync(
      dbPath,
      JSON.stringify([{ id: 1, alias: 'lab', user: 'cnk', host: '127.0.0.1', readonly: true }], null, 2),
      'utf8',
    );
    initDB();

    // An overwrite that does not mention readonly must not silently unlock it.
    upsertConnection({ alias: 'lab', user: 'cnk', host: '203.0.113.9' }, true);
    expect(getConnectionByAlias('lab')?.readonly).toBe(true);

    upsertConnection({ alias: 'lab', user: 'cnk', host: '203.0.113.9', readonly: false }, true);
    expect(getConnectionByAlias('lab')?.readonly).toBeUndefined();
  });

  test('does not resurrect a store created between its stat and write', () => {
    // Simulate the race: initDB sees a missing file, another process creates
    // the store, and the init must not overwrite it with an empty snapshot.
    const originalStat = fs.statSync;
    let first = true;
    // @ts-expect-error test patch: fs.statSync is readonly in the typings
    fs.statSync = ((target: fs.PathLike, options?: unknown) => {
      if (String(target) === dbPath && first) {
        first = false;
        const error = new Error('missing') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      // @ts-expect-error passthrough overloads
      return originalStat(target, options);
    }) as typeof fs.statSync;
    try {
      fs.writeFileSync(dbPath, JSON.stringify([{ id: 1, alias: 'mine', user: 'u', host: 'h' }], null, 2));
      initDB();
    } finally {
      // @ts-expect-error test patch: restore the real implementation
      fs.statSync = originalStat;
    }
    expect(getConnections().map(connection => connection.alias)).toEqual(['mine']);
  });
});

describe('usage tracking', () => {
  test('records several aliases with one store write', () => {
    initDB();
    upsertConnection({ alias: 'a', user: 'cnk', host: '127.0.0.1' });
    upsertConnection({ alias: 'b', user: 'cnk', host: '127.0.0.2' });
    upsertConnection({ alias: 'c', user: 'cnk', host: '127.0.0.3' });

    const writes = countStoreWrites(() => {
      recordConnectionsUsage(['a', 'b']);
    });

    expect(writes).toBe(1);
    const connections = getConnections();
    expect(connections.find(c => c.alias === 'a')?.lastUsed).toBeGreaterThan(0);
    expect(connections.find(c => c.alias === 'b')?.lastUsed).toBeGreaterThan(0);
    expect(connections.find(c => c.alias === 'c')?.lastUsed).toBeUndefined();
  });

  test('does not write the store when no requested alias exists', () => {
    initDB();
    upsertConnection({ alias: 'a', user: 'cnk', host: '127.0.0.1' });

    const writes = countStoreWrites(() => {
      recordConnectionsUsage(['missing']);
    });

    expect(writes).toBe(0);
  });

  test('throttles repeated usage within a minute', () => {
    initDB();
    upsertConnection({ alias: 'a', user: 'cnk', host: '127.0.0.1' });

    expect(countStoreWrites(() => recordConnectionsUsage(['a']))).toBe(1);
    expect(countStoreWrites(() => recordConnectionsUsage(['a']))).toBe(0);

    // Once lastUsed is older than the throttle, the next call writes again.
    const stored = JSON.parse(fs.readFileSync(dbPath, 'utf8')) as Array<{ lastUsed?: number }>;
    stored[0]!.lastUsed = Date.now() - 120_000;
    fs.writeFileSync(dbPath, JSON.stringify(stored, null, 2));

    expect(countStoreWrites(() => recordConnectionsUsage(['a']))).toBe(1);
  });

  test('is best effort when the store cannot be written', () => {
    initDB();
    upsertConnection({ alias: 'a', user: 'cnk', host: '127.0.0.1' });

    const originalRename = fs.renameSync;
    fs.renameSync = ((from: fs.PathLike) => {
      const error = new Error('read-only') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      throw error;
    }) as typeof fs.renameSync;
    try {
      expect(() => recordConnectionsUsage(['a'])).not.toThrow();
    } finally {
      fs.renameSync = originalRename;
    }
    expect(getConnectionByAlias('a')?.lastUsed).toBeUndefined();
  });
});

describe('atomic writes', () => {
  test('a failed rename keeps the previous store and never pollutes the cache', () => {
    initDB();
    addConnection('mine', 'u', 'h');
    const before = fs.readFileSync(dbPath, 'utf8');

    const originalRename = fs.renameSync;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === dbPath) {
        const error = new Error('no space left on device') as NodeJS.ErrnoException;
        error.code = 'ENOSPC';
        throw error;
      }
      return originalRename(from, to);
    }) as typeof fs.renameSync;

    try {
      expect(() => addConnection('new', 'u', 'h')).toThrow(StoreError);
    } finally {
      fs.renameSync = originalRename;
    }

    expect(fs.readFileSync(dbPath, 'utf8')).toBe(before);
    expect(getConnections().map(connection => connection.alias)).toEqual(['mine']);
    expect(fs.readdirSync(tempDir).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  test('writes the store atomically with 0600 permissions', () => {
    initDB();
    addConnection('mine', 'u', 'h');
    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(tempDir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(fs.readFileSync(dbPath, 'utf8'))).toHaveLength(1);
  });
});

describe('store lock', () => {
  test('parallel subprocess adds all persist', () => {
    initDB();
    const aliases = Array.from({ length: 8 }, (_, index) => `par-${index}`);
    const children = aliases.map(alias => {
      const script = `const { addConnection } = await import(${JSON.stringify(dbSource)}); addConnection(${JSON.stringify(alias)}, "u", "h");`;
      return Bun.spawn([process.execPath, '-e', script], {
        env: { ...process.env, SSHYA_DB: dbPath, HOME: tempDir },
        stdout: 'pipe',
        stderr: 'pipe',
      });
    });

    return Promise.all(children.map(async child => {
      const code = await child.exited;
      if (code !== 0) {
        throw new Error(`child failed (${code}): ${await new Response(child.stderr).text()}`);
      }
    })).then(() => {
      expect(getConnections().map(connection => connection.alias).sort()).toEqual(aliases.sort());
    });
  });

  test('a lock left by a dead process is stolen immediately', () => {
    initDB();
    // A pid that cannot exist, with a fresh timestamp: liveness wins over age.
    fs.writeFileSync(getStoreLockPath(), JSON.stringify({ pid: 2_147_483_647, nonce: 'dead', at: Date.now() }));

    addConnection('after-steal', 'u', 'h');
    expect(getConnections().map(connection => connection.alias)).toEqual(['after-steal']);
    expect(fs.existsSync(getStoreLockPath())).toBe(false);
  });

  test('a live owner makes the lock wait and then fail with store_locked', () => {
    initDB();
    const lockPath = getStoreLockPath();
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: 'other', at: Date.now() }));

    try {
      const error = (() => {
        try {
          withStoreLock(() => 1, { timeoutMs: 80 });
          return undefined;
        } catch (err) {
          return err;
        }
      })();
      expect(error).toBeInstanceOf(StoreError);
      expect((error as StoreError).errorKind).toBe('store_locked');
    } finally {
      fs.rmSync(lockPath, { force: true });
    }
  });

  test('release only removes the matching nonce', () => {
    initDB();
    const lockPath = getStoreLockPath();
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: 'someone-else', at: Date.now() }));
    try {
      expect(() => withStoreLock(() => 2, { timeoutMs: 80 })).toThrow(StoreError);
    } finally {
      expect(fs.existsSync(lockPath)).toBe(true);
      fs.rmSync(lockPath, { force: true });
    }
  });
});

describe('corrupt stores', () => {
  const cases: Array<[string, string]> = [
    ['an object', '{}'],
    ['null entry', '[null]'],
    ['truncated JSON', '[{"id":1,"alias":"a"'],
    ['missing fields', '[{"id":1}]'],
  ];

  for (const [name, content] of cases) {
    test(`${name} raises store_invalid and is never overwritten`, () => {
      fs.writeFileSync(dbPath, content);

      const readError = (() => {
        try {
          getConnections();
          return undefined;
        } catch (err) {
          return err;
        }
      })();
      expect(readError).toBeInstanceOf(StoreError);
      expect((readError as StoreError).errorKind).toBe('store_invalid');
      expect((readError as StoreError).message).toContain(dbPath);

      expect(() => addConnection('new', 'u', 'h')).toThrow(StoreError);
      expect(fs.readFileSync(dbPath, 'utf8')).toBe(content);
    });
  }

  test('a directory at SSHYA_DB raises io_error', () => {
    fs.rmSync(dbPath, { force: true });
    fs.mkdirSync(dbPath);
    expect(() => getConnections()).toThrow(StoreError);
    try {
      getConnections();
    } catch (err) {
      expect((err as StoreError).errorKind).toBe('io_error');
      expect((err as StoreError).message).toContain(dbPath);
    }
  });

  test('replaceConnections refuses to overwrite an unparsable store', () => {
    fs.writeFileSync(dbPath, '[null]');
    expect(() => replaceConnections([{ id: 1, alias: 'new', user: 'u', host: 'h' }])).toThrow(StoreError);
    expect(fs.readFileSync(dbPath, 'utf8')).toBe('[null]');
  });
});

describe('cache invalidation', () => {
  test('notices a same-size rewrite whose mtime is restored', () => {
    initDB();
    addConnection('lab', 'u', '127.0.0.1');
    expect(getConnectionByAlias('lab')?.host).toBe('127.0.0.1');

    const stat = fs.statSync(dbPath);
    const stored = JSON.parse(fs.readFileSync(dbPath, 'utf8')) as Array<{ host: string }>;
    stored[0]!.host = '127.0.0.2'; // same byte length
    fs.writeFileSync(dbPath, JSON.stringify(stored, null, 2));
    fs.utimesSync(dbPath, stat.atime, stat.mtime);

    expect(getConnectionByAlias('lab')?.host).toBe('127.0.0.2');
  });

  test('notices a rename over the store with the same size and mtime', () => {
    initDB();
    addConnection('lab', 'u', '127.0.0.1');
    const stat = fs.statSync(dbPath);

    const replacement = path.join(tempDir, 'replacement.json');
    fs.writeFileSync(replacement, JSON.stringify([{ id: 1, alias: 'lab', user: 'u', host: '127.0.0.3' }], null, 2));
    fs.utimesSync(replacement, stat.atime, stat.mtime);
    fs.renameSync(replacement, dbPath);

    expect(getConnectionByAlias('lab')?.host).toBe('127.0.0.3');
  });
});

describe('upsertConnection merge', () => {
  test('keeps optional fields that the caller does not provide', () => {
    initDB();
    upsertConnection({
      alias: 'lab',
      user: 'u',
      host: 'h1',
      key_path: '/keys/k',
      port: '2222',
      remote_path: '/srv/app',
      readonly: true,
    });

    upsertConnection({ alias: 'lab', user: 'u', host: 'h2' }, true);
    expect(getConnectionByAlias('lab')).toMatchObject({
      host: 'h2',
      key_path: '/keys/k',
      port: '2222',
      remote_path: '/srv/app',
      readonly: true,
    });

    upsertConnection({ alias: 'lab', user: 'u', host: 'h2', port: '2022' }, true);
    expect(getConnectionByAlias('lab')).toMatchObject({
      key_path: '/keys/k',
      port: '2022',
      remote_path: '/srv/app',
    });
  });

  test('keeps the local overlay on linked entries and still guards their target', () => {
    replaceConnections([{
      id: 1,
      alias: 'web',
      user: 'root',
      host: '10.0.0.1',
      key_path: '/keys/device',
      remote_path: '/srv/web',
      readonly: true,
      link: { source: 'lazybackup', id: 's1', deviceKey: 'SHA256:dev' },
    }]);

    upsertConnection({ alias: 'web', user: 'root', host: '10.0.0.1' }, true);
    expect(getConnectionByAlias('web')).toMatchObject({
      key_path: '/keys/device',
      remote_path: '/srv/web',
      readonly: true,
      link: { id: 's1', deviceKey: 'SHA256:dev' },
    });

    expect(() => upsertConnection({ alias: 'web', user: 'root', host: '10.0.0.2' }, true)).toThrow(LinkedConnectionError);
  });

  test('a fresh read sees a store rewritten by another process', () => {
    initDB();
    addConnection('old', 'u', 'h');
    fs.writeFileSync(dbPath, JSON.stringify([{ id: 1, alias: 'old', user: 'u', host: 'h' }, { id: 2, alias: 'external', user: 'u', host: 'h' }], null, 2));
    expect(readConnectionsUncached().map(connection => connection.alias)).toEqual(['old', 'external']);
  });
});
