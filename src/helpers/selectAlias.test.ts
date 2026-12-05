import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { findAliasSuggestions, resolveAliasForCommand } from './selectAlias';
import { readLinkState, saveLinkConfig, writeLinkState } from '../link/config';
import { autoSyncDue } from '../link/sync';

let previousDb: string | undefined;
let previousJson: string | undefined;
let tempDir: string;
let dbPath: string;

const writeStore = (aliases: string[]) => {
  const connections = aliases.map((alias, index) => ({
    id: index + 1,
    alias,
    user: 'tester',
    host: '127.0.0.1',
    port: String(2200 + index),
  }));
  fs.writeFileSync(dbPath, JSON.stringify(connections, null, 2), 'utf8');
};

beforeEach(() => {
  previousDb = process.env.SSHYA_DB;
  previousJson = process.env.SSHYA_JSON;
  delete process.env.SSHYA_JSON;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-alias-test-'));
  dbPath = path.join(tempDir, 'sshm.json');
  process.env.SSHYA_DB = dbPath;
  writeStore(['prod-api', 'prod-app', 'prod-db', 'staging-api']);
});

afterEach(() => {
  if (previousDb === undefined) {
    delete process.env.SSHYA_DB;
  } else {
    process.env.SSHYA_DB = previousDb;
  }
  if (previousJson === undefined) {
    delete process.env.SSHYA_JSON;
  } else {
    process.env.SSHYA_JSON = previousJson;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('resolveAliasForCommand', () => {
  test('exact matches always win, even in JSON mode', async () => {
    const result = await resolveAliasForCommand('prod-api', { json: true });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected an exact match');
    }
    expect(result.alias).toBe('prod-api');
    expect(result.connection.host).toBe('127.0.0.1');
    expect(result.fuzzy).toBe(false);
  });

  test('refuses fuzzy matching with JSON and returns at most three suggestions', async () => {
    const result = await resolveAliasForCommand('prod', { json: true });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected fuzzy matching to be refused');
    }
    expect(result.suggestions.length).toBeLessThanOrEqual(3);
    expect(result.suggestions).toContain('prod-api');
    expect(result.suggestions).not.toContain('staging-api');
  });

  test('refuses fuzzy matching when the terminal is not interactive', async () => {
    const result = await resolveAliasForCommand('prodap', { interactive: false });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected fuzzy matching to be refused');
    }
    expect(result.suggestions[0]).toBe('prod-api');
  });

  test('SSHYA_JSON disables fuzzy matching even when forced interactive', async () => {
    process.env.SSHYA_JSON = '1';

    const result = await resolveAliasForCommand('prodap', { interactive: true });

    expect(result.ok).toBe(false);
  });

  test('allows fuzzy matching for an interactive human and reports the substitution', async () => {
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    };

    try {
      const result = await resolveAliasForCommand('prodap', { interactive: true });

      expect(result.ok).toBe(true);
      if (!result.ok) {
        throw new Error('expected an interactive fuzzy match');
      }
      expect(result.alias).toBe('prod-api');
      expect(result.fuzzy).toBe(true);
    } finally {
      console.error = originalError;
    }

    expect(errors.join('\n')).toContain('Using alias "prod-api" for "prodap"');
  });

  test('findAliasSuggestions caps the candidate list', async () => {
    writeStore(['prod-api', 'prod-app', 'prod-db', 'prod-web', 'prod-worker']);

    const suggestions = await findAliasSuggestions('prod', 3);

    expect(suggestions).toHaveLength(3);
  });
});

describe('resolveAliasForCommand with a lazybackup link', () => {
  let previousAuto: string | undefined;

  beforeEach(() => {
    previousAuto = process.env.SSHYA_LINK_AUTO;
    delete process.env.SSHYA_LINK_AUTO;
  });

  afterEach(() => {
    if (previousAuto === undefined) {
      delete process.env.SSHYA_LINK_AUTO;
    } else {
      process.env.SSHYA_LINK_AUTO = previousAuto;
    }
  });

  const jsonResponse = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

  test('a missing alias triggers one foreground sync and retries', async () => {
    writeStore(['mine']);
    saveLinkConfig({ url: 'https://lb.test', token: 'tok', ttlSeconds: 300 });
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requests.push(url);
      if (url.endsWith('/api/servers')) {
        return jsonResponse([{
          id: 's1',
          name: 'New Server',
          host: '10.0.0.2',
          username: 'root',
          authType: 'key',
          systemKeyPath: null,
        }]);
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    try {
      const result = await resolveAliasForCommand('new-server', { json: true });

      expect(result.ok).toBe(true);
      if (!result.ok) {
        throw new Error('expected the alias-miss sync to add the connection');
      }
      expect(result.alias).toBe('new-server');
      expect(result.connection.host).toBe('10.0.0.2');
      expect(result.fuzzy).toBe(false);
      expect(requests.filter(url => url.endsWith('/api/servers'))).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('a failed sync falls through to the original not-found result', async () => {
    writeStore(['mine']);
    saveLinkConfig({ url: 'http://127.0.0.1:9', token: 'tok' });
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new Error('offline');
    }) as unknown as typeof fetch;

    try {
      const result = await resolveAliasForCommand('new-server', { json: true });

      expect(result.ok).toBe(false);
      expect(calls).toBe(1);
      expect(readLinkState().lastAliasMissAt).toBeNumber();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('a fresh sync makes an alias miss local (no network)', async () => {
    writeStore(['mine']);
    saveLinkConfig({ url: 'https://lb.test', token: 'tok', ttlSeconds: 300 });
    writeLinkState({ lastSyncAt: Date.now(), lastAttemptAt: Date.now() });
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    try {
      const result = await resolveAliasForCommand('typo', { json: true });
      expect(result.ok).toBe(false);
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('TTL 0 disables the alias-miss refresh', async () => {
    writeStore(['mine']);
    saveLinkConfig({ url: 'https://lb.test', token: 'tok', ttlSeconds: 0 });
    writeLinkState({ lastSyncAt: 1 });
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    try {
      const result = await resolveAliasForCommand('typo', { json: true });
      expect(result.ok).toBe(false);
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('an alias miss has its own 30 s backoff and does not satisfy the sync TTL', async () => {
    writeStore(['mine']);
    saveLinkConfig({ url: 'https://lb.test', token: 'tok', ttlSeconds: 300 });
    writeLinkState({ lastSyncAt: 1 });
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls++;
      if (url.endsWith('/api/servers')) {
        return jsonResponse([{
          id: 's1',
          name: 'New Server',
          host: '10.0.0.2',
          username: 'root',
          authType: 'key',
          systemKeyPath: null,
        }]);
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;

    try {
      const first = await resolveAliasForCommand('new-server', { json: true });
      expect(first.ok).toBe(true);
      expect(calls).toBe(1);

      const state = readLinkState();
      expect(state.lastAliasMissAt).toBeNumber();
      // Deliberately unchanged: the next auto-sync still runs (and authorizes).
      expect(state.lastSyncAt).toBe(1);
      expect(autoSyncDue({ now: Date.now() }).due).toBe(true);

      // A second typo within 30 s stays local.
      const second = await resolveAliasForCommand('another-typo', { json: true });
      expect(second.ok).toBe(false);
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
