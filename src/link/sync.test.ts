import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  addConnection,
  getConnectionByAlias,
  getConnections,
  initDB,
  LinkedConnectionError,
  removeConnection,
  replaceConnections,
  updateConnection,
  type Connection,
} from '../database';
import { loadLinkConfig, readLinkState, readStoredLinkConfig, resolveLocalKeyPath, saveLinkConfig, deleteLinkConfig } from './config';
import { linkRevokeCommand, linkUnsetCommand } from './commands';
import { acquireSyncLockOwner, releaseSyncLock } from './background';
import { fetchLazybackupSnapshot, LinkFetchError, type FetchLike, type LazybackupServer } from './lazybackup';
import { aliasFromName, autoSync, planSync, syncLink } from './sync';
import { ensureDeviceKey, getDeviceKeyPath, publicKeyFingerprint, readDeviceKey } from './deviceKey';
import { execFileSync } from 'child_process';

const ENV_KEYS = ['SSHYA_DB', 'SSHYA_LINK_URL', 'SSHYA_LINK_TOKEN', 'SSHYA_LINK_TTL', 'SSHYA_LINK_AUTO', 'SSHYA_LINK_AUTHORIZE'] as const;
let savedEnv: Record<string, string | undefined>;
let tempDir: string;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-link-test-'));
  process.env.SSHYA_DB = path.join(tempDir, 'sshm.json');
  initDB();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const server = (overrides: Partial<LazybackupServer> = {}): LazybackupServer => ({
  id: 'srv1',
  name: 'Web Prod',
  host: '10.0.0.1',
  port: 22,
  username: 'root',
  authType: 'key',
  systemKeyPath: '/root/.ssh/id_web',
  ...overrides,
});

const noFiles = () => false;
const onlyFiles = (...files: string[]) => (file: string) => files.includes(file);
const home = os.homedir();

describe('aliasFromName', () => {
  test('slugifies free-text names', () => {
    expect(aliasFromName('Web Prod')).toBe('web-prod');
    expect(aliasFromName('  Señal / DB #2 ')).toBe('senal-db-2');
    expect(aliasFromName('api.example.com')).toBe('api.example.com');
    expect(aliasFromName('!!!')).toBe('server');
  });
});

describe('resolveLocalKeyPath', () => {
  test('maps the container mount to ~/.ssh', () => {
    const want = path.join(home, '.ssh', 'id_web');
    expect(resolveLocalKeyPath('/root/.ssh/id_web', undefined, onlyFiles(want))).toBe(want);
  });

  test('falls back to ~/.ssh/<basename> for unknown prefixes', () => {
    const want = path.join(home, '.ssh', 'deploy');
    expect(resolveLocalKeyPath('/srv/keys/deploy', undefined, onlyFiles(want))).toBe(want);
  });

  test('returns undefined when nothing exists locally', () => {
    expect(resolveLocalKeyPath('/root/.ssh/id_web', undefined, noFiles)).toBeUndefined();
  });
});

