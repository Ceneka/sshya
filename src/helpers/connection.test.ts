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

const childEnv = (dbPath: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SSHYA_DB: dbPath,
    SSHYA_LINK_AUTO: '0',
    SSHYA_REUSE: '0',
    ...extra,
  };
  delete env.SSHYA_JSON;
  delete env.SSHYA_MAX_OUTPUT;
  delete env.SSHYA_HOST_KEY_CHECKING;
  return env;
};

const runCli = (args: string[], dbPath: string, extra: Record<string, string> = {}) =>
  spawnSync(process.execPath, [path.resolve(repoRoot, 'index.ts'), ...args], {
    cwd: repoRoot,
    env: childEnv(dbPath, extra),
    encoding: 'utf8',
  });

/** Minimal POSIX shell word splitter for single/double quotes and backslash escapes. */
const shellWords = (input: string): string[] => {
  const words: string[] = [];
  let current = '';
  let inWord = false;
  let index = 0;
  const push = () => {
    if (inWord) {
      words.push(current);
      current = '';
      inWord = false;
    }
  };
  while (index < input.length) {
    const char = input[index]!;
    if (char === ' ' || char === '\t' || char === '\n') {
      push();
      index += 1;
      continue;
    }
    inWord = true;
    if (char === "'") {
      index += 1;
      while (index < input.length && input[index] !== "'") {
        current += input[index];
        index += 1;
      }
      if (input[index] === "'") {
        index += 1;
      }
      continue;
    }
    if (char === '\\') {
      index += 1;
      if (index < input.length) {
        current += input[index];
        index += 1;
      }
      continue;
    }
    if (char === '"') {
      index += 1;
      while (index < input.length && input[index] !== '"') {
        if (input[index] === '\\' && index + 1 < input.length) {
          current += input[index + 1];
          index += 2;
        } else {
          current += input[index];
          index += 1;
        }
      }
      if (input[index] === '"') {
        index += 1;
      }
      continue;
    }
    current += char;
    index += 1;
  }
  push();
  return words;
};

interface PrintPayload {
  alias: string;
  interactiveSshArgs: string[];
  interactiveSshCommand: string;
}

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-print-test-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('print output', () => {
  test('human output is the complete interactive command, quoted for eval', () => {
    const dbPath = nextDbPath([{
      id: 1,
      alias: 'web',
      user: 'root',
      host: '203.0.113.10',
      port: '2222',
      remote_path: "/tmp/a b'c",
    }]);

    const human = runCli(['print', 'web'], dbPath);
    const json = runCli(['print', 'web', '--json'], dbPath);
    const payload = JSON.parse(json.stdout) as PrintPayload;

    expect(human.status).toBe(0);
    expect(human.stdout.trim()).toBe(payload.interactiveSshCommand);
    expect(human.stdout.trim().startsWith('ssh ')).toBe(true);
    expect(shellWords(human.stdout.trim())).toEqual(['ssh', ...payload.interactiveSshArgs]);
    expect(shellWords(human.stdout.trim()).at(-1)).toBe(`cd -- '/tmp/a b'\\''c' && exec "$SHELL" -l`);
  });

  test('eval of the printed command passes the exact argv to ssh', () => {
    const dbPath = nextDbPath([{
      id: 1,
      alias: 'web',
      user: 'root',
      host: '203.0.113.10',
      port: '2222',
      remote_path: "/tmp/a b'c",
    }]);
    const payload = JSON.parse(runCli(['print', 'web', '--json'], dbPath).stdout) as PrintPayload;

    const binDir = path.join(tempDir, `bin-${++counter}`);
    fs.mkdirSync(binDir);
    const argvOut = path.join(tempDir, `argv-${counter}.txt`);
    const fakeSsh = path.join(binDir, 'ssh');
    fs.writeFileSync(fakeSsh, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvOut}'\n`, { mode: 0o755 });

    const entry = path.resolve(repoRoot, 'index.ts');
    const result = spawnSync(
      'bash',
      ['-c', `eval "$('${process.execPath}' '${entry}' print web)"`],
      {
        cwd: repoRoot,
        env: childEnv(dbPath, { PATH: `${binDir}:${process.env.PATH ?? ''}` }),
        encoding: 'utf8',
      },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const argv = fs.readFileSync(argvOut, 'utf8').split('\n').slice(0, -1);
    expect(argv).toEqual(payload.interactiveSshArgs);
    expect(argv.at(-1)).toBe(`cd -- '/tmp/a b'\\''c' && exec "$SHELL" -l`);
  });

  test('without a remote path it prints interactive ssh without a command argument', () => {
    const dbPath = nextDbPath([{
      id: 1,
      alias: 'plain',
      user: 'root',
      host: '203.0.113.10',
      port: '2222',
    }]);

    const human = runCli(['print', 'plain'], dbPath);
    const payload = JSON.parse(runCli(['print', 'plain', '--json'], dbPath).stdout) as PrintPayload;

    expect(human.status).toBe(0);
    expect(human.stdout.trim()).toBe(payload.interactiveSshCommand);
    expect(shellWords(human.stdout.trim())).toEqual(['ssh', ...payload.interactiveSshArgs]);
    expect(shellWords(human.stdout.trim()).at(-1)).toBe('exec "$SHELL" -l');
    expect(shellWords(human.stdout.trim())).toContain('root@203.0.113.10');
  });

  test('print --help describes the ready-to-run SSH command', () => {
    const help = runCli(['print', '--help'], nextDbPath());
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Print a ready-to-run ssh command for a connection');
  });
});

describe('list --oneline output', () => {
  test('prints the same complete interactive command as print', () => {
    const dbPath = nextDbPath([
      {
        id: 1,
        alias: 'web',
        user: 'root',
        host: '203.0.113.10',
        port: '2222',
        remote_path: "/tmp/a b'c",
      },
      { id: 2, alias: 'plain', user: 'deploy', host: '198.51.100.7' },
    ]);

    const web = JSON.parse(runCli(['print', 'web', '--json'], dbPath).stdout) as PrintPayload;
    const plain = JSON.parse(runCli(['print', 'plain', '--json'], dbPath).stdout) as PrintPayload;
    const oneline = runCli(['list', '--oneline'], dbPath);
    expect(oneline.status).toBe(0);
    expect(oneline.stdout.trim().split('\n')).toEqual([
      web.interactiveSshCommand,
      plain.interactiveSshCommand,
    ]);

    const named = runCli(['list', '--oneline', '--names'], dbPath);
    expect(named.status).toBe(0);
    const namedLines = named.stdout.trim().split('\n');
    expect(namedLines).toHaveLength(2);
    const namedByAlias = new Map(namedLines.map((line) => {
      const tab = line.indexOf('\t');
      return [line.slice(0, tab), line.slice(tab + 1)] as const;
    }));
    expect(namedByAlias.get('web')).toBe(web.interactiveSshCommand);
    expect(namedByAlias.get('plain')).toBe(plain.interactiveSshCommand);
  });
});
