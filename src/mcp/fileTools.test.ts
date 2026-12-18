import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initDB, upsertConnection } from '../database';
import { buildAtomicWriteCommand } from './fileTools';
import { createMcpServer, type McpServerOptions } from './server';

type JsonResult<T> = {
  isError: boolean;
  data: T;
};

type ToolError = {
  ok: false;
  error: string;
  errorKind: string;
  hint?: string;
};

type ReadResult = {
  ok: boolean;
  path: string;
  content: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  hasMore?: boolean;
  nextOffset?: number;
  partialLine?: boolean;
  hint?: string;
};

type ListEntry = {
  name: string;
  type: string;
  size?: number;
  mtime?: number;
  mode?: string;
  target?: string;
};

type ListResult = {
  ok: boolean;
  path: string;
  entries: ListEntry[];
  truncated: boolean;
};

type ReplaceResult = {
  ok: boolean;
  path: string;
  replacements: number;
  diff: string;
  mode?: string;
};

type GrepResult = {
  ok: boolean;
  matches: string[];
  truncated: boolean;
};

type StatResult = {
  ok: boolean;
  entries: Array<{ path: string; type: string; size?: number; mode?: string; mtime?: number }>;
  truncated: boolean;
};

let tempDir: string;
let counter = 0;
let previousDb: string | undefined;
let previousAllow: string | undefined;
let previousReadOnly: string | undefined;
let previousSshBin: string | undefined;

const writeScript = (name: string, body: string): string => {
  const file = path.join(tempDir, `${counter++}-${name}`);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};

/** Execute the final ssh argument locally, ignoring all connection flags. */
const useLocalShellWith = (shell: string, envPrefix = ''): void => {
  process.env.SSHYA_SSH_BIN = writeScript(
    'ssh-local.sh',
    `for last; do :; done; ${envPrefix}exec '${shell}' -c "$last"`,
  );
};

const useLocalShell = (): void => useLocalShellWith('sh');

const findCommand = (name: string): string | undefined => {
  const result = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  const found = result.status === 0 ? result.stdout.trim() : '';
  return found.length > 0 ? found : undefined;
};

const cksumBin = findCommand('cksum');

const makeMkfifo = (target: string): boolean => {
  const result = spawnSync('mkfifo', [target]);
  return result.status === 0;
};

/** A PATH containing only BusyBox applets, so the checksum fallback is used. */
const busyboxPath = (busybox: string): string => {
  const dir = path.join(tempDir, `busybox-${counter++}`);
  fs.mkdirSync(dir);
  const applets = [
    'sh', 'cat', 'sed', 'grep', 'find', 'stat', 'md5sum', 'sha256sum', 'sum',
    'wc', 'od', 'rm', 'mv', 'chmod', 'chown', 'readlink', 'dirname', 'dd', 'tail',
  ];
  for (const applet of applets) {
    fs.symlinkSync(busybox, path.join(dir, applet));
  }
  return dir;
};

const workDir = (): string => fs.mkdtempSync(path.join(tempDir, 'work-'));

const seed = (alias: string, remotePath?: string, readonly?: boolean): void => {
  upsertConnection({
    alias,
    user: 'tester',
    host: '127.0.0.1',
    port: '22',
    remote_path: remotePath,
    readonly,
  });
};

const openServer = async (options: McpServerOptions = {}) => {
  const server = await createMcpServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'sshya-files-test', version: '0.0.0' });

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
};

const withServer = async (
  options: McpServerOptions,
  run: (client: Client) => Promise<void>,
): Promise<void> => {
  const { client, close } = await openServer(options);
  try {
    await run(client);
  } finally {
    await close();
  }
};

const callJson = async <T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<JsonResult<T>> => {
  const result = await client.callTool({ name, arguments: args });
  const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
  const text = content.find(entry => entry.type === 'text')?.text;
  if (text === undefined) {
    throw new Error(`Tool ${name} returned no text content`);
  }
  return { isError: result.isError === true, data: JSON.parse(text) as T };
};

const toolNames = async (client: Client): Promise<string[]> =>
  (await client.listTools()).tools.map(tool => tool.name).sort();

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-filetools-test-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  previousDb = process.env.SSHYA_DB;
  previousAllow = process.env.SSHYA_MCP_ALLOW;
  previousReadOnly = process.env.SSHYA_MCP_READ_ONLY;
  previousSshBin = process.env.SSHYA_SSH_BIN;

  process.env.SSHYA_DB = path.join(tempDir, `sshm-${counter++}-${Date.now()}.json`);
  delete process.env.SSHYA_MCP_ALLOW;
  delete process.env.SSHYA_MCP_READ_ONLY;
  delete process.env.SSHYA_SSH_BIN;
  initDB();
});

afterEach(() => {
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  };
  restore('SSHYA_DB', previousDb);
  restore('SSHYA_MCP_ALLOW', previousAllow);
  restore('SSHYA_MCP_READ_ONLY', previousReadOnly);
  restore('SSHYA_SSH_BIN', previousSshBin);
});