describe('planSync', () => {
  const opts = { url: 'https://lb.test', exists: onlyFiles(path.join(home, '.ssh', 'id_web')) };

  test('adds new servers with derived alias, port, and key', () => {
    const { next, report } = planSync([], { servers: [server({ port: 2222 })], keys: [] }, opts);
    expect(report.added).toEqual(['web-prod']);
    expect(next[0]).toMatchObject({
      alias: 'web-prod',
      user: 'root',
      host: '10.0.0.1',
      port: '2222',
      key_path: path.join(home, '.ssh', 'id_web'),
      link: { source: 'lazybackup', id: 'srv1', name: 'Web Prod', auth: 'key' },
    });
  });

  test('follows renames and target changes but keeps local overlay fields', () => {
    const local: Connection[] = [{
      id: 7, alias: 'web-prod', user: 'root', host: '10.0.0.1', remote_path: '/srv/app', readonly: true, lastUsed: 42,
      link: { source: 'lazybackup', id: 'srv1' },
    }];
    const { next, report } = planSync(local, { servers: [server({ name: 'Web', host: '10.0.0.9' })], keys: [] }, opts);
    expect(report.updated).toEqual(['web']);
    expect(next[0]).toMatchObject({ id: 7, alias: 'web', host: '10.0.0.9', remote_path: '/srv/app', readonly: true, lastUsed: 42 });
  });

  test('keeps a locally overridden key', () => {
    const local: Connection[] = [{
      id: 1, alias: 'web-prod', user: 'root', host: '10.0.0.1', key_path: '/keys/mine',
      link: { source: 'lazybackup', id: 'srv1', name: 'Web Prod', auth: 'key', localKey: true },
    }];
    const { next, report } = planSync(local, { servers: [server()], keys: [] }, opts);
    expect(next[0]?.key_path).toBe('/keys/mine');
    expect(report.unchanged).toBe(1);
  });

  test('removes linked connections deleted in lazybackup, never local ones', () => {
    const local: Connection[] = [
      { id: 1, alias: 'gone', user: 'u', host: 'h', link: { source: 'lazybackup', id: 'old' } },
      { id: 2, alias: 'mine', user: 'u', host: 'h' },
    ];
    const { next, report } = planSync(local, { servers: [], keys: [] }, opts);
    expect(report.removed).toEqual(['gone']);
    expect(next.map(c => c.alias)).toEqual(['mine']);
  });

  test('adopts a local connection with the same alias and target', () => {
    const local: Connection[] = [{ id: 3, alias: 'web-prod', user: 'root', host: '10.0.0.1', port: '22', remote_path: '/x', lastUsed: 9 }];
    const { next, report } = planSync(local, { servers: [server()], keys: [] }, opts);
    expect(report.adopted).toEqual(['web-prod']);
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ id: 3, remote_path: '/x', lastUsed: 9, link: { id: 'srv1' } });
  });

  test('reports a conflict instead of clobbering a different local target', () => {
    const local: Connection[] = [{ id: 3, alias: 'web-prod', user: 'deploy', host: 'elsewhere' }];
    const { next, report } = planSync(local, { servers: [server()], keys: [] }, opts);
    expect(report.conflicts).toHaveLength(1);
    expect(next).toEqual(local);
  });

  test('disambiguates duplicate names deterministically', () => {
    const servers = [server({ id: 'b', name: 'db' }), server({ id: 'a', name: 'db' })];
    const { next } = planSync([], { servers, keys: [] }, opts);
    expect(next.map(c => [c.link?.id, c.alias])).toEqual([['a', 'db'], ['b', 'db-2']]);
  });

  test('a new duplicate name cannot steal a linked server alias', () => {
    const local: Connection[] = [{
      id: 7,
      alias: 'web',
      user: 'root',
      host: '10.0.0.1',
      link: { source: 'lazybackup', id: 'zzz-old', name: 'Web', auth: 'password' },
    }];
    const snapshot = {
      servers: [
        // New server, smaller id, same display name.
        server({ id: 'aaa-new', name: 'Web', host: '10.0.0.2', authType: 'password', systemKeyPath: null }),
        server({ id: 'zzz-old', name: 'Web', host: '10.0.0.1', authType: 'password', systemKeyPath: null }),
      ],
      keys: [],
    };
    const { next, report } = planSync(local, snapshot, opts);
    expect(next.find(c => c.link?.id === 'zzz-old')?.alias).toBe('web');
    expect(next.find(c => c.link?.id === 'aaa-new')?.alias).toBe('web-2');
    // The existing server did not change at all; only the new one was added.
    expect(report.updated).toEqual([]);
    expect(report.added).toEqual(['web-2']);

    // The resolved alias must keep pointing at the original host.
    const byAlias = new Map(next.map(c => [c.alias, c.host]));
    expect(byAlias.get('web')).toBe('10.0.0.1');
    expect(byAlias.get('web-2')).toBe('10.0.0.2');
  });

  test('the linked alias stays reserved across repeated syncs', () => {
    const snapshot = {
      servers: [
        server({ id: 'aaa-new', name: 'Web', host: '10.0.0.2', authType: 'password', systemKeyPath: null }),
        server({ id: 'zzz-old', name: 'Web', host: '10.0.0.1', authType: 'password', systemKeyPath: null }),
      ],
      keys: [],
    };
    const first = planSync([], snapshot, opts);
    const second = planSync(first.next, snapshot, opts);
    expect(second.report.unchanged).toBe(2);
    expect(second.next.map(c => [c.alias, c.host])).toEqual([
      ['web', '10.0.0.2'],
      ['web-2', '10.0.0.1'],
    ]);
    // The second sync reserved "web" for the server that already owned it.
    expect(second.next.find(c => c.link?.id === 'aaa-new')?.alias).toBe('web');
  });

  test('a duplicate-name suffix belongs to its linked owner too', () => {
    const local: Connection[] = [
      {
        id: 1, alias: 'web', user: 'root', host: '10.0.0.1',
        link: { source: 'lazybackup', id: 'old-a', name: 'Web', auth: 'password' },
      },
      {
        id: 2, alias: 'web-2', user: 'root', host: '10.0.0.2',
        link: { source: 'lazybackup', id: 'old-b', name: 'Web', auth: 'password' },
      },
    ];
    const snapshot = {
      servers: [
        // New server, smaller id, same display name.
        server({ id: 'aaa-new', name: 'Web', host: '10.0.0.3', authType: 'password', systemKeyPath: null }),
        server({ id: 'old-a', name: 'Web', host: '10.0.0.1', authType: 'password', systemKeyPath: null }),
        server({ id: 'old-b', name: 'Web', host: '10.0.0.2', authType: 'password', systemKeyPath: null }),
      ],
      keys: [],
    };

    const { next, report } = planSync(local, snapshot, opts);
    expect(next.map(c => [c.alias, c.host])).toEqual([
      ['web', '10.0.0.1'],
      ['web-2', '10.0.0.2'],
      ['web-3', '10.0.0.3'],
    ]);
    expect(report.updated).toEqual([]);
    expect(report.added).toEqual(['web-3']);

    const second = planSync(next, snapshot, opts);
    expect(second.report.unchanged).toBe(3);
    expect(second.next.map(c => [c.alias, c.host])).toEqual([
      ['web', '10.0.0.1'],
      ['web-2', '10.0.0.2'],
      ['web-3', '10.0.0.3'],
    ]);
  });

  test('a real remote rename frees the old alias for a new server', () => {
    const local: Connection[] = [{
      id: 1, alias: 'web', user: 'root', host: '10.0.0.1',
      link: { source: 'lazybackup', id: 'old', name: 'Web', auth: 'password' },
    }];
    const snapshot = {
      servers: [
        server({ id: 'aaa-new', name: 'Web', host: '10.0.0.2', authType: 'password', systemKeyPath: null }),
        server({ id: 'old', name: 'Database', host: '10.0.0.1', authType: 'password', systemKeyPath: null }),
      ],
      keys: [],
    };

    const { next, report } = planSync(local, snapshot, opts);
    expect(next.map(c => [c.alias, c.host])).toEqual([
      ['database', '10.0.0.1'],
      ['web', '10.0.0.2'],
    ]);
    expect(report.updated).toEqual(['database']);
    expect(report.added).toEqual(['web']);
  });

  test('resolves vault keys by path and warns about pasted or password auth', () => {
    const keyFile = path.join(home, '.ssh', 'vault_key');
    const { next, report } = planSync([], {
      servers: [
        server({ id: 'v', name: 'vault', systemKeyPath: null, sshKeyId: 'k1' }),
        server({ id: 'p', name: 'pasted', systemKeyPath: null, hasPrivateKey: true }),
        server({ id: 'w', name: 'pw', systemKeyPath: null, authType: 'password' }),
      ],
      keys: [{ id: 'k1', privateKeyPath: '/root/.ssh/vault_key' }],
    }, { url: 'x', exists: onlyFiles(keyFile) });
    expect(next.find(c => c.alias === 'vault')?.key_path).toBe(keyFile);
    expect(report.warnings.map(w => [w.alias, w.kind])).toEqual([['pasted', 'inline_key'], ['pw', 'password_auth']]);
  });
});

