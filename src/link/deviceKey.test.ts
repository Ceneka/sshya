import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ensureDeviceKey, getDeviceKeyPath, readDeviceKey } from './deviceKey';

let previousDb: string | undefined;
let tempDir: string;

beforeEach(() => {
  previousDb = process.env.SSHYA_DB;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-device-key-test-'));
  process.env.SSHYA_DB = path.join(tempDir, 'sshm.json');
});

afterEach(() => {
  if (previousDb === undefined) {
    delete process.env.SSHYA_DB;
  } else {
    process.env.SSHYA_DB = previousDb;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const privateContents = (keyPath: string): string => fs.readFileSync(keyPath, 'utf8').trim();

describe('ensureDeviceKey recovery', () => {
  test('a missing .pub is rebuilt without rotating the private key', () => {
    const key = ensureDeviceKey();
    const before = privateContents(key.path);

    fs.rmSync(`${key.path}.pub`);
    const recovered = ensureDeviceKey();

    expect(recovered.fingerprint).toBe(key.fingerprint);
    expect(recovered.publicKey).toBe(key.publicKey);
    expect(privateContents(key.path)).toBe(before);
    expect(fs.readFileSync(`${key.path}.pub`, 'utf8').trim()).toBe(key.publicKey);
    expect(fs.statSync(`${key.path}.pub`).mode & 0o777).toBe(0o600);
  });

  test('a corrupt .pub is rebuilt instead of deleting the private key', () => {
    const key = ensureDeviceKey();
    const before = privateContents(key.path);
    fs.writeFileSync(`${key.path}.pub`, 'not a public key\n', { mode: 0o644 });

    expect(readDeviceKey()?.fingerprint).toBe(key.fingerprint);
    expect(privateContents(key.path)).toBe(before);
    expect(fs.statSync(`${key.path}.pub`).mode & 0o777).toBe(0o600);
  });

  test('an unusable private key is never deleted or replaced', () => {
    const keyPath = getDeviceKeyPath();
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    const original = 'not a private key\n';
    fs.writeFileSync(keyPath, original, { mode: 0o600 });

    expect(readDeviceKey()).toBeUndefined();
    expect(() => ensureDeviceKey()).toThrow(/Refusing to replace an existing private key/);
    expect(fs.readFileSync(keyPath, 'utf8')).toBe(original);
  });
});

describe('ensureDeviceKey concurrency', () => {
  const runWorker = (workerPath: string, dbPath: string): Promise<string> =>
    new Promise(resolve => {
      const child = spawn(process.execPath, [workerPath], {
        env: { ...process.env, RACE_DB: dbPath },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      child.on('close', () => resolve(output.trim()));
    });

  test('parallel first runs produce one key and all processes agree', async () => {
    const modulePath = path.join(import.meta.dir, 'deviceKey.ts');
    const workerPath = path.join(tempDir, 'worker.ts');
    fs.writeFileSync(workerPath, `
process.env.SSHYA_DB = process.env.RACE_DB!;
const { ensureDeviceKey } = await import(${JSON.stringify(modulePath)});
try {
  console.log('OK ' + ensureDeviceKey().fingerprint);
} catch (err) {
  console.log('ERR ' + (err as Error).message.split('\\n')[0]);
}
`);

    for (let round = 0; round < 3; round++) {
      const root = path.join(tempDir, `round-${round}`);
      fs.mkdirSync(root, { recursive: true });
      const results = await Promise.all(
        Array.from({ length: 8 }, () => runWorker(workerPath, path.join(root, 'sshm.json'))),
      );
      const winners = results.filter(result => result.startsWith('OK '));
      const errors = results.filter(result => !result.startsWith('OK '));
      expect(errors).toEqual([]);
      expect(winners).toHaveLength(8);
      expect(new Set(winners.map(result => result.slice(3))).size).toBe(1);
    }
  }, 20_000);
});