describe('read_remote_file', () => {
  test('reads a line range with numbers and reports totals', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(
      path.join(dir, 'app.conf'),
      Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n') + '\n',
    );
    seed('web', dir);

    await withServer({}, async (client) => {
      const range = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'app.conf',
        offset: 3,
        limit: 4,
      });

      expect(range.isError).toBe(false);
      expect(range.data).toMatchObject({
        ok: true,
        path: 'app.conf',
        startLine: 3,
        endLine: 6,
        totalLines: 10,
        truncated: true,
      });
      expect(range.data.content).toBe(
        '   3\tline 3\n   4\tline 4\n   5\tline 5\n   6\tline 6\n',
      );

      const all = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'app.conf',
      });
      expect(all.data.startLine).toBe(1);
      expect(all.data.endLine).toBe(10);
      expect(all.data.truncated).toBe(false);
      expect(all.data.content.split('\n')[0]).toBe('   1\tline 1');
    });
  });

  test('can omit line numbers and honors maxBytes', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(
      path.join(dir, 'long.txt'),
      ['a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100)].join('\n') + '\n',
    );
    seed('web', dir);

    await withServer({}, async (client) => {
      const plain = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'long.txt',
        lineNumbers: false,
      });
      expect(plain.data.content.startsWith('a'.repeat(100))).toBe(true);
      expect(plain.data.totalLines).toBe(3);

      const capped = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'long.txt',
        maxBytes: 64,
      });
      expect(capped.data.truncated).toBe(true);
      expect(capped.data.endLine).toBeLessThan(3);
      expect(Buffer.byteLength(capped.data.content, 'utf8')).toBeLessThan(200);
    });
  });

  test('preserves multibyte UTF-8 content', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'utf8.txt'), 'café 😀\nüber\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'utf8.txt',
      });
      expect(result.isError).toBe(false);
      expect(result.data.content).toBe('   1\tcafé 😀\n   2\tüber\n');
    });
  });

  test('handles files without a trailing newline and empty files', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'noeol.txt'), 'first\nsecond');
    fs.writeFileSync(path.join(dir, 'empty.txt'), '');
    seed('web', dir);

    await withServer({}, async (client) => {
      const noeol = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'noeol.txt',
      });
      expect(noeol.data).toMatchObject({ totalLines: 2, startLine: 1, endLine: 2, truncated: false });
      expect(noeol.data.content).toBe('   1\tfirst\n   2\tsecond');

      const empty = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'empty.txt',
      });
      expect(empty.data).toMatchObject({ totalLines: 0, content: '', endLine: 0, truncated: false });
    });
  });

  test('reports missing files and directories', async () => {
    useLocalShell();
    const dir = workDir();
    seed('web', dir);

    await withServer({}, async (client) => {
      const missing = await callJson<ToolError>(client, 'read_remote_file', {
        alias: 'web',
        path: 'nope.conf',
      });
      expect(missing.isError).toBe(true);
      expect(missing.data.errorKind).toBe('not_found');
      expect(missing.data.hint).toContain('remote_path');

      const directory = await callJson<ToolError>(client, 'read_remote_file', {
        alias: 'web',
        path: '.',
      });
      expect(directory.isError).toBe(true);
      expect(directory.data.errorKind).toBe('is_a_directory');
    });
  });

  test('refuses binary files', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x41]));
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ToolError>(client, 'read_remote_file', {
        alias: 'web',
        path: 'blob.bin',
      });
      expect(result.isError).toBe(true);
      expect(result.data.errorKind).toBe('binary_file');
    });
  });

  test('reports permission denied', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      return;
    }
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'secret.conf');
    fs.writeFileSync(file, 'secret\n');
    fs.chmodSync(file, 0o000);
    seed('web', dir);

    try {
      await withServer({}, async (client) => {
        const result = await callJson<ToolError>(client, 'read_remote_file', {
          alias: 'web',
          path: 'secret.conf',
        });
        expect(result.isError).toBe(true);
        expect(result.data.errorKind).toBe('permission_denied');
      });
    } finally {
      fs.chmodSync(file, 0o644);
    }
  });

  test('supports tail and reports hasMore/nextOffset for ranges', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(
      path.join(dir, 'app.conf'),
      Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n') + '\n',
    );
    seed('web', dir);

    await withServer({}, async (client) => {
      const tail = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'app.conf',
        tail: 3,
      });
      expect(tail.isError).toBe(false);
      expect(tail.data).toMatchObject({
        ok: true,
        startLine: 8,
        endLine: 10,
        totalLines: 10,
        truncated: false,
        hasMore: false,
      });
      expect(tail.data.content).toBe('   8\tline 8\n   9\tline 9\n  10\tline 10\n');
      expect(tail.data.nextOffset).toBeUndefined();

      const more = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'app.conf',
        offset: 3,
        limit: 4,
      });
      expect(more.data).toMatchObject({ endLine: 6, hasMore: true, nextOffset: 7, truncated: true });

      const end = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'app.conf',
        offset: 8,
      });
      expect(end.data).toMatchObject({ endLine: 10, hasMore: false, truncated: false });
      expect(end.data.nextOffset).toBeUndefined();

      const short = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'app.conf',
        tail: 50,
      });
      expect(short.data).toMatchObject({ startLine: 1, endLine: 10, hasMore: false });
      expect(short.data.content.split('\n')).toHaveLength(11);
    });
  });

  test('keeps the byte cap at the end of a tail and rejects offset+tail', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(
      path.join(dir, 'big.log'),
      Array.from({ length: 40 }, (_, index) => `line ${index + 1} ${'x'.repeat(40)}`).join('\n') + '\n',
    );
    fs.writeFileSync(path.join(dir, 'empty.txt'), '');
    seed('web', dir);

    await withServer({}, async (client) => {
      const tail = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'big.log',
        tail: 40,
        maxBytes: 200,
        lineNumbers: false,
      });
      expect(tail.isError).toBe(false);
      expect(tail.data.truncated).toBe(true);
      expect(tail.data.endLine).toBe(40);
      expect(tail.data.hasMore).toBe(false);
      // The cap keeps the newest bytes, so the content ends at EOF.
      expect(tail.data.content.endsWith('line 40 ' + 'x'.repeat(40) + '\n')).toBe(true);
      expect(tail.data.content.startsWith('line 40')).toBe(false);
      expect(Buffer.byteLength(tail.data.content, 'utf8')).toBeLessThanOrEqual(200);

      const both = await callJson<ToolError>(client, 'read_remote_file', {
        alias: 'web',
        path: 'big.log',
        offset: 2,
        tail: 2,
      });
      expect(both.isError).toBe(true);
      expect(both.data.errorKind).toBe('invalid_input');

      const empty = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'empty.txt',
      });
      expect(empty.data).toMatchObject({ totalLines: 0, endLine: 0, hasMore: false });
      expect(empty.data.hint).toBeUndefined();
    });
  });

  test('never splits a multibyte character when a tail is byte-capped', async () => {
    useLocalShell();
    const dir = workDir();
    const line = '€'.repeat(50);
    fs.writeFileSync(
      path.join(dir, 'utf8.log'),
      Array.from({ length: 10 }, () => line).join('\n') + '\n',
    );
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'utf8.log',
        tail: 10,
        maxBytes: 200,
        lineNumbers: false,
      });
      expect(result.isError).toBe(false);
      expect(result.data.truncated).toBe(true);
      expect(result.data.content).not.toContain('\uFFFD');
      expect(Buffer.byteLength(result.data.content, 'utf8')).toBeLessThanOrEqual(200);
      for (const returned of result.data.content.split('\n')) {
        expect(returned === '' || returned === line).toBe(true);
      }
      expect(result.data.content.endsWith(`${line}\n`)).toBe(true);
    });
  });

  test('marks a forward line cut by maxBytes as partial and keeps its remainder for the next read', async () => {
    useLocalShell();
    const dir = workDir();
    const long = 'x'.repeat(300);
    fs.writeFileSync(path.join(dir, 'longline.txt'), `ok\n${long}\nend\n`);
    seed('web', dir);

    await withServer({}, async (client) => {
      const first = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'longline.txt',
        maxBytes: 100,
        lineNumbers: false,
      });
      // The complete line before the fragment comes back, and nextOffset points
      // at the long line rather than past it: no byte of it is lost.
      expect(first.data).toMatchObject({
        startLine: 1,
        endLine: 1,
        totalLines: 3,
        truncated: true,
        hasMore: true,
        nextOffset: 2,
      });
      expect(first.data.partialLine).toBeUndefined();
      expect(first.data.content).toBe('ok\n');

      const second = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'longline.txt',
        offset: 2,
        maxBytes: 100,
        lineNumbers: false,
      });
      // Nothing complete fits, so the fragment is returned as partial with no
      // nextOffset (that would skip the rest of the line) and a maxBytes hint.
      expect(second.data).toMatchObject({
        startLine: 2,
        endLine: 2,
        totalLines: 3,
        truncated: true,
        partialLine: true,
        hasMore: true,
      });
      expect(second.data.nextOffset).toBeUndefined();
      expect(second.data.hint).toContain('maxBytes');
      expect(second.data.content).toBe('x'.repeat(100));
    });
  });

  test('keeps a complete line when a tail byte cap lands exactly on a boundary', async () => {
    useLocalShell();
    const dir = workDir();
    // 100 lines of exactly 9 characters plus "\n" = 10 bytes each.
    const rows = Array.from(
      { length: 100 },
      (_, index) => `row ${String(index + 1).padStart(5, '0')}`,
    );
    fs.writeFileSync(path.join(dir, 'rows.log'), rows.join('\n') + '\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'rows.log',
        tail: 100,
        maxBytes: 100,
        lineNumbers: false,
      });
      // The byte before the 100-byte window is the newline ending row 90, so
      // all ten complete rows fit instead of the oldest one being dropped.
      expect(result.data).toMatchObject({
        startLine: 91,
        endLine: 100,
        totalLines: 100,
        truncated: true,
        hasMore: false,
      });
      expect(result.data.content).toBe(rows.slice(90).join('\n') + '\n');
      expect(result.data.content.split('\n')).toHaveLength(11);
    });
  });

  test('returns a partial line instead of an empty body when one line exceeds maxBytes', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'oneline.txt'), `${'y'.repeat(100)}\n`);
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'oneline.txt',
        tail: 1,
        maxBytes: 100,
        lineNumbers: false,
      });
      expect(result.data).toMatchObject({
        totalLines: 1,
        startLine: 1,
        endLine: 1,
        truncated: true,
        hasMore: false,
        partialLine: true,
      });
      expect(result.data.nextOffset).toBeUndefined();
      expect(result.data.content).toBe('y'.repeat(99));
      expect(result.data.hint).toContain('raise maxBytes');
      expect(result.data.hint).not.toContain('past the end');
    });
  });
});