describe('vault key mapping', () => {
  const vaultServer = server({ id: 'v', name: 'vault', systemKeyPath: null, sshKeyId: 'k1' });

  test('a mapped vault key applies to every server using it', () => {
    const keyFile = path.join(home, '.ssh', 'mine');
    const { next, report } = planSync([], {
      servers: [vaultServer, server({ id: 'v2', name: 'vault2', systemKeyPath: null, sshKeyId: 'k1' })],
      keys: [{ id: 'k1', name: 'LazyBackup', hasPrivateKeyContent: true }],
    }, { url: 'x', vaultKeys: { k1: '~/.ssh/mine' }, exists: onlyFiles(keyFile) });
    expect(next.map(c => c.key_path)).toEqual([keyFile, keyFile]);
    expect(report.warnings).toEqual([]);
  });

  test('warns when the mapped file is missing, and names unmapped keys', () => {
    const missing = planSync([], { servers: [vaultServer], keys: [] }, { url: 'x', vaultKeys: { k1: '/nope' }, exists: noFiles });
    expect(missing.report.warnings[0]?.kind).toBe('missing_key');
    const unmapped = planSync([], { servers: [vaultServer], keys: [{ id: 'k1', name: 'LazyBackup' }] }, { url: 'x', exists: noFiles });
    expect(unmapped.report.warnings[0]).toMatchObject({ kind: 'vault_key' });
    expect(unmapped.report.warnings[0]?.message).toContain('sshya link key k1');
  });
});

describe('linked connection guards', () => {
  beforeEach(() => {
    replaceConnections([{ id: 1, alias: 'web', user: 'root', host: 'h', link: { source: 'lazybackup', id: 'srv1' } }]);
  });

  test('refuses removal and target edits', () => {
    expect(() => removeConnection('web')).toThrow(LinkedConnectionError);
    expect(() => updateConnection('web', 'root', 'other')).toThrow(LinkedConnectionError);
    expect(() => updateConnection('web', 'root', 'h', undefined, undefined, undefined, 'renamed')).toThrow(LinkedConnectionError);
  });

  test('allows local overlay edits and marks a local key', () => {
    updateConnection('web', 'root', 'h', '/keys/k', undefined, '/srv', undefined, true);
    expect(getConnectionByAlias('web')).toMatchObject({
      key_path: '/keys/k', remote_path: '/srv', readonly: true, link: { localKey: true },
    });
    updateConnection('web', 'root', 'h', '', undefined, '/srv');
    expect(getConnectionByAlias('web')?.link?.localKey).toBeUndefined();
  });
});

const jsonResponse = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });

