import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  clearLinkState,
  getLinkConfigPath,
  loadLinkConfig,
  readLinkState,
  readStoredLinkConfig,
  saveLinkConfig,
  writeLinkState,
} from './config';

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

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-link-config-test-'));
  process.env.SSHYA_DB = path.join(tempDir, 'sshm.json');
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const statePath = (): string => path.join(tempDir, 'link-state.json');
const mode = (file: string): number => fs.statSync(file).mode & 0o777;

describe('link file permissions', () => {
  test('link.json and link-state.json are 0600 on create', () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    writeLinkState({ lastSyncAt: 1 });

    expect(mode(getLinkConfigPath())).toBe(0o600);
    expect(mode(statePath())).toBe(0o600);
  });

  test('rewriting tightens an existing world-readable file', () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'old' });
    fs.chmodSync(getLinkConfigPath(), 0o664);
    writeLinkState({ lastSyncAt: 1 });
    fs.chmodSync(statePath(), 0o664);

    saveLinkConfig({ url: 'https://lb.test', token: 'new' });
    writeLinkState({ lastSyncAt: 2, lastAliasMissAt: 3 });

    expect(mode(getLinkConfigPath())).toBe(0o600);
    expect(mode(statePath())).toBe(0o600);
    expect(readStoredLinkConfig()?.token).toBe('new');
    expect(readLinkState()).toMatchObject({ lastSyncAt: 2, lastAliasMissAt: 3 });
  });

  test('writes leave no temp files behind', () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    writeLinkState({ lastSyncAt: 1 });

    expect(fs.readdirSync(tempDir).filter(file => file.includes('.tmp-'))).toEqual([]);
  });
});

describe('readJson behavior', () => {
  test('missing files read as empty', () => {
    expect(readLinkState()).toEqual({});
    expect(readStoredLinkConfig()).toBeUndefined();
    expect(loadLinkConfig()).toBeUndefined();
  });

  test('corrupt state is treated as empty and left untouched', () => {
    fs.writeFileSync(statePath(), '{ not json', 'utf8');

    expect(readLinkState()).toEqual({});
    expect(fs.readFileSync(statePath(), 'utf8')).toBe('{ not json');

    // The next successful write repairs it without a retry loop.
    writeLinkState({ lastSyncAt: 9 });
    expect(readLinkState().lastSyncAt).toBe(9);
  });

  test('corrupt config is ignored without deleting it', () => {
    saveLinkConfig({ url: 'https://lb.test', token: 'tok' });
    fs.writeFileSync(getLinkConfigPath(), '[]', 'utf8');

    expect(readStoredLinkConfig()).toBeUndefined();
    expect(loadLinkConfig()).toBeUndefined();
    expect(fs.readFileSync(getLinkConfigPath(), 'utf8')).toBe('[]');
  });

  test('an empty state file reads as empty', () => {
    fs.writeFileSync(statePath(), '   \n', 'utf8');
    expect(readLinkState()).toEqual({});
  });
});

describe('clearLinkState', () => {
  test('forgets sync history', () => {
    writeLinkState({ lastSyncAt: 1, authorizeFailures: { s1: { at: 1, error: 'x' } } });
    clearLinkState();
    expect(fs.existsSync(statePath())).toBe(false);
    expect(readLinkState()).toEqual({});
  });
});