describe('list_remote_dir', () => {
  test('lists files, dirs, symlinks, and hidden entries with metadata', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'app.conf'), 'server {\n}\n');
    fs.chmodSync(path.join(dir, 'app.conf'), 0o640);
    fs.mkdirSync(path.join(dir, 'conf.d'));
    fs.symlinkSync('app.conf', path.join(dir, 'link.conf'));
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ListResult>(client, 'list_remote_dir', { alias: 'web' });

      expect(result.isError).toBe(false);
      expect(result.data).toMatchObject({ ok: true, path: '.', truncated: false });
      const byName = new Map(result.data.entries.map(entry => [entry.name, entry]));
      expect([...byName.keys()].sort()).toEqual(['.env', 'app.conf', 'conf.d', 'link.conf']);

      const file = byName.get('app.conf');
      expect(file).toMatchObject({ type: 'file', size: 11, mode: '640' });
      expect(file?.mtime).toBeGreaterThan(0);

      expect(byName.get('conf.d')).toMatchObject({ type: 'directory' });
      expect(byName.get('.env')).toMatchObject({ type: 'file' });
      expect(byName.get('link.conf')).toMatchObject({ type: 'symlink', target: 'app.conf' });
    });
  });

  test('handles names with spaces, tabs, and newlines', async () => {
    useLocalShell();
    const dir = workDir();
    const weird = 'tab\there\nnew file.conf';
    fs.writeFileSync(path.join(dir, weird), 'x');
    fs.writeFileSync(path.join(dir, 'plain name.conf'), 'yy');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ListResult>(client, 'list_remote_dir', { alias: 'web' });
      expect(result.isError).toBe(false);
      expect(result.data.entries.map(entry => [entry.name, entry.type, entry.size])).toEqual([
        ['plain name.conf', 'file', 2],
        [weird, 'file', 1],
      ]);
    });
  });

  test('does not mistake marker-like names or symlink targets for a truncated reply', async () => {
    useLocalShell();
    const dir = workDir();
    // The remote host controls these strings: a name or link target that looks
    // like sshya's old truncation marker must not hide every entry.
    const markerName = '[sshya] truncated: evil.conf';
    fs.writeFileSync(path.join(dir, markerName), 'x');
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.symlinkSync(markerName, path.join(dir, 'link'));
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ListResult>(client, 'list_remote_dir', { alias: 'web' });
      expect(result.isError).toBe(false);
      expect(result.data.truncated).toBe(false);
      const byName = new Map(result.data.entries.map(entry => [entry.name, entry]));
      expect(byName.get(markerName)).toMatchObject({ type: 'file', size: 1 });
      expect(byName.get('link')).toMatchObject({ type: 'symlink', target: markerName });
      expect(byName.get('sub')).toMatchObject({ type: 'directory' });
    });
  });

  test('honors all:false, maxEntries, and an explicit path', async () => {
    useLocalShell();
    const dir = workDir();
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'a.conf'), 'a');
    fs.writeFileSync(path.join(dir, 'b.conf'), 'b');
    fs.writeFileSync(path.join(dir, '.hidden'), 'h');
    fs.writeFileSync(path.join(dir, 'sub', 'deep.conf'), 'd');
    seed('web', dir);

    await withServer({}, async (client) => {
      const visible = await callJson<ListResult>(client, 'list_remote_dir', {
        alias: 'web',
        all: false,
      });
      expect(visible.data.entries.map(entry => entry.name).sort()).toEqual(['a.conf', 'b.conf', 'sub']);

      const capped = await callJson<ListResult>(client, 'list_remote_dir', {
        alias: 'web',
        maxEntries: 2,
      });
      expect(capped.data.entries).toHaveLength(2);
      expect(capped.data.truncated).toBe(true);

      const nested = await callJson<ListResult>(client, 'list_remote_dir', {
        alias: 'web',
        path: 'sub',
      });
      expect(nested.data).toMatchObject({ path: 'sub', truncated: false });
      // Not recursive: only the directory itself, not its children.
      expect(nested.data.entries.map(entry => entry.name)).toEqual(['deep.conf']);

      const empty = await callJson<ListResult>(client, 'list_remote_dir', {
        alias: 'web',
        path: 'sub',
        maxEntries: 100,
      });
      expect(empty.data.entries).toHaveLength(1);
    });
  });

  test('reports missing paths and non-directories', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'file.conf'), 'x');
    seed('web', dir);

    await withServer({}, async (client) => {
      const missing = await callJson<ToolError>(client, 'list_remote_dir', {
        alias: 'web',
        path: 'nope',
      });
      expect(missing.isError).toBe(true);
      expect(missing.data.errorKind).toBe('not_found');

      const file = await callJson<ToolError>(client, 'list_remote_dir', {
        alias: 'web',
        path: 'file.conf',
      });
      expect(file.isError).toBe(true);
      expect(file.data.errorKind).toBe('not_a_directory');
      expect(file.data.hint).toContain('directory');
    });
  });

  test('is available in read-only mode', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'ro.conf'), 'x');
    seed('web', dir);

    await withServer({ readOnly: true }, async (client) => {
      const names = await toolNames(client);
      expect(names).toContain('list_remote_dir');
      const result = await callJson<ListResult>(client, 'list_remote_dir', { alias: 'web' });
      expect(result.isError).toBe(false);
      expect(result.data.entries.map(entry => entry.name)).toEqual(['ro.conf']);
    });
  });
});