describe('fetchLazybackupSnapshot', () => {
  test('sends bearer and Cloudflare Access headers', async () => {
    const seen: Array<[string, Record<string, string>]> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      seen.push([url, init?.headers as Record<string, string>]);
      return jsonResponse([server()]);
    };
    const snapshot = await fetchLazybackupSnapshot(
      { url: 'https://lb.test', token: 'tok', cfAccessClientId: 'cid', cfAccessClientSecret: 'sec' },
      { fetchImpl },
    );
    expect(snapshot.servers).toHaveLength(1);
    expect(seen[0]?.[0]).toBe('https://lb.test/api/servers');
    expect(seen[0]?.[1]).toMatchObject({ authorization: 'Bearer tok', 'CF-Access-Client-Id': 'cid', 'CF-Access-Client-Secret': 'sec' });
  });

  test('classifies a Cloudflare Access redirect', async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(null, { status: 302, headers: { location: 'https://me.cloudflareaccess.com/cdn-cgi/access/login' } });
    const err = await fetchLazybackupSnapshot({ url: 'https://lb.test' }, { fetchImpl }).catch(e => e);
    expect(err).toBeInstanceOf(LinkFetchError);
    expect(err.errorKind).toBe('link_access_blocked');
  });

  test('classifies a lazybackup 401', async () => {
    const fetchImpl: FetchLike = async () => jsonResponse({ error: 'Unauthorized' }, { status: 401 });
    const err = await fetchLazybackupSnapshot({ url: 'https://lb.test' }, { fetchImpl }).catch(e => e);
    expect(err.errorKind).toBe('link_unauthorized');
  });

  test('rejects malformed rows by name/id instead of silently dropping them', async () => {
    const variants: Array<[string, unknown]> = [
      ['name: null', { id: 's1', name: null, host: '10.0.0.1', username: 'root', authType: 'key' }],
      ['name blank', { id: 's1', name: '  ', host: '10.0.0.1', username: 'root', authType: 'key' }],
      ['host: null', { id: 's1', name: 'Web', host: null, username: 'root', authType: 'key' }],
      ['username missing', { id: 's1', name: 'Web', host: '10.0.0.1', authType: 'key' }],
      ['id empty', { id: '  ', name: 'Web', host: '10.0.0.1', username: 'root', authType: 'key' }],
      ['port zero', { id: 's1', name: 'Web', host: '10.0.0.1', username: 'root', authType: 'key', port: 0 }],
      ['port too large', { id: 's1', name: 'Web', host: '10.0.0.1', username: 'root', authType: 'key', port: 70_000 }],
      ['port not numeric', { id: 's1', name: 'Web', host: '10.0.0.1', username: 'root', authType: 'key', port: 'ssh' }],
      ['not an object', null],
    ];

    for (const [label, row] of variants) {
      const fetchImpl: FetchLike = async url =>
        url.endsWith('/api/servers') ? jsonResponse([row]) : jsonResponse({ storedKeys: [] });
      const err = await fetchLazybackupSnapshot({ url: 'https://lb.test' }, { fetchImpl }).catch(e => e);
      expect(err).toBeInstanceOf(LinkFetchError);
      expect(err.errorKind).toBe('link_bad_response');
      expect(err.message).toContain('invalid server row at index 0');
      if (label !== 'not an object' && label !== 'id empty') {
        expect(err.message).toContain('id "s1"');
      }
    }
  });

  test('trims valid fields and accepts a numeric string port', async () => {
    const fetchImpl: FetchLike = async url => url.endsWith('/api/servers')
      ? jsonResponse([{ id: ' s1 ', name: ' Web ', host: ' 10.0.0.1 ', username: ' root ', authType: 'key', port: '2222' }])
      : jsonResponse({ storedKeys: [] });
    const snapshot = await fetchLazybackupSnapshot({ url: 'https://lb.test' }, { fetchImpl });
    expect(snapshot.servers[0]).toMatchObject({
      id: 's1', name: 'Web', host: '10.0.0.1', username: 'root', port: 2222,
    });
  });

  test('a bad row aborts sync without touching the local store', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    const local: Connection[] = [{
      id: 1,
      alias: 'web',
      user: 'root',
      host: '10.0.0.1',
      lastUsed: 123,
      remote_path: '/srv/app',
      readonly: true,
      link: { source: 'lazybackup', id: 's1', name: 'Web', auth: 'key' },
    }];
    replaceConnections(local);
    const fetchImpl: FetchLike = async url => url.endsWith('/api/servers')
      ? jsonResponse([{ id: 's1', name: null, host: '10.0.0.1', username: 'root', authType: 'key' }])
      : jsonResponse({ storedKeys: [] });

    const err = await syncLink({ fetchImpl, authorize: 'off' }).catch(e => e);
    expect(err).toBeInstanceOf(LinkFetchError);
    expect(err.errorKind).toBe('link_bad_response');
    expect(getConnections()).toEqual(local);
    expect(readLinkState().lastError).toContain('invalid server row');
  });
});

describe('syncLink / autoSync', () => {
  test('writes the store, records state, and respects the TTL', async () => {
    saveLinkConfig({ url: 'https://lb.test/', token: 'tok' });
    expect(fs.statSync(path.join(tempDir, 'link.json')).mode & 0o777).toBe(0o600);
    expect(loadLinkConfig()?.url).toBe('https://lb.test');

    addConnection('mine', 'u', 'h');
    let calls = 0;
    const fetchImpl: FetchLike = async url => {
      if (!url.endsWith('/api/servers')) return jsonResponse({ ok: true, status: 'added' });
      calls++;
      return jsonResponse([server()]);
    };

    const report = await syncLink({ fetchImpl });
    expect(report.added).toEqual(['web-prod']);
    expect(getConnections().map(c => c.alias)).toEqual(['mine', 'web-prod']);
    expect(readLinkState().lastSyncAt).toBeNumber();

    expect(await autoSync({ fetchImpl })).toBeUndefined();
    expect(calls).toBe(1);
  });

  test('autoSync swallows failures and backs off', async () => {
    saveLinkConfig({ url: 'https://lb.test', ttlSeconds: 1 });
    let calls = 0;
    const errors: unknown[] = [];
    const fetchImpl: FetchLike = async () => {
      calls++;
      throw new Error('offline');
    };
    expect(await autoSync({ fetchImpl, onError: e => errors.push(e) })).toBeUndefined();
    expect(await autoSync({ fetchImpl, onError: e => errors.push(e) })).toBeUndefined();
    expect(calls).toBe(1);
    expect(errors).toHaveLength(1);
    expect(readLinkState().lastError).toContain('offline');
  });

  test('SSHYA_LINK_AUTO=0 disables auto-sync', async () => {
    saveLinkConfig({ url: 'https://lb.test' });
    process.env.SSHYA_LINK_AUTO = '0';
    let calls = 0;
    await autoSync({ fetchImpl: async () => { calls++; return jsonResponse([]); } });
    expect(calls).toBe(0);
  });

  test('timeoutMs is one deadline for the whole fetch, not per request', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push(url);
      const delay = url.endsWith('/api/servers') ? 80 : 80;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delay);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        }, { once: true });
      });
      return url.endsWith('/api/servers')
        ? jsonResponse([server({ sshKeyId: 'k1', systemKeyPath: null })])
        : jsonResponse({ storedKeys: [{ id: 'k1' }] });
    };

    const started = Date.now();
    const report = await syncLink({ fetchImpl, authorize: 'off', timeoutMs: 120 });
    const elapsed = Date.now() - started;

    // Both requests were attempted, but the second only got the remaining
    // ~40 ms instead of a fresh 120 ms (or the old 15 s default). The bound is
    // loose on purpose: it only has to rule out the 15 s default, and a loaded
    // CI box can stretch two 80 ms timers well past 300 ms.
    expect(calls.map(url => new URL(url).pathname)).toEqual(['/api/servers', '/api/ssh-keys']);
    expect(elapsed).toBeLessThan(2_000);
    expect(report.added).toEqual(['web-prod']);
  });

  test('an expired deadline is reported as unreachable, without touching the store', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    const fetchImpl: FetchLike = async (_url, init) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 500);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        }, { once: true });
      });
      return jsonResponse([]);
    };

    const err = await syncLink({ fetchImpl, authorize: 'off', timeoutMs: 50 }).catch(e => e);
    expect(err).toBeInstanceOf(LinkFetchError);
    expect(err.errorKind).toBe('link_unreachable');
    expect(readLinkState().lastError).toBeDefined();
  });
});

