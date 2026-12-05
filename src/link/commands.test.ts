import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getConnectionByAlias, getConnections, initDB, replaceConnections } from '../database';
import {
  getLinkConfigPath,
  readLinkState,
  readStoredLinkConfig,
  saveLinkConfig,
  writeLinkState,
} from './config';
import { ensureDeviceKey } from './deviceKey';
import {
  linkKeyCommand,
  linkRevokeCommand,
  linkSetCommand,
  linkUnsetCommand,
} from './commands';

const ENV_KEYS = [
  'SSHYA_DB',
  'SSHYA_LINK_URL',
  'SSHYA_LINK_TOKEN',
  'SSHYA_LINK_TTL',
  'SSHYA_LINK_AUTO',
  'SSHYA_LINK_AUTHORIZE',
] as const;
let savedEnv: Record<string, string | undefined>;
let tempDir: string;
let originalFetch: typeof fetch;
let originalExitCode: number | string | undefined;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-link-commands-test-'));
  process.env.SSHYA_DB = path.join(tempDir, 'sshm.json');
  originalFetch = globalThis.fetch;
  originalExitCode = process.exitCode;
  process.exitCode = 0;
  initDB();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.exitCode = originalExitCode;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Run a command that prints JSON and parse its stdout. */
const captureJson = async (run: () => Promise<void>): Promise<any> => {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await run();
  } finally {
    process.stdout.write = originalWrite as typeof process.stdout.write;
  }
  return JSON.parse(chunks.join(''));
};

const seedLinked = (fingerprint?: string, keyPath?: string) => {
  replaceConnections([{
    id: 1,
    alias: 'web',
    user: 'root',
    host: '10.0.0.1',
    ...(keyPath ? { key_path: keyPath } : {}),
    link: {
      source: 'lazybackup',
      id: 's1',
      name: 'Web',
      auth: 'key',
      ...(fingerprint ? { deviceKey: fingerprint } : {}),
    },
  }]);
};

describe('link revoke', () => {
  test('a rotated (mismatched) fingerprint is reported as unrevoked, not success', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    const current = ensureDeviceKey();
    seedLinked('SHA256:rotated-away', current.path);
    let deletes = 0;
    globalThis.fetch = (async (_input: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        deletes++;
        return jsonResponse({ status: 'removed' });
      }
      throw new Error('unexpected request');
    }) as typeof fetch;

    const result = await captureJson(() => linkRevokeCommand({ json: true }));

    expect(deletes).toBe(0);
    expect(result.ok).toBe(false);
    expect(result.revoked).toEqual([]);
    expect(result.unrevoked).toEqual([{ alias: 'web', deviceKey: 'SHA256:rotated-away' }]);
    expect(result.hint).toContain('remove it by hand');
    expect(process.exitCode).toBe(1);
    expect(getConnectionByAlias('web')?.link?.deviceKey).toBe('SHA256:rotated-away');
  });

  test('a matching fingerprint is revoked and clears the local marker', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    const current = ensureDeviceKey();
    seedLinked(current.fingerprint, current.path);
    const methods: string[] = [];
    globalThis.fetch = (async (_input: string, init?: RequestInit) => {
      methods.push(init?.method ?? 'GET');
      return jsonResponse({ status: 'removed' });
    }) as typeof fetch;

    const result = await captureJson(() => linkRevokeCommand({ json: true }));

    expect(methods).toEqual(['DELETE']);
    expect(result).toMatchObject({ ok: true, authorizeKeys: false, revoked: ['web'], unrevoked: [] });
    expect(process.exitCode).toBe(0);
    const connection = getConnectionByAlias('web');
    expect(connection?.link?.deviceKey).toBeUndefined();
    expect(connection?.key_path).toBeUndefined();
    expect(readStoredLinkConfig()?.authorizeKeys).toBe(false);
  });

  test('works with an environment-only link and persists the opt-out', async () => {
    process.env.SSHYA_LINK_URL = 'https://lb.test';
    process.env.SSHYA_LINK_TOKEN = 'tok';
    const current = ensureDeviceKey();
    seedLinked(current.fingerprint, current.path);
    globalThis.fetch = (async () => jsonResponse({ status: 'removed' })) as unknown as typeof fetch;

    const result = await captureJson(() => linkRevokeCommand({ json: true }));

    expect(result).toMatchObject({ ok: true, revoked: ['web'] });
    expect(readStoredLinkConfig()).toMatchObject({ url: 'https://lb.test', authorizeKeys: false });
    expect(readStoredLinkConfig()?.token).toBeUndefined();
    expect(fs.existsSync(getLinkConfigPath())).toBe(true);
  });
});