describe('replace_in_remote_file', () => {
  test('replaces one exact occurrence and returns a small diff', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'app.conf');
    fs.writeFileSync(file, 'server {\n  port 80;\n}\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'app.conf',
        oldText: 'port 80',
        newText: 'port 8080',
      });

      expect(result.isError).toBe(false);
      expect(result.data.replacements).toBe(1);
      expect(result.data.diff).toContain('-  port 80;');
      expect(result.data.diff).toContain('+  port 8080;');
      expect(fs.readFileSync(file, 'utf8')).toBe('server {\n  port 8080;\n}\n');
    });
  });

  test('replaces multiple occurrences when expectedCount matches', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'vars.conf');
    fs.writeFileSync(file, 'a=1\nb=2\na=3\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'vars.conf',
        oldText: 'a=',
        newText: 'A=',
        expectedCount: 2,
      });

      expect(result.isError).toBe(false);
      expect(result.data.replacements).toBe(2);
      expect(fs.readFileSync(file, 'utf8')).toBe('A=1\nb=2\nA=3\n');
    });
  });

  test('supports deleting text and keeps the original trailing byte', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'delete.conf');
    fs.writeFileSync(file, 'keep\ndrop me\nkeep');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'delete.conf',
        oldText: '\ndrop me',
        newText: '',
      });

      expect(result.isError).toBe(false);
      expect(result.data.replacements).toBe(1);
      expect(fs.readFileSync(file, 'utf8')).toBe('keep\nkeep');
    });
  });

  test('fails with match_count and the matching line numbers', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'dupes.conf');
    fs.writeFileSync(file, 'x\ny\nx\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ToolError & { actualCount: number; matchLines: number[] }>(
        client,
        'replace_in_remote_file',
        {
          alias: 'web',
          path: 'dupes.conf',
          oldText: 'x',
          newText: 'z',
        },
      );

      expect(result.isError).toBe(true);
      expect(result.data.errorKind).toBe('match_count');
      expect(result.data.actualCount).toBe(2);
      expect(result.data.matchLines).toEqual([1, 3]);
      expect(fs.readFileSync(file, 'utf8')).toBe('x\ny\nx\n');
    });
  });

  test('detects a concurrent modification and writes nothing', async () => {
    const dir = workDir();
    const file = path.join(dir, 'race.conf');
    fs.writeFileSync(file, 'original\n');
    const countFile = path.join(tempDir, `race-count-${counter++}`);
    process.env.SSHYA_SSH_BIN = writeScript(
      'ssh-drift.sh',
      [
        `__n=0; [ -f '${countFile}' ] && __n=$(cat '${countFile}')`,
        '__n=$((__n + 1))',
        `printf '%s' "$__n" > '${countFile}'`,
        `if [ "$__n" -ge 2 ]; then printf 'drift\\n' >> '${file}'; fi`,
        'for last; do :; done; exec sh -c "$last"',
      ].join('\n'),
    );
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ToolError>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'race.conf',
        oldText: 'original',
        newText: 'changed',
      });

      expect(result.isError).toBe(true);
      expect(result.data.errorKind).toBe('conflict');
      expect(fs.readFileSync(file, 'utf8')).toBe('original\ndrift\n');
    });
  });

  test.skipIf(cksumBin === undefined)(
    'reports a checksum tool that exists but fails as a conflict, not missing_tool',
    async () => {
      const binDir = path.join(tempDir, `fake-checksum-${counter++}`);
      fs.mkdirSync(binDir);
      const countFile = path.join(tempDir, `cksum-count-${counter++}`);
      const failing = '#!/bin/sh\nexit 1\n';
      for (const tool of ['md5sum', 'sha256sum', 'sum']) {
        fs.writeFileSync(path.join(binDir, tool), failing, { mode: 0o755 });
      }
      // The read fingerprints with cksum; the write verification gets a
      // failure, and no fallback tool works. That is "the file became
      // unreadable", not "the host has no checksum tool".
      fs.writeFileSync(
        path.join(binDir, 'cksum'),
        [
          '#!/bin/sh',
          `n=$(cat '${countFile}' 2>/dev/null || echo 0)`,
          'n=$((n + 1))',
          `echo "$n" > '${countFile}'`,
          '[ "$n" -gt 1 ] && exit 1',
          `exec '${cksumBin!}'`,
        ].join('\n'),
        { mode: 0o755 },
      );
      useLocalShellWith('sh', `PATH='${binDir}':"$PATH" `);
      const dir = workDir();
      const file = path.join(dir, 'flaky.conf');
      fs.writeFileSync(file, 'port 80\n');
      seed('web', dir);

      await withServer({}, async (client) => {
        const result = await callJson<ToolError>(client, 'replace_in_remote_file', {
          alias: 'web',
          path: 'flaky.conf',
          oldText: 'port 80',
          newText: 'port 8080',
        });

        expect(result.isError).toBe(true);
        expect(result.data.errorKind).toBe('conflict');
        expect(result.data.hint).toContain('read_remote_file');
        expect(result.data.hint).not.toContain('Install coreutils');
        expect(fs.readFileSync(file, 'utf8')).toBe('port 80\n');
      });
    },
  );

  test('preserves file mode across an atomic edit', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'mode.conf');
    fs.writeFileSync(file, 'keep me\n');
    fs.chmodSync(file, 0o640);
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'mode.conf',
        oldText: 'keep',
        newText: 'kept',
      });

      expect(result.isError).toBe(false);
      expect(fs.statSync(file).mode & 0o777).toBe(0o640);
      expect(fs.readFileSync(file, 'utf8')).toBe('kept me\n');
      expect(fs.readdirSync(dir).filter(name => name.includes('.sshya-tmp'))).toEqual([]);
    });
  });

  test('edits the file behind a symlink and leaves the link intact', async () => {
    useLocalShell();
    const dir = workDir();
    const target = path.join(dir, 'real.conf');
    const link = path.join(dir, 'link.conf');
    fs.writeFileSync(target, 'server {\n  port 80;\n}\n');
    fs.chmodSync(target, 0o640);
    fs.symlinkSync(target, link);
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'link.conf',
        oldText: 'port 80',
        newText: 'port 8080',
      });

      expect(result.isError).toBe(false);
      expect(result.data).toMatchObject({ ok: true, replacements: 1, mode: '640' });
      expect(fs.readFileSync(target, 'utf8')).toBe('server {\n  port 8080;\n}\n');
      // The link must still be a link, still point at the same file, and the
      // real file keeps its mode.
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(link)).toBe(target);
      expect(fs.statSync(target).mode & 0o777).toBe(0o640);
      expect(fs.readdirSync(dir).filter(name => name.includes('.sshya-tmp'))).toEqual([]);
    });
  });

  test('rejects non-UTF-8 files without modifying them', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'latin1.conf');
    const original = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in Latin-1
    fs.writeFileSync(file, original);
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ToolError>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'latin1.conf',
        oldText: 'caf',
        newText: 'kat',
      });

      expect(result.isError).toBe(true);
      expect(result.data.errorKind).toBe('not_utf8');
      expect(result.data.hint).toContain('copy_file');
      expect(fs.readFileSync(file)).toEqual(original);
    });
  });

  test('refuses FIFOs instead of blocking until the timeout', async () => {
    useLocalShell();
    const dir = workDir();
    if (!makeMkfifo(path.join(dir, 'pipe'))) {
      return;
    }
    seed('web', dir);

    await withServer({}, async (client) => {
      const read = await callJson<ToolError>(client, 'read_remote_file', {
        alias: 'web',
        path: 'pipe',
      });
      expect(read.isError).toBe(true);
      expect(read.data.errorKind).toBe('not_a_regular_file');

      const replace = await callJson<ToolError>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'pipe',
        oldText: 'x',
        newText: 'y',
      });
      expect(replace.isError).toBe(true);
      expect(replace.data.errorKind).toBe('not_a_regular_file');
    });
  });

  test('preserves a UTF-8 BOM across an edit', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'bom.conf');
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    fs.writeFileSync(file, Buffer.concat([bom, Buffer.from('key=old\n')]));
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'bom.conf',
        oldText: 'old',
        newText: 'new',
      });

      expect(result.isError).toBe(false);
      expect(fs.readFileSync(file)).toEqual(Buffer.concat([bom, Buffer.from('key=new\n')]));
    });
  });

  test('keeps setuid bits by restoring the mode after chown', async () => {
    if (process.platform !== 'linux') {
      return;
    }
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'setuid.conf');
    fs.writeFileSync(file, 'exec me\n');
    fs.chmodSync(file, 0o4755);
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'setuid.conf',
        oldText: 'exec',
        newText: 'run',
      });

      expect(result.isError).toBe(false);
      expect(fs.statSync(file).mode & 0o7777).toBe(0o4755);
      expect(fs.readFileSync(file, 'utf8')).toBe('run me\n');
    });
  });

  test('applies edits[] sequentially and totals replacements', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'multi.conf');
    fs.writeFileSync(file, 'alpha=one\nbeta=one\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'multi.conf',
        edits: [
          { oldText: 'one', newText: 'two', expectedCount: 2 },
          { oldText: 'alpha=two', newText: 'alpha=three' },
        ],
      });

      expect(result.isError).toBe(false);
      expect(result.data.replacements).toBe(3);
      expect(result.data.diff).toContain('-alpha=one');
      expect(result.data.diff).toContain('+alpha=three');
      // The second edit only matches after the first one ran.
      expect(fs.readFileSync(file, 'utf8')).toBe('alpha=three\nbeta=two\n');
    });
  });

  test('fails a multi-edit with editIndex and leaves the file untouched', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'ordered.conf');
    fs.writeFileSync(file, 'a\nb\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ToolError & { editIndex: number; actualCount: number; expectedCount: number }>(
        client,
        'replace_in_remote_file',
        {
          alias: 'web',
          path: 'ordered.conf',
          edits: [
            { oldText: 'a', newText: 'A' },
            { oldText: 'b', newText: 'B', expectedCount: 2 },
          ],
        },
      );

      expect(result.isError).toBe(true);
      expect(result.data.errorKind).toBe('match_count');
      expect(result.data.editIndex).toBe(1);
      expect(result.data.actualCount).toBe(1);
      expect(result.data.expectedCount).toBe(2);
      expect(fs.readFileSync(file, 'utf8')).toBe('a\nb\n');
    });
  });

  test('requires exactly one of edits[] or oldText/newText', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'choice.conf'), 'x\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const both = await callJson<ToolError>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'choice.conf',
        oldText: 'x',
        newText: 'y',
        edits: [{ oldText: 'x', newText: 'z' }],
      });
      expect(both.isError).toBe(true);
      expect(both.data.errorKind).toBe('invalid_input');

      const neither = await callJson<ToolError>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'choice.conf',
      });
      expect(neither.isError).toBe(true);
      expect(neither.data.errorKind).toBe('invalid_input');
      expect(fs.readFileSync(path.join(dir, 'choice.conf'), 'utf8')).toBe('x\n');
    });
  });

  test('dryRun returns the diff and counts without writing', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'dry.conf');
    fs.writeFileSync(file, 'port 80\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const preview = await callJson<ReplaceResult & { dryRun?: boolean }>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'dry.conf',
        oldText: 'port 80',
        newText: 'port 8080',
        dryRun: true,
      });
      expect(preview.isError).toBe(false);
      expect(preview.data).toMatchObject({ ok: true, replacements: 1, dryRun: true });
      expect(preview.data.diff).toContain('+port 8080');
      expect(fs.readFileSync(file, 'utf8')).toBe('port 80\n');

      const applied = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'dry.conf',
        oldText: 'port 80',
        newText: 'port 8080',
      });
      expect(applied.isError).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe('port 8080\n');
    });
  });

  test('refuses readonly connections', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'locked.conf');
    fs.writeFileSync(file, 'unchanged\n');
    seed('web', dir, true);

    await withServer({}, async (client) => {
      const result = await callJson<ToolError>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'locked.conf',
        oldText: 'unchanged',
        newText: 'changed',
      });

      expect(result.isError).toBe(true);
      expect(result.data.errorKind).toBe('connection_readonly');
      expect(fs.readFileSync(file, 'utf8')).toBe('unchanged\n');
    });
  });

  test('is absent in read-only mode while the read tools remain', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'ro.conf');
    fs.writeFileSync(file, 'one\n');
    seed('web', dir);

    await withServer({ readOnly: true }, async (client) => {
      const names = await toolNames(client);
      expect(names).toContain('read_remote_file');
      expect(names).toContain('grep_remote');
      expect(names).toContain('stat_remote');
      expect(names).not.toContain('replace_in_remote_file');

      const denied = await client.callTool({
        name: 'replace_in_remote_file',
        arguments: { alias: 'web', path: 'ro.conf', oldText: 'one', newText: 'two' },
      });
      expect(denied.isError).toBe(true);
      expect(fs.readFileSync(file, 'utf8')).toBe('one\n');
    });
  });
});