const authorizeServer = (overrides: Partial<LazybackupServer> = {}): LazybackupServer => server({
  id: 'v1',
  name: 'vault one',
  systemKeyPath: null,
  ...overrides,
});

describe('syncLink authorization budget', () => {
  test('servers the budget never reached are skipped, not failed for 24 h', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    const servers = Array.from({ length: 17 }, (_, index) => authorizeServer({
      id: `s${index + 1}`,
      name: `Server ${index + 1}`,
      host: `10.0.0.${index + 1}`,
    }));
    let authorizeCalls = 0;
    const fetchImpl: FetchLike = async (url, init) => {
      if (url.endsWith('/api/servers')) return jsonResponse(servers);
      if (url.endsWith('/api/ssh-keys')) return jsonResponse({ storedKeys: [] });
      if (url.includes('/authorize-key')) {
        authorizeCalls++;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 700);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          }, { once: true });
        });
        return jsonResponse({ status: 'added' });
      }
      throw new Error(`unexpected ${url}`);
    };

    const report = await syncLink({ fetchImpl, authorize: 'auto', authorizeBudgetMs: 2_000 });
    const failures = readLinkState().authorizeFailures ?? {};

    expect(authorizeCalls).toBeGreaterThan(0);
    expect(authorizeCalls).toBeLessThan(servers.length);
    // Servers the budget stopped before reaching are skipped, with no 24 h
    // failure/backoff record; the last one is definitely among them.
    expect(Object.keys(failures)).toEqual([]);
    expect(report.authorized).not.toContain('server-9');
    expect(report.warnings.find(warning => warning.alias === 'server-9')?.kind).toBe('inline_key');
    expect(report.authorizationFailed).toBe(false);
  });

  test('a slow authorization cut by the budget is skipped, not backed off for 24 h', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    let authorizeCalls = 0;
    const fetchImpl: FetchLike = async (url, init) => {
      if (url.endsWith('/api/servers')) return jsonResponse([authorizeServer()]);
      if (url.endsWith('/api/ssh-keys')) return jsonResponse({ storedKeys: [] });
      if (url.includes('/authorize-key')) {
        authorizeCalls++;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 5_000);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          }, { once: true });
        });
        return jsonResponse({ status: 'added' });
      }
      throw new Error(`unexpected ${url}`);
    };

    const started = Date.now();
    const report = await syncLink({ fetchImpl, authorize: 'auto', authorizeBudgetMs: 1_600 });
    const elapsed = Date.now() - started;

    expect(authorizeCalls).toBe(1);
    expect(elapsed).toBeLessThan(4_000);
    expect(report.authorized).toEqual([]);
    expect(report.authorizationFailed).toBe(false);
    expect(readLinkState().authorizeFailures).toBeUndefined();
  });

  test('a budget too small to start a request never calls lazybackup', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    let authorizeCalls = 0;
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith('/api/servers')) return jsonResponse([authorizeServer()]);
      if (url.endsWith('/api/ssh-keys')) return jsonResponse({ storedKeys: [] });
      if (url.includes('/authorize-key')) {
        authorizeCalls++;
        return jsonResponse({ status: 'added' });
      }
      throw new Error(`unexpected ${url}`);
    };

    const report = await syncLink({ fetchImpl, authorize: 'auto', authorizeBudgetMs: 100 });

    expect(authorizeCalls).toBe(0);
    expect(report.authorized).toEqual([]);
    expect(report.authorizationFailed).toBe(false);
    expect(readLinkState().authorizeFailures).toBeUndefined();
  });

  test('a local key-generation failure does not back every server off', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    // `keys` is a file, so ensureDeviceKey cannot create its directory.
    fs.writeFileSync(path.join(tempDir, 'keys'), 'not a directory');
    const fetchImpl: FetchLike = async url => {
      if (url.endsWith('/api/servers')) return jsonResponse([authorizeServer()]);
      if (url.endsWith('/api/ssh-keys')) return jsonResponse({ storedKeys: [] });
      throw new Error(`unexpected ${url}`);
    };

    const report = await syncLink({ fetchImpl, authorize: 'auto' });

    expect(report.authorized).toEqual([]);
    expect(report.authorizationFailed).toBe(true);
    expect(report.warnings[0]?.kind).toBe('authorize_failed');
    expect(report.warnings[0]?.message).toContain("Could not create this machine's sshya key");
    expect(readLinkState().authorizeFailures).toBeUndefined();
    expect(getConnectionByAlias('vault-one')?.key_path).toBeUndefined();
  });

  test('a local mutation during the network window is preserved', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    addConnection('mine', 'u', 'h');

    let releaseFetch: () => void = () => {};
    const gate = new Promise<void>(resolve => { releaseFetch = resolve; });
    let markStarted: () => void = () => {};
    const started = new Promise<void>(resolve => { markStarted = resolve; });

    const fetchImpl: FetchLike = async url => {
      if (url.endsWith('/api/servers')) {
        markStarted();
        await gate;
        return jsonResponse([server({ authType: 'password', systemKeyPath: null })]);
      }
      return new Response('not found', { status: 404 });
    };

    const running = syncLink({ fetchImpl, authorize: 'off' });
    await started;

    // While the fetch is in flight, the user removes one connection and adds
    // another. The write phase re-reads and re-plans, so neither is lost.
    removeConnection('mine');
    addConnection('added-during-sync', 'u', 'h2');
    releaseFetch();

    const report = await running;
    expect(report.added).toEqual(['web-prod']);
    expect(getConnections().map(connection => connection.alias).sort()).toEqual(['added-during-sync', 'web-prod']);
  });

  test('a link removed during the sync writes nothing', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    addConnection('mine', 'u', 'h');

    let releaseFetch: () => void = () => {};
    const gate = new Promise<void>(resolve => { releaseFetch = resolve; });
    let markStarted: () => void = () => {};
    const started = new Promise<void>(resolve => { markStarted = resolve; });

    const fetchImpl: FetchLike = async url => {
      if (url.endsWith('/api/servers')) {
        markStarted();
        await gate;
        return jsonResponse([server({ authType: 'password', systemKeyPath: null })]);
      }
      return new Response('not found', { status: 404 });
    };

    const running = syncLink({ fetchImpl, authorize: 'off', lock: false });
    await started;
    deleteLinkConfig();
    releaseFetch();

    await expect(running).rejects.toBeInstanceOf(LinkFetchError);
    expect(getConnections().map(connection => connection.alias)).toEqual(['mine']);
    expect(fs.existsSync(path.join(tempDir, 'link.json'))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, 'link-state.json'))).toBe(false);
  });

  test('link revoke waits for the link lock before changing config or calling lazybackup', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    const key = ensureDeviceKey();
    replaceConnections([{
      id: 1,
      alias: 'web-one',
      user: 'root',
      host: '10.0.0.1',
      key_path: key.path,
      link: { source: 'lazybackup', id: 'srv1', deviceKey: key.fingerprint },
    }]);

    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return jsonResponse({ ok: true, status: 'removed' });
    }) as typeof fetch;

    const originalStdout = process.stdout.write;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    const owner = acquireSyncLockOwner();
    let finished = false;
    const running = linkRevokeCommand({ json: true }).then(() => { finished = true; });
    try {
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(finished).toBe(false);
      expect(readStoredLinkConfig()?.authorizeKeys).not.toBe(false);
      expect(calls).toEqual([]);

      releaseSyncLock({ pid: owner!.pid, nonce: owner!.nonce });
      await running;
    } finally {
      process.stdout.write = originalStdout;
      globalThis.fetch = originalFetch;
    }

    expect(readStoredLinkConfig()?.authorizeKeys).toBe(false);
    expect(calls).toHaveLength(1);
    expect(getConnectionByAlias('web-one')?.link?.deviceKey).toBeUndefined();
  });

  test('link unset waits for a running sync lock before purging', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    replaceConnections([{
      id: 1,
      alias: 'web-prod',
      user: 'root',
      host: '10.0.0.1',
      link: { source: 'lazybackup', id: 'srv1' },
    }]);

    const owner = acquireSyncLockOwner();
    expect(owner).toBeDefined();

    const originalStdout = process.stdout.write;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    let finished = false;
    const running = linkUnsetCommand({ purge: true, json: true }).then(() => { finished = true; });
    try {
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(finished).toBe(false);
      expect(getConnections().some(connection => connection.link)).toBe(true);
      releaseSyncLock({ pid: owner!.pid, nonce: owner!.nonce });
      await running;
    } finally {
      process.stdout.write = originalStdout;
    }

    expect(getConnections()).toEqual([]);
    expect(fs.existsSync(path.join(tempDir, 'link.json'))).toBe(false);
  });
});