describe('link key with an environment-only link', () => {
  test('persists the mapping in link.json', async () => {
    process.env.SSHYA_LINK_URL = 'https://lb.test';
    process.env.SSHYA_LINK_TOKEN = 'tok';
    const keyFile = path.join(tempDir, 'mapped_key');
    fs.writeFileSync(keyFile, 'key material', 'utf8');
    globalThis.fetch = (async (input: string) => {
      if (input.endsWith('/api/servers')) return jsonResponse([]);
      if (input.endsWith('/api/ssh-keys')) {
        return jsonResponse({ storedKeys: [{ id: 'k1', name: 'Vault key' }] });
      }
      throw new Error(`unexpected ${input}`);
    }) as typeof fetch;

    const result = await captureJson(() => linkKeyCommand('k1', keyFile, { json: true }));

    expect(result.ok).toBe(true);
    expect(readStoredLinkConfig()).toMatchObject({
      url: 'https://lb.test',
      vaultKeys: { k1: keyFile },
    });
  });
});

describe('link set token handling', () => {
  test('an empty --token-stdin keeps the stored token and fails', () => {
    const cli = path.resolve(import.meta.dir, '../../index.ts');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SSHYA_DB: path.join(tempDir, 'sshm.json'),
      HOME: tempDir,
    };
    for (const key of ENV_KEYS) {
      if (key !== 'SSHYA_DB') delete env[key];
    }
    const run = (args: string[], input: string) => spawnSync(process.execPath, [cli, ...args], {
      env,
      input,
      encoding: 'utf8',
    });

    const first = run(['link', 'set', 'https://lb.test', '--token', 'keep-me', '--no-sync', '--json'], '');
    expect(first.status).toBe(0);
    expect(readStoredLinkConfig()?.token).toBe('keep-me');

    const second = run(['link', 'set', 'https://lb.test', '--token-stdin', '--no-sync', '--json'], '   \n');
    expect(second.status).toBe(1);
    expect(second.stdout).toContain('--token-stdin received no token');
    expect(readStoredLinkConfig()?.token).toBe('keep-me');
  }, 20_000);
});

describe('link set with another URL', () => {
  test('--no-sync clears the previous link state', async () => {
    saveLinkConfig({ url: 'https://old.test', token: 'tok' });
    writeLinkState({ lastSyncAt: 123, authorizeFailures: { s1: { at: 1, error: 'old' } } });

    const result = await captureJson(() => linkSetCommand('https://new.test', {
      token: 'tok',
      sync: false,
      json: true,
    }));

    expect(result).toMatchObject({ ok: true, url: 'https://new.test' });
    expect(readStoredLinkConfig()?.url).toBe('https://new.test');
    expect(fs.existsSync(path.join(tempDir, 'link-state.json'))).toBe(false);
    expect(readLinkState()).toEqual({});
  });

  test('the same URL keeps the state', async () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    writeLinkState({ lastSyncAt: 123 });

    await captureJson(() => linkSetCommand('https://lb.test', {
      token: 'tok',
      sync: false,
      json: true,
    }));

    expect(readLinkState().lastSyncAt).toBe(123);
  });
});

describe('link unset with an environment-only link', () => {
  test('detaches linked entries and says the environment still links', async () => {
    process.env.SSHYA_LINK_URL = 'https://lb.test';
    process.env.SSHYA_LINK_TOKEN = 'tok';
    seedLinked('SHA256:x');

    const result = await captureJson(() => linkUnsetCommand({ json: true }));

    expect(result).toMatchObject({ ok: true, unlinked: false, linkedFromEnv: true, detached: ['web'] });
    expect(getConnections().every(connection => connection.link === undefined)).toBe(true);
  });
});