describe('file tool responses', () => {
  test('are minified like the rest of the MCP surface', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'mini.conf'), 'one\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const read = await client.callTool({ name: 'read_remote_file', arguments: { alias: 'web', path: 'mini.conf' } });
      const readText = (read.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(readText).toBe(JSON.stringify(JSON.parse(readText)));
      expect(readText).not.toContain('\n');

      // Regressions for the same contract on the other file tools.
      const stat = await client.callTool({ name: 'stat_remote', arguments: { alias: 'web', paths: ['mini.conf'] } });
      const statText = (stat.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(statText).toBe(JSON.stringify(JSON.parse(statText)));

      const missing = await client.callTool({ name: 'read_remote_file', arguments: { alias: 'web', path: 'gone' } });
      const missingText = (missing.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(missingText).toBe(JSON.stringify(JSON.parse(missingText)));
      expect(missing.isError).toBe(true);
    });
  });
});

describe('grep_remote', () => {
  test('returns compact file:line:text matches and honors glob and limits', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'a.conf'), 'alpha\nneedle here\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'needle too\n');
    fs.writeFileSync(path.join(dir, 'many.log'), 'needle 1\nneedle 2\nneedle 3\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const all = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
      });
      expect(all.isError).toBe(false);
      expect(all.data.truncated).toBe(false);
      expect(all.data.matches.sort()).toEqual([
        'a.conf:2:needle here',
        'b.txt:1:needle too',
        'many.log:1:needle 1',
        'many.log:2:needle 2',
        'many.log:3:needle 3',
      ]);

      const globbed = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
        glob: '*.conf',
      });
      expect(globbed.data.matches).toEqual(['a.conf:2:needle here']);

      const limited = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
        path: 'many.log',
        maxMatches: 2,
      });
      expect(limited.data.matches).toHaveLength(2);
      expect(limited.data.truncated).toBe(true);

      const none = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'absent',
      });
      expect(none.isError).toBe(false);
      expect(none.data.matches).toEqual([]);
    });
  });

  test('keeps the file name when the search path is a single file', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'one.conf'), 'needle\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
        path: 'one.conf',
      });
      expect(result.isError).toBe(false);
      // GNU grep drops the file name for a lone file operand unless -H is set.
      expect(result.data.matches).toEqual(['one.conf:1:needle']);
    });
  });

  test('finds nested files with a glob (works without grep --include)', async () => {
    useLocalShell();
    const dir = workDir();
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'top.conf'), 'needle top\n');
    fs.writeFileSync(path.join(dir, 'sub', 'deep.conf'), 'needle deep\n');
    fs.writeFileSync(path.join(dir, 'sub', 'other.txt'), 'needle text\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
        glob: '*.conf',
      });
      expect(result.isError).toBe(false);
      expect(result.data.matches.sort()).toEqual(['sub/deep.conf:1:needle deep', 'top.conf:1:needle top']);
    });
  });

  test('supports ignoreCase and fixed strings', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'patterns.txt'), 'a.b\naxb\nNEEDLE\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const regex = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'a.b',
        fixed: false,
      });
      expect(regex.data.matches.sort()).toEqual(['patterns.txt:1:a.b', 'patterns.txt:2:axb']);

      const fixed = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'a.b',
        fixed: true,
      });
      expect(fixed.data.matches).toEqual(['patterns.txt:1:a.b']);

      const insensitive = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
        ignoreCase: true,
      });
      expect(insensitive.data.matches).toEqual(['patterns.txt:3:NEEDLE']);
    });
  });

  test('skips .git and node_modules by default and accepts custom excludes', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'app.conf'), 'needle app\n');
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'config'), 'needle git\n');
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'node_modules', 'pkg.js'), 'needle module\n');
    fs.mkdirSync(path.join(dir, 'vendor'));
    fs.writeFileSync(path.join(dir, 'vendor', 'lib.php'), 'needle vendor\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const defaults = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
      });
      expect(defaults.data.matches.sort()).toEqual(['app.conf:1:needle app', 'vendor/lib.php:1:needle vendor']);

      const custom = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
        exclude: ['vendor', '.git'],
      });
      expect(custom.data.matches.sort()).toEqual(['app.conf:1:needle app', 'node_modules/pkg.js:1:needle module']);

      const none = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
        exclude: [],
      });
      expect(none.data.matches).toHaveLength(4);
    });
  });

  test('follows a symlinked file operand, skips binaries, and hints on bad regexes', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'real.conf'), 'needle real\n');
    fs.symlinkSync('real.conf', path.join(dir, 'linked.conf'));
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from('needle\0binary\n', 'utf8'));
    seed('web', dir);

    await withServer({}, async (client) => {
      // find -H follows symlinks given on the command line, matching grep -r.
      const linked = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
        path: 'linked.conf',
      });
      expect(linked.isError).toBe(false);
      expect(linked.data.matches).toEqual(['linked.conf:1:needle real']);

      const binary = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
      });
      expect(binary.data.matches.sort()).toEqual(['real.conf:1:needle real']);

      const invalid = await callJson<ToolError>(client, 'grep_remote', {
        alias: 'web',
        pattern: '(',
      });
      expect(invalid.isError).toBe(true);
      expect(invalid.data.errorKind).toBe('invalid_pattern');
      expect(invalid.data.hint).toContain('fixed: true');
    });
  });

  test('surfaces SSH-layer failures such as algorithm negotiation, not grep_failed', async () => {
    process.env.SSHYA_SSH_BIN = writeScript(
      'ssh-algorithm.sh',
      [
        "printf 'Unable to negotiate with 203.0.113.10 port 22: no matching host key type found. Their offer: ssh-rsa\\n' >&2",
        'exit 255',
      ].join('\n'),
    );
    seed('web', workDir());

    await withServer({}, async (client) => {
      const result = await callJson<ToolError>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
      });
      expect(result.isError).toBe(true);
      expect(result.data.errorKind).toBe('algorithm');
      expect(result.data.hint).toContain('HostKeyAlgorithms');
      expect(result.data.hint).not.toContain('fixed: true');
    });
  });

  test('does not return outputId when only stderr was spilled', async () => {
    const previousSpillDir = process.env.SSHYA_SPILL_DIR;
    const spillDir = path.join(tempDir, `grep-stderr-spill-${counter++}`);
    process.env.SSHYA_SPILL_DIR = spillDir;
    process.env.SSHYA_SSH_BIN = writeScript(
      'ssh-grep-stderr-spill.sh',
      [
        'i=0',
        'while [ "$i" -lt 500 ]; do printf "warning %04d padding padding padding padding\\n" "$i" >&2; i=$((i+1)); done',
        "printf 'a.conf:1:needle\\n'",
        'exit 0',
      ].join('\n'),
    );
    seed('web', workDir());
    try {
      await withServer({}, async (client) => {
        const result = await callJson<GrepResult & { outputId?: string }>(client, 'grep_remote', {
          alias: 'web',
          pattern: 'needle',
        });
        expect(result.isError).toBe(false);
        expect(result.data.matches).toEqual(['a.conf:1:needle']);
        expect(result.data.outputId).toBeUndefined();
      });
      const files = fs.readdirSync(spillDir);
      expect(files.some(name => name.endsWith('.stderr'))).toBe(true);
      expect(files.some(name => name.endsWith('.stdout'))).toBe(false);
      expect(files.some(name => name.endsWith('.json'))).toBe(true);
    } finally {
      if (previousSpillDir === undefined) {
        delete process.env.SSHYA_SPILL_DIR;
      } else {
        process.env.SSHYA_SPILL_DIR = previousSpillDir;
      }
    }
  });
});

