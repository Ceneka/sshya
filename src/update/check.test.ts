import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  DEFAULT_UPDATE_URL,
  UPDATE_ATTEMPT_BACKOFF_MS,
  UPDATE_CHECK_TTL_MS,
  clearUpdateCheck,
  fetchLatestVersion,
  getUpdateCheckPath,
  isNewer,
  isPlainSemver,
  isUpdateCheckDisabled,
  parsePlainSemver,
  readUpdateCheck,
  refreshUpdateCheck,
  updateAttemptDue,
  updateRefreshDue,
  updateUpdateCheck,
  writeUpdateCheck,
} from './check';

const ENV_KEYS = ['SSHYA_DB', 'SSHYA_UPDATE_CHECK', 'NO_UPDATE_NOTIFIER', 'CI', 'SSHYA_UPDATE_URL'] as const;
let savedEnv: Record<string, string | undefined>;
let tempDir: string;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-update-check-test-'));
  process.env.SSHYA_DB = path.join(tempDir, 'sshm.json');
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('semver helpers', () => {
  test('isNewer compares plain X.Y.Z versions numerically', () => {
    expect(isNewer('0.11.0', '0.10.0')).toBe(true);
    expect(isNewer('1.0.0', '0.99.99')).toBe(true);
    expect(isNewer('0.10.10', '0.10.9')).toBe(true);
    expect(isNewer('0.10.0', '0.10.0')).toBe(false);
    expect(isNewer('0.9.9', '0.10.0')).toBe(false);
    expect(isNewer('0.10.1', '0.10.2')).toBe(false);
  });

  test('rejects prereleases, prefixes, ranges, and garbage', () => {
    for (const value of [
      '0.11.0-beta.1',
      '0.11.0+build',
      'v0.11.0',
      '0.11',
      '0.11.0.1',
      '01.2.3',
      '^0.11.0',
      '',
      123,
      null,
      undefined,
    ]) {
      expect(isPlainSemver(value)).toBe(false);
      expect(parsePlainSemver(value)).toBeUndefined();
      expect(isNewer(value, '0.10.0')).toBe(false);
    }
    expect(isPlainSemver('0.11.0')).toBe(true);
    expect(parsePlainSemver('1.2.3')).toEqual([1, 2, 3]);
    expect(isNewer('0.11.0', 'garbage')).toBe(false);
  });
});

describe('fetchLatestVersion', () => {
  test('fetches npm dist-tags with only a User-Agent and validates latest', async () => {
    let capturedUrl = '';
    let capturedHeaders: unknown;
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      capturedUrl = String(input);
      capturedHeaders = init?.headers;
      return jsonResponse({ latest: '0.11.0' });
    }) as unknown as typeof fetch;

    const result = await fetchLatestVersion({ version: '0.10.0', env: {}, fetchImpl });

    expect(result).toEqual({ ok: true, latest: '0.11.0' });
    expect(capturedUrl).toBe(DEFAULT_UPDATE_URL);
    expect(capturedHeaders).toEqual({ 'User-Agent': 'sshya/0.10.0' });
  });

  test('SSHYA_UPDATE_URL overrides the registry URL for tests', async () => {
    let capturedUrl = '';
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      capturedUrl = String(input);
      return jsonResponse({ latest: '0.11.0' });
    }) as unknown as typeof fetch;

    await fetchLatestVersion({
      version: '0.10.0',
      env: { SSHYA_UPDATE_URL: ' https://registry.example.test/tags ' },
      fetchImpl,
    });

    expect(capturedUrl).toBe('https://registry.example.test/tags');
  });

  test('maps HTTP, JSON, invalid latest, and network errors without throwing', async () => {
    const httpError = await fetchLatestVersion({
      version: '0.10.0',
      env: {},
      fetchImpl: (async () => jsonResponse({}, 503)) as unknown as typeof fetch,
    });
    expect(httpError).toEqual({ ok: false, error: 'registry returned HTTP 503' });

    const prerelease = await fetchLatestVersion({
      version: '0.10.0',
      env: {},
      fetchImpl: (async () => jsonResponse({ latest: '0.11.0-beta.1' })) as unknown as typeof fetch,
    });
    expect(prerelease.ok).toBe(false);

    const garbage = await fetchLatestVersion({
      version: '0.10.0',
      env: {},
      fetchImpl: (async () => jsonResponse({ latest: 'not-a-version' })) as unknown as typeof fetch,
    });
    expect(garbage.ok).toBe(false);

    const invalidJson = await fetchLatestVersion({
      version: '0.10.0',
      env: {},
      fetchImpl: (async () => new Response('{oops', { status: 200 })) as unknown as typeof fetch,
    });
    expect(invalidJson.ok).toBe(false);

    const offline = await fetchLatestVersion({
      version: '0.10.0',
      env: {},
      fetchImpl: (async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch,
    });
    expect(offline).toEqual({ ok: false, error: 'network down' });

    const timeout = await fetchLatestVersion({
      version: '0.10.0',
      env: {},
      fetchImpl: (async () => {
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      }) as unknown as typeof fetch,
    });
    expect(timeout).toEqual({ ok: false, error: 'request timed out' });
  });
});

