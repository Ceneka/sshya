import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { poolClose, poolStatus } from './pool';

const repoRoot = path.resolve(import.meta.dir, '../..');

let tempDir: string;
let sshPath: string;
let logPath: string;
let previousDb: string | undefined;
let previousSsh: string | undefined;
let previousControlDir: string | undefined;

const connections = [
  { id: 1, alias: 'one', user: 'tester', host: '127.0.0.1', port: '2201', key_path: '/tmp/key' },
  { id: 2, alias: 'two', user: 'tester', host: '127.0.0.1', port: '2201', key_path: '/tmp/key' },
  { id: 3, alias: 'three', user: 'tester', host: '127.0.0.1', port: '2201', key_path: '/tmp/key' },
  { id: 4, alias: 'four', user: 'tester', host: '127.0.0.1', port: '2202', key_path: '/tmp/key' },
];

const invocations = (): string[] => {
  if (!fs.existsSync(logPath)) {
    return [];
  }
  return fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
};

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-pool-test-'));
  logPath = path.join(tempDir, 'ssh-invocations.log');
  sshPath = path.join(tempDir, 'ssh');
  const dbPath = path.join(tempDir, 'sshm.json');

  fs.writeFileSync(dbPath, JSON.stringify(connections, null, 2), 'utf8');
  fs.writeFileSync(
    sshPath,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${logPath}'`,
      'op=""',
      'previous=""',
      'for arg in "$@"; do',
      '  if [ "$previous" = "-O" ]; then op="$arg"; fi',
      '  previous="$arg"',
      'done',
      'if [ "$op" = "check" ]; then',
      "  printf 'Master running (pid=4242)\\n' >&2",
      '  exit 0',
      'fi',
      'if [ "$op" = "exit" ]; then',
      "  printf 'Exit request sent.\\n'",
      '  exit 0',
      'fi',
      'exit 1',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  previousDb = process.env.SSHYA_DB;
  previousSsh = process.env.SSHYA_SSH_BIN;
  previousControlDir = process.env.SSHYA_CONTROL_DIR;
  process.env.SSHYA_DB = dbPath;
  process.env.SSHYA_SSH_BIN = sshPath;
  process.env.SSHYA_CONTROL_DIR = path.join(tempDir, 'pool');
});

afterAll(() => {
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  };
  restore('SSHYA_DB', previousDb);
  restore('SSHYA_SSH_BIN', previousSsh);
  restore('SSHYA_CONTROL_DIR', previousControlDir);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('pool', () => {
  test('probes each distinct control socket once and replicates the result', async () => {
    const status = await poolStatus();

    expect(status.entries.map(entry => entry.alias)).toEqual(['one', 'two', 'three', 'four']);
    expect(status.entries.every(entry => entry.alive)).toBe(true);
    expect(status.entries.map(entry => entry.pid)).toEqual([4242, 4242, 4242, 4242]);
    // Three aliases share user@host:2201/key, so only two sockets are probed.
    expect(status.entries[0]!.socket).toBe(status.entries[2]!.socket);
    expect(status.entries[0]!.socket).not.toBe(status.entries[3]!.socket);

    const checks = invocations();
    expect(checks).toHaveLength(2);
    expect(checks.every(line => line.includes('-O check'))).toBe(true);
  });

  test('closes each distinct socket once and reports every alias', async () => {
    fs.rmSync(logPath, { force: true });

    const results = await poolClose(['one', 'two', 'three', 'four', 'missing']);

    expect(results.map(result => result.alias)).toEqual(['one', 'two', 'three', 'four', 'missing']);
    expect(results.slice(0, 4).every(result => result.closed)).toBe(true);
    expect(results[0]!.message).toBe('Exit request sent.');
    expect(results[4]).toEqual({ alias: 'missing', closed: false, message: 'Alias not found: missing' });

    const calls = invocations();
    expect(calls).toHaveLength(2);
    expect(calls.every(line => line.includes('-O exit'))).toBe(true);
  });

  test('a wedged probe cannot keep the CLI alive after its timeout', () => {
    const lingeringPids = path.join(tempDir, 'lingering.pids');
    const slowSsh = path.join(tempDir, 'slow-ssh');
    fs.writeFileSync(
      slowSsh,
      [
        '#!/bin/sh',
        '# Do not exec: the shell waits on a child that inherits the pipes, like a',
        '# real ssh wrapper holding the stdio open after the wrapper is killed.',
        'sleep 30 &',
        `echo $! >> '${lingeringPids}'`,
        'wait',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const started = Date.now();
    const result = spawnSync(process.execPath, [path.join(repoRoot, 'index.ts'), 'pool', 'list', '--json'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        SSHYA_DB: process.env.SSHYA_DB!,
        SSHYA_SSH_BIN: slowSsh,
        SSHYA_LINK_AUTO: '0',
      },
      encoding: 'utf8',
      timeout: 10_000,
    });
    const elapsed = Date.now() - started;

    try {
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      // The probe timeout is 2 s. Without destroying the pipes and unref'ing
      // the child, the CLI stays alive until the 30 s grandchild exits.
      expect(elapsed).toBeLessThan(4_000);
      const payload = JSON.parse(result.stdout) as { entries: Array<{ alive: boolean }> };
      expect(payload.entries.every(entry => !entry.alive)).toBe(true);
    } finally {
      try {
        for (const line of fs.readFileSync(lingeringPids, 'utf8').trim().split('\n').filter(Boolean)) {
          const pid = Number(line);
          if (Number.isInteger(pid) && pid > 0) {
            process.kill(pid, 'SIGKILL');
          }
        }
      } catch {
        // Already gone.
      }
    }
  }, 15_000);
});