describe('stat_remote', () => {
  test('reports type, size, mode, and mtime for each path', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'stat.conf');
    fs.writeFileSync(file, '12345\n');
    fs.chmodSync(file, 0o644);
    fs.mkdirSync(path.join(dir, 'nested'));
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<StatResult>(client, 'stat_remote', {
        alias: 'web',
        paths: ['stat.conf', 'nested', 'missing.conf'],
      });

      expect(result.isError).toBe(false);
      const [fileEntry, dirEntry, missing] = result.data.entries;
      expect(fileEntry).toMatchObject({ path: 'stat.conf', type: 'file', size: 6, mode: '644' });
      expect(fileEntry?.mtime).toBeGreaterThan(0);
      expect(dirEntry).toMatchObject({ path: 'nested', type: 'directory' });
      expect(missing).toEqual({ path: 'missing.conf', type: 'missing' });
      expect(result.data.truncated).toBe(false);
    });
  });

  test('keeps rows aligned for paths with tabs and newlines', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'plain.conf'), 'plain\n');
    const weird = 'tab\there\nnew.conf';
    fs.writeFileSync(path.join(dir, weird), 'weird\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<StatResult>(client, 'stat_remote', {
        alias: 'web',
        paths: ['plain.conf', weird, 'missing.conf'],
      });

      expect(result.isError).toBe(false);
      expect(result.data.entries.map(entry => [entry.path, entry.type])).toEqual([
        ['plain.conf', 'file'],
        [weird, 'file'],
        ['missing.conf', 'missing'],
      ]);
      expect(result.data.truncated).toBe(false);
    });
  });
});