describe('device key', () => {
  test('is generated once next to the store, 0600, with a matching fingerprint', () => {
    const key = ensureDeviceKey();
    expect(key.path).toBe(path.join(tempDir, 'keys', 'id_ed25519'));
    expect(getDeviceKeyPath()).toBe(key.path);
    expect(fs.statSync(key.path).mode & 0o777).toBe(0o600);
    expect(key.publicKey).toMatch(/^ssh-ed25519 \S+ sshya(@[A-Za-z0-9._-]+)?$/);
    const expected = execFileSync('ssh-keygen', ['-lf', `${key.path}.pub`], { encoding: 'utf8' }).split(' ')[1]!;
    expect(key.fingerprint).toBe(expected);
    expect(publicKeyFingerprint(key.publicKey)).toBe(expected);
    expect(ensureDeviceKey()).toEqual(key);
  });
});

describe('planSync with the device key', () => {
  const vault = server({ id: 'v', name: 'vault', systemKeyPath: null, sshKeyId: 'k1' });
  const snapshot = { servers: [vault], keys: [{ id: 'k1', name: 'LazyBackup' }] };
  const deviceKey = { path: '/state/keys/id_ed25519', fingerprint: 'SHA256:dev' };

  test('queues servers without a local key and keeps the warning', () => {
    const { next, report, pending } = planSync([], snapshot, { url: 'x', exists: noFiles, deviceKey });
    expect(pending).toEqual([{ serverId: 'v', alias: 'vault', name: 'vault' }]);
    expect(next[0]?.key_path).toBeUndefined();
    expect(report.warnings[0]?.kind).toBe('vault_key');
  });

  test('uses the device key once authorized, and remembers it', () => {
    const first = planSync([], snapshot, { url: 'x', exists: noFiles, deviceKey, authorizedIds: new Set(['v']) });
    expect(first.pending).toEqual([]);
    expect(first.report.warnings).toEqual([]);
    expect(first.next[0]).toMatchObject({ key_path: deviceKey.path, link: { deviceKey: 'SHA256:dev' } });

    const again = planSync(first.next, snapshot, { url: 'x', exists: noFiles, deviceKey });
    expect(again.pending).toEqual([]);
    expect(again.report.unchanged).toBe(1);
  });

  test('a mapped or local key wins and nothing is queued', () => {
    const keyFile = path.join(home, '.ssh', 'mine');
    const mapped = planSync([], snapshot, { url: 'x', vaultKeys: { k1: keyFile }, exists: onlyFiles(keyFile), deviceKey });
    expect(mapped.pending).toEqual([]);
    expect(mapped.next[0]?.key_path).toBe(keyFile);

    const local: Connection[] = [{
      id: 1, alias: 'vault', user: 'root', host: '10.0.0.1', key_path: '/keys/mine',
      link: { source: 'lazybackup', id: 'v', localKey: true },
    }];
    expect(planSync(local, snapshot, { url: 'x', exists: noFiles, deviceKey }).pending).toEqual([]);
  });

  test('a regenerated device key is queued again', () => {
    const local: Connection[] = [{
      id: 1, alias: 'vault', user: 'root', host: '10.0.0.1', key_path: '/old/key',
      link: { source: 'lazybackup', id: 'v', deviceKey: 'SHA256:old' },
    }];
    const { pending } = planSync(local, snapshot, { url: 'x', exists: noFiles, deviceKey });
    expect(pending.map(item => item.serverId)).toEqual(['v']);
  });

  test('password servers are never queued', () => {
    const { pending } = planSync([], { servers: [server({ authType: 'password', systemKeyPath: null })], keys: [] }, { url: 'x', exists: noFiles, deviceKey });
    expect(pending).toEqual([]);
  });
});