describe('update-check cache', () => {
  test('missing, empty, and corrupt files read as empty; corrupt is left in place', () => {
    expect(readUpdateCheck()).toEqual({});
    expect(fs.existsSync(getUpdateCheckPath())).toBe(false);

    fs.writeFileSync(getUpdateCheckPath(), '{ not json', 'utf8');
    expect(readUpdateCheck()).toEqual({});
    expect(fs.readFileSync(getUpdateCheckPath(), 'utf8')).toBe('{ not json');

    writeUpdateCheck({ checkedAt: 1, latest: '0.11.0' });
    expect(readUpdateCheck()).toEqual({ checkedAt: 1, latest: '0.11.0' });

    fs.writeFileSync(getUpdateCheckPath(), '[]', 'utf8');
    expect(readUpdateCheck()).toEqual({});
  });

  test('writes atomically with 0600 and leaves no temp files behind', () => {
    expect(writeUpdateCheck({ checkedAt: 5, latest: '0.11.0' })).toBe(true);
    expect(fs.statSync(getUpdateCheckPath()).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(tempDir).filter(file => file.includes('.tmp-'))).toEqual([]);

    fs.chmodSync(getUpdateCheckPath(), 0o664);
    updateUpdateCheck({ lastAttemptAt: 9 });
    expect(fs.statSync(getUpdateCheckPath()).mode & 0o777).toBe(0o600);
    expect(readUpdateCheck()).toEqual({ checkedAt: 5, latest: '0.11.0', lastAttemptAt: 9 });

    clearUpdateCheck();
    expect(fs.existsSync(getUpdateCheckPath())).toBe(false);
  });

  test('refresh writes success (clearing lastError) and failure states', async () => {
    writeUpdateCheck({
      checkedAt: 1,
      latest: '0.10.0',
      lastError: 'old failure',
      lastAttemptAt: 2,
      cliNotifiedAt: 3,
      cliNotifiedVersion: '0.10.0',
    });

    const ok = await refreshUpdateCheck({
      version: '0.10.0',
      env: {},
      now: 1000,
      fetchImpl: (async () => jsonResponse({ latest: '0.11.0' })) as unknown as typeof fetch,
    });
    expect(ok).toMatchObject({ ok: true, latest: '0.11.0' });
    expect(readUpdateCheck()).toEqual({
      checkedAt: 1000,
      latest: '0.11.0',
      lastAttemptAt: 2,
      cliNotifiedAt: 3,
      cliNotifiedVersion: '0.10.0',
    });

    const failed = await refreshUpdateCheck({
      version: '0.10.0',
      env: {},
      now: 2000,
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    });
    expect(failed.ok).toBe(false);
    expect(readUpdateCheck()).toEqual({
      checkedAt: 2000,
      latest: '0.11.0',
      lastError: 'offline',
      lastAttemptAt: 2,
      cliNotifiedAt: 3,
      cliNotifiedVersion: '0.10.0',
    });
  });

  test('TTL and attempt backoff gates', () => {
    const now = 10 * UPDATE_CHECK_TTL_MS;
    expect(updateRefreshDue({}, now)).toBe(true);
    expect(updateRefreshDue({ checkedAt: now - UPDATE_CHECK_TTL_MS + 1 }, now)).toBe(false);
    expect(updateRefreshDue({ checkedAt: now - UPDATE_CHECK_TTL_MS }, now)).toBe(true);

    expect(updateAttemptDue({}, now)).toBe(true);
    expect(updateAttemptDue({ lastAttemptAt: now - UPDATE_ATTEMPT_BACKOFF_MS + 1 }, now)).toBe(false);
    expect(updateAttemptDue({ lastAttemptAt: now - UPDATE_ATTEMPT_BACKOFF_MS }, now)).toBe(true);
  });
});

describe('isUpdateCheckDisabled', () => {
  const entry = '/usr/lib/node_modules/sshya/dist/index.js';

  test('enabled by default for a published entry', () => {
    expect(isUpdateCheckDisabled({ env: {}, entryPath: entry })).toBe(false);
  });

  test('opt-out env vars', () => {
    expect(isUpdateCheckDisabled({ env: { SSHYA_UPDATE_CHECK: '0' }, entryPath: entry })).toBe(true);
    expect(isUpdateCheckDisabled({ env: { SSHYA_UPDATE_CHECK: ' 0 ' }, entryPath: entry })).toBe(true);
    expect(isUpdateCheckDisabled({ env: { SSHYA_UPDATE_CHECK: '1' }, entryPath: entry })).toBe(false);
    expect(isUpdateCheckDisabled({ env: { NO_UPDATE_NOTIFIER: '1' }, entryPath: entry })).toBe(true);
    expect(isUpdateCheckDisabled({ env: { NO_UPDATE_NOTIFIER: '  ' }, entryPath: entry })).toBe(false);
  });

  test('CI disables unless empty or explicitly false/0', () => {
    expect(isUpdateCheckDisabled({ env: { CI: '1' }, entryPath: entry })).toBe(true);
    expect(isUpdateCheckDisabled({ env: { CI: 'true' }, entryPath: entry })).toBe(true);
    expect(isUpdateCheckDisabled({ env: { CI: 'false' }, entryPath: entry })).toBe(false);
    expect(isUpdateCheckDisabled({ env: { CI: '0' }, entryPath: entry })).toBe(false);
    expect(isUpdateCheckDisabled({ env: { CI: '' }, entryPath: entry })).toBe(false);
  });

  test('running from source (.ts entry) disables; injectable for tests', () => {
    expect(isUpdateCheckDisabled({ env: {}, entryPath: '/home/me/sshya/index.ts' })).toBe(true);
    expect(isUpdateCheckDisabled({ env: {}, entryPath: '/home/me/sshya/dist/index.js' })).toBe(false);
  });
});