describe('missing remote_path', () => {
  test('fails instead of running in $HOME when the stored remote_path is gone', async () => {
    const home = workDir();
    fs.writeFileSync(path.join(home, 'needle.conf'), 'needle in home\n');
    // The fake ssh runs the remote script with this HOME, so the old
    // `cd ... && <script>` form would find the file after the cd failed.
    useLocalShellWith('sh', `HOME='${home}' `);
    const missing = path.join(tempDir, `missing-remote-path-${counter++}`);
    seed('web', missing);

    await withServer({}, async (client) => {
      const grep = await callJson<ToolError>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
      });
      expect(grep.isError).toBe(true);
      expect((grep.data as { matches?: unknown }).matches).toBeUndefined();

      const run = await callJson<{ ok: boolean; exitCode?: number; stdout?: string; stderr?: string }>(
        client,
        'run_command',
        { alias: 'web', command: 'echo first\npwd' },
      );
      expect(run.isError).toBe(true);
      expect(run.data.ok).toBe(false);
      expect(run.data.exitCode).not.toBe(0);
      expect(run.data.stderr ?? '').toContain('cd');
      expect(run.data.stdout ?? '').not.toContain(home);
    });
  });
});

describe('atomic write_remote_file', () => {
  test('uses a unique temp path per call so concurrent edits cannot collide', () => {
    const tempOf = (command: string): string => /__sshya_tmp=.*\.sshya-tmp\.([a-z0-9]+)/.exec(command)?.[1] ?? '';
    const firstCommand = buildAtomicWriteCommand({ target: '/srv/app.conf' });
    const secondCommand = buildAtomicWriteCommand({ target: '/srv/app.conf' });
    const first = tempOf(firstCommand);
    const second = tempOf(secondCommand);

    expect(first).not.toBe('');
    expect(second).not.toBe('');
    expect(first).not.toBe(second);
    // A literal `$$` would be single-quoted by quoteRemotePath and never
    // expanded, which is the bug this test pins.
    expect(firstCommand).not.toContain('$$');
    // The temp path is derived from the resolved target at runtime so a
    // symlink pointing at another filesystem still gets a same-directory rename.
    expect(firstCommand).toContain('__sshya_tmp=$__sshya_dir/.$__sshya_base.sshya-tmp.');
  });

  test('creates the temp file under umask 077 before writing', () => {
    const command = buildAtomicWriteCommand({ target: '/srv/.env' });
    const umaskIndex = command.indexOf('umask 077');
    const writeIndex = command.indexOf('cat > "$__sshya_tmp"');
    expect(umaskIndex).toBeGreaterThan(0);
    expect(writeIndex).toBeGreaterThan(0);
    expect(umaskIndex).toBeLessThan(writeIndex);
  });

  test('gives a new atomic file the default mode of the original umask', async () => {
    useLocalShell();
    const dir = workDir();
    seed('web', dir);
    // The local "remote" shell inherits this process umask; restore it after.
    const previousUmask = process.umask(0o022);

    try {
      await withServer({}, async (client) => {
      const result = await callJson<{ ok: boolean }>(client, 'write_remote_file', {
        alias: 'web',
        path: '.env',
        content: 'SECRET=1\n',
        atomic: true,
      });

      expect(result.isError).toBe(false);
      // 0666 & ~022: a web root file must stay readable, not silently 0600.
      expect(fs.statSync(path.join(dir, '.env')).mode & 0o777).toBe(0o644);
      expect(fs.readdirSync(dir).filter(name => name.includes('sshya-tmp'))).toEqual([]);
      });
    } finally {
      process.umask(previousUmask);
    }
  });

  test('keeps a 0600 file at 0600 across an atomic edit', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, 'SECRET=1\n');
    fs.chmodSync(file, 0o600);
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: '.env',
        oldText: '1',
        newText: '2',
      });
      expect(result.isError).toBe(false);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(file, 'utf8')).toBe('SECRET=2\n');
    });
  });

  test('reads mode, uid, and gid with a single stat invocation', () => {
    // Each remote `stat` is its own process. Three of them per write showed up
    // clearly against a real sshd, so keep this at one. Fields are split with
    // parameter expansion because login shells such as zsh do not word-split
    // unquoted expansions.
    // (A second `stat` only runs for a brand-new file, on the umask probe.)
    const command = buildAtomicWriteCommand({ target: '/srv/app.conf' });
    expect(command.match(/stat -c '%a %u %g'/g)?.length).toBe(1);
    expect(command).toContain('__sshya_uid=${__sshya_rest%% *}');
    expect(command).not.toContain('set --');
  });

  test('renames a temp file into place and preserves the mode', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'atomic.conf');
    fs.writeFileSync(file, 'old\n');
    fs.chmodSync(file, 0o640);
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<{ ok: boolean; bytesWritten: number; atomic: boolean }>(
        client,
        'write_remote_file',
        {
          alias: 'web',
          path: 'atomic.conf',
          content: 'new\n',
          atomic: true,
        },
      );

      expect(result.isError).toBe(false);
      expect(result.data).toMatchObject({ ok: true, bytesWritten: 4, atomic: true });
      expect(fs.readFileSync(file, 'utf8')).toBe('new\n');
      expect(fs.statSync(file).mode & 0o777).toBe(0o640);
      expect(fs.readdirSync(dir).filter(name => name.includes('.sshya-tmp'))).toEqual([]);
    });
  });

  test('creates a new file atomically', async () => {
    useLocalShell();
    const dir = workDir();
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<{ ok: boolean }>(client, 'write_remote_file', {
        alias: 'web',
        path: 'fresh.conf',
        content: 'hello\n',
        atomic: true,
      });

      expect(result.isError).toBe(false);
      expect(fs.readFileSync(path.join(dir, 'fresh.conf'), 'utf8')).toBe('hello\n');
    });
  });

  test('writes through a symlink and leaves the link intact', async () => {
    useLocalShell();
    const dir = workDir();
    const target = path.join(dir, 'real.yml');
    const link = path.join(dir, 'link.yml');
    fs.writeFileSync(target, 'port: 80\n');
    fs.chmodSync(target, 0o640);
    fs.symlinkSync(target, link);
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<{ ok: boolean }>(client, 'write_remote_file', {
        alias: 'web',
        path: 'link.yml',
        content: 'port: 8080\n',
        atomic: true,
      });

      expect(result.isError).toBe(false);
      expect(fs.readFileSync(target, 'utf8')).toBe('port: 8080\n');
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(link)).toBe(target);
      expect(fs.statSync(target).mode & 0o777).toBe(0o640);
    });
  });

  test('refuses to atomically write over a directory', async () => {
    useLocalShell();
    const dir = workDir();
    fs.mkdirSync(path.join(dir, 'nested'));
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<ToolError>(client, 'write_remote_file', {
        alias: 'web',
        path: 'nested',
        content: 'not a directory\n',
        atomic: true,
      });

      expect(result.isError).toBe(true);
      expect(result.data.errorKind).toBe('is_a_directory');
      expect(fs.statSync(path.join(dir, 'nested')).isDirectory()).toBe(true);
      expect(fs.readdirSync(path.join(dir, 'nested'))).toEqual([]);
      expect(fs.readdirSync(dir).filter(name => name.includes('.sshya-tmp'))).toEqual([]);
    });
  });

  test('appends atomically without losing the existing bytes', async () => {
    useLocalShell();
    const dir = workDir();
    const file = path.join(dir, 'append.conf');
    fs.writeFileSync(file, 'one\n');
    fs.chmodSync(file, 0o600);
    seed('web', dir);

    await withServer({}, async (client) => {
      const result = await callJson<{ ok: boolean }>(client, 'write_remote_file', {
        alias: 'web',
        path: 'append.conf',
        content: 'two\n',
        append: true,
        atomic: true,
      });

      expect(result.isError).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe('one\ntwo\n');
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });
  });
});