describe('syncLink key authorization', () => {
  const vaultServers = [
    server({ id: 'v1', name: 'vault one', systemKeyPath: null, sshKeyId: 'k1' }),
    server({ id: 'v2', name: 'vault two', systemKeyPath: null, sshKeyId: 'k1' }),
  ];

  const lazybackup = (authorize: (id: string, body: { publicKey: string }, method: string) => Response) => {
    const calls: Array<{ url: string; method: string; body?: { publicKey: string } }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url.endsWith('/api/servers')) return jsonResponse(vaultServers);
      if (url.endsWith('/api/ssh-keys')) return jsonResponse({ storedKeys: [{ id: 'k1', name: 'LazyBackup' }] });
      const match = url.match(/\/api\/servers\/([^/]+)\/authorize-key$/);
      if (match) return authorize(decodeURIComponent(match[1]!), body, method);
      return new Response('<html>404</html>', { status: 404, headers: { 'content-type': 'text/html' } });
    };
    return { fetchImpl, calls, authorizeCalls: () => calls.filter(call => call.url.includes('/authorize-key')) };
  };

  test('generates the device key, has lazybackup install it, and uses it', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    const lb = lazybackup(() => jsonResponse({ ok: true, status: 'added' }));
    const report = await syncLink({ fetchImpl: lb.fetchImpl });

    const key = readDeviceKey();
    expect(key).toBeDefined();
    expect(report.authorized).toEqual(['vault-one', 'vault-two']);
    expect(report.warnings).toEqual([]);
    expect(report.authorizationFailed).toBe(false);
    expect(lb.authorizeCalls().map(call => [call.method, call.body?.publicKey])).toEqual([
      ['POST', key!.publicKey],
      ['POST', key!.publicKey],
    ]);
    expect(getConnections().map(c => [c.alias, c.key_path, c.link?.deviceKey])).toEqual([
      ['vault-one', key!.path, key!.fingerprint],
      ['vault-two', key!.path, key!.fingerprint],
    ]);

    // Already authorized: the next sync makes no authorize calls.
    const before = lb.authorizeCalls().length;
    const second = await syncLink({ fetchImpl: lb.fetchImpl });
    expect(second.authorized).toEqual([]);
    expect(second.unchanged).toBe(2);
    expect(lb.authorizeCalls().length).toBe(before);
  });

  test('a token without authorize_keys fails once, warns, and auto-sync backs off', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok', ttlSeconds: 1 });
    const lb = lazybackup(() => jsonResponse({ error: 'API token lacks authorize_keys permission.' }, { status: 403 }));
    const report = await syncLink({ fetchImpl: lb.fetchImpl });

    // The first forbidden answer stops the rest.
    expect(lb.authorizeCalls().length).toBeLessThanOrEqual(2);
    expect(report.authorized).toEqual([]);
    expect(report.warnings.map(w => [w.alias, w.kind, w.errorKind])).toEqual([
      ['vault-one', 'authorize_failed', 'link_forbidden'],
      ['vault-two', 'authorize_failed', 'link_forbidden'],
    ]);
    expect(report.warnings[0]?.message).toContain('Allow authorizing SSH keys');
    expect(report.authorizationFailed).toBe(true);
    expect(Object.keys(readLinkState().authorizeFailures ?? {}).sort()).toEqual(['v1', 'v2']);
    expect(getConnections().every(c => c.key_path === undefined)).toBe(true);

    // Auto-sync within the backoff window does not retry; an explicit sync does.
    const calls = lb.authorizeCalls().length;
    const state = readLinkState();
    fs.writeFileSync(path.join(tempDir, 'link-state.json'), JSON.stringify({ ...state, lastSyncAt: 0, lastAttemptAt: 0 }));
    expect(await autoSync({ fetchImpl: lb.fetchImpl })).toBeDefined();
    expect(lb.authorizeCalls().length).toBe(calls);
    await syncLink({ fetchImpl: lb.fetchImpl });
    expect(lb.authorizeCalls().length).toBeGreaterThan(calls);
  });

  test('auto-sync skips authorization failures for 24 h; explicit sync retries and clears them', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok', ttlSeconds: 1 });
    const failing = lazybackup(() => jsonResponse({ error: 'Permission denied writing authorized_keys' }, { status: 502 }));
    await syncLink({ fetchImpl: failing.fetchImpl });
    expect(Object.keys(readLinkState().authorizeFailures ?? {}).sort()).toEqual(['v1', 'v2']);

    const statePath = path.join(tempDir, 'link-state.json');
    const state = readLinkState();
    const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
    fs.writeFileSync(statePath, JSON.stringify({
      ...state,
      lastSyncAt: 0,
      lastAttemptAt: twoHoursAgo,
      authorizeFailures: {
        v1: { at: twoHoursAgo, error: 'Permission denied' },
        v2: { at: twoHoursAgo, error: 'Permission denied' },
      },
    }));

    // Younger than 24 h: auto-sync fetches servers but does not retry authorization.
    const calls = failing.authorizeCalls().length;
    expect(await autoSync({ fetchImpl: failing.fetchImpl })).toBeDefined();
    expect(failing.authorizeCalls().length).toBe(calls);

    // Older than 24 h: auto-sync retries.
    const dayAgo = Date.now() - 25 * 60 * 60_000;
    fs.writeFileSync(statePath, JSON.stringify({
      ...readLinkState(),
      lastSyncAt: 0,
      lastAttemptAt: dayAgo,
      authorizeFailures: {
        v1: { at: dayAgo, error: 'Permission denied' },
        v2: { at: dayAgo, error: 'Permission denied' },
      },
    }));
    await autoSync({ fetchImpl: failing.fetchImpl });
    expect(failing.authorizeCalls().length).toBeGreaterThan(calls);

    // An explicit sync ignores the backoff, and success clears the records.
    const working = lazybackup(() => jsonResponse({ ok: true, status: 'added' }));
    const report = await syncLink({ fetchImpl: working.fetchImpl });
    expect(report.authorized).toEqual(['vault-one', 'vault-two']);
    expect(readLinkState().authorizeFailures).toBeUndefined();
  });

  test('an old lazybackup that blocks read_only tokens is reported as unsupported', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    const lb = lazybackup(() => jsonResponse({ error: 'API token is read_only' }, { status: 403 }));
    const report = await syncLink({ fetchImpl: lb.fetchImpl });
    expect(report.warnings[0]).toMatchObject({ kind: 'authorize_failed', errorKind: 'link_unsupported' });
  });

  test('one unreachable server does not block the others', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    const lb = lazybackup(id => id === 'v1'
      ? jsonResponse({ error: 'Could not update authorized_keys on vault one: connect ETIMEDOUT' }, { status: 502 })
      : jsonResponse({ ok: true, status: 'present' }));
    const report = await syncLink({ fetchImpl: lb.fetchImpl });
    expect(report.authorized).toEqual(['vault-two']);
    expect(report.warnings).toMatchObject([{ alias: 'vault-one', kind: 'authorize_failed', errorKind: 'link_authorize_failed' }]);
    expect(report.warnings[0]?.message).toContain('ETIMEDOUT');
  });

  test('authorizeKeys: false and SSHYA_LINK_AUTHORIZE=0 make no requests', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok', authorizeKeys: false });
    const lb = lazybackup(() => jsonResponse({ ok: true, status: 'added' }));
    await syncLink({ fetchImpl: lb.fetchImpl });
    expect(lb.authorizeCalls()).toEqual([]);
    expect(readDeviceKey()).toBeUndefined();

    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    process.env.SSHYA_LINK_AUTHORIZE = '0';
    await syncLink({ fetchImpl: lb.fetchImpl });
    expect(lb.authorizeCalls()).toEqual([]);
  });
});