const zshBin = findCommand('zsh');
const busyboxBin = findCommand('busybox');

describe('remote shell portability', () => {
  test.skipIf(!zshBin)('runs the edit, write, and glob scripts under zsh', async () => {
    useLocalShellWith(zshBin!);
    const dir = workDir();
    const file = path.join(dir, 'app.conf');
    fs.writeFileSync(file, 'port 80\n');
    fs.chmodSync(file, 0o640);
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'deep.conf'), 'needle deep\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      const replaced = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'app.conf',
        oldText: 'port 80',
        newText: 'port 8080',
      });
      expect(replaced.isError).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe('port 8080\n');
      expect(fs.statSync(file).mode & 0o777).toBe(0o640);

      const written = await callJson<{ ok: boolean }>(client, 'write_remote_file', {
        alias: 'web',
        path: 'app.conf',
        content: 'port 9090\n',
        atomic: true,
      });
      expect(written.isError).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe('port 9090\n');

      const grep = await callJson<GrepResult>(client, 'grep_remote', {
        alias: 'web',
        pattern: 'needle',
        glob: '*.conf',
      });
      expect(grep.isError).toBe(false);
      expect(grep.data.matches).toEqual(['sub/deep.conf:1:needle deep']);

      const listed = await callJson<ListResult>(client, 'list_remote_dir', { alias: 'web' });
      expect(listed.isError).toBe(false);
      expect(listed.data.entries.map(entry => [entry.name, entry.type]).sort()).toEqual([
        ['app.conf', 'file'],
        ['sub', 'directory'],
      ]);

      const tail = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'app.conf',
        tail: 1,
      });
      expect(tail.isError).toBe(false);
      expect(tail.data).toMatchObject({ startLine: 1, endLine: 1, content: '   1\tport 9090\n' });
    });
  });

  test.skipIf(!busyboxBin)('runs with BusyBox applets and falls back to md5sum', async () => {
    const applets = busyboxPath(busyboxBin!);
    useLocalShellWith(path.join(applets, 'sh'), `PATH='${applets}' `);
    const dir = workDir();
    const file = path.join(dir, 'busybox.conf');
    fs.writeFileSync(file, 'port 80\n');
    seed('web', dir);

    await withServer({}, async (client) => {
      // BusyBox 1.30 here has no cksum applet, so this exercises the md5sum
      // fallback on both the read and the verification side.
      const replaced = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'busybox.conf',
        oldText: 'port 80',
        newText: 'port 8080',
      });
      expect(replaced.isError).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe('port 8080\n');

      const written = await callJson<{ ok: boolean }>(client, 'write_remote_file', {
        alias: 'web',
        path: 'busybox.conf',
        content: 'port 9090\n',
        atomic: true,
      });
      expect(written.isError).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe('port 9090\n');

      const listed = await callJson<ListResult>(client, 'list_remote_dir', { alias: 'web' });
      expect(listed.isError).toBe(false);
      expect(listed.data.entries.map(entry => [entry.name, entry.type])).toEqual([
        ['busybox.conf', 'file'],
      ]);
      expect(listed.data.entries[0]?.mode).toMatch(/^[0-7]+$/);

      const tail = await callJson<ReadResult>(client, 'read_remote_file', {
        alias: 'web',
        path: 'busybox.conf',
        tail: 1,
      });
      expect(tail.isError).toBe(false);
      expect(tail.data.content).toBe('   1\tport 9090\n');

      const edited = await callJson<ReplaceResult>(client, 'replace_in_remote_file', {
        alias: 'web',
        path: 'busybox.conf',
        edits: [
          { oldText: 'port 9090', newText: 'port 9091' },
          { oldText: 'port 9091', newText: 'port 9092' },
        ],
      });
      expect(edited.isError).toBe(false);
      expect(edited.data.replacements).toBe(2);
      expect(fs.readFileSync(file, 'utf8')).toBe('port 9092\n');
    });
  });
});

describe('file tool policy', () => {
  test('refuses aliases outside the allowlist before touching the host', async () => {
    useLocalShell();
    const dir = workDir();
    fs.writeFileSync(path.join(dir, 'x.conf'), 'x\n');
    seed('web', dir);
    seed('db', dir);

    await withServer({ aliases: ['web'] }, async (client) => {
      const calls: Array<[string, Record<string, unknown>]> = [
        ['read_remote_file', { alias: 'db', path: 'x.conf' }],
        ['list_remote_dir', { alias: 'db', path: '.' }],
        ['replace_in_remote_file', { alias: 'db', path: 'x.conf', oldText: 'x', newText: 'y' }],
        ['grep_remote', { alias: 'db', pattern: 'x' }],
        ['stat_remote', { alias: 'db', paths: ['x.conf'] }],
      ];

      for (const [name, args] of calls) {
        const result = await callJson<ToolError>(client, name, args);
        expect({ name, isError: result.isError }).toEqual({ name, isError: true });
        expect({ name, errorKind: result.data.errorKind }).toEqual({ name, errorKind: 'alias_not_allowed' });
      }
    });
  });

  test('unknown aliases return alias_not_found with suggestions for every file tool', async () => {
    useLocalShell();
    seed('web01');
    seed('db');
    process.env.SSHYA_SSH_BIN = writeScript('ssh-must-not-run.sh', 'exit 99');

    await withServer({}, async (client) => {
      const calls: Array<[string, Record<string, unknown>]> = [
        ['read_remote_file', { alias: 'webb01', path: 'x.conf' }],
        ['list_remote_dir', { alias: 'webb01', path: '.' }],
        ['grep_remote', { alias: 'webb01', pattern: 'x' }],
        ['stat_remote', { alias: 'webb01', paths: ['x.conf'] }],
        ['replace_in_remote_file', { alias: 'webb01', path: 'x.conf', oldText: 'x', newText: 'y' }],
      ];

      for (const [name, args] of calls) {
        const result = await callJson<ToolError & { suggestions?: string[] }>(client, name, args);
        expect({ name, isError: result.isError }).toEqual({ name, isError: true });
        expect({ name, errorKind: result.data.errorKind }).toEqual({ name, errorKind: 'alias_not_found' });
        expect({ name, hasSuggestion: result.data.suggestions?.includes('web01') }).toEqual({ name, hasSuggestion: true });
      }
    });
  });
});
