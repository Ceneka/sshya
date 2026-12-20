import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initDB, upsertConnection } from '../database';
import { detectInstallMethod, formatMcpUpdateNote } from '../update/install';
import { createMcpServer, type McpServerOptions } from './server';

const ENV_KEYS = [
  'SSHYA_DB',
  'SSHYA_MCP_FEEDBACK',
  'SSHYA_MCP_LARGE_RESPONSE',
  'SSHYA_SSH_BIN',
  'SSHYA_MCP_ALLOW',
  'SSHYA_MCP_READ_ONLY',
  'SSHYA_MCP_LOCK_STORE',
  'SSHYA_UPDATE_CHECK',
] as const;

let tempDir: string;
let counter = 0;
let saved: Record<string, string | undefined> = {};

const openClient = async (options: McpServerOptions = {}) => {
  const server = await createMcpServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'update-notice-test', version: '1.2.3' });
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

const texts = (result: unknown): string[] =>
  (((result as { content?: unknown }).content ?? []) as Array<{ type: string; text?: string }>)
    .map(item => item.text ?? '');

const npmInstall = () => detectInstallMethod('/usr/lib/node_modules/sshya/dist/index.js');

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-mcp-update-test-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  process.env.SSHYA_DB = path.join(tempDir, `store-${counter}-${Date.now()}`, 'sshm.json');
  initDB();
  upsertConnection({ alias: 'web', user: 'tester', host: 'web.example.test' });
});

afterEach(() => {
  counter += 1;
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('MCP update notice', () => {
  test('default createMcpServer has no update notice', async () => {
    const { client, close } = await openClient();
    try {
      const result = await client.callTool({ name: 'get_connection', arguments: { alias: 'web' } });
      expect(texts(result)).toHaveLength(1);
      expect(texts(result)[0]).not.toContain('sshya note');

      const guide = await client.readResource({ uri: 'sshya://guide' });
      const text = (guide.contents[0] as { text?: string } | undefined)?.text ?? '';
      expect(text).toContain('sshya note');
    } finally {
      await close();
    }
  });

  test('appends the note exactly once to the first tool reply', async () => {
    const install = npmInstall();
    const { client, close } = await openClient({
      updateNotice: { current: '0.10.0', latest: '0.11.0', install },
    });
    try {
      const first = texts(await client.callTool({ name: 'get_connection', arguments: { alias: 'web' } }));
      expect(first).toHaveLength(2);
      expect(JSON.parse(first[0]!).alias).toBe('web');
      expect(first[1]).toBe(formatMcpUpdateNote('0.10.0', '0.11.0', install));
      expect(first[1]).toBe(
        'sshya note: sshya 0.11.0 is available (running 0.10.0). Update: npm i -g sshya@latest, then restart the MCP server.',
      );

      const second = texts(await client.callTool({ name: 'get_connection', arguments: { alias: 'web' } }));
      expect(second).toHaveLength(1);
      expect(second[0]).not.toContain('sshya note');
    } finally {
      await close();
    }
  });

  test('does not notify when latest is not newer', async () => {
    const { client, close } = await openClient({
      updateNotice: { current: '0.10.0', latest: '0.10.0', install: npmInstall() },
    });
    try {
      const first = texts(await client.callTool({ name: 'get_connection', arguments: { alias: 'web' } }));
      expect(first).toHaveLength(1);
      expect(first[0]).not.toContain('sshya note');
    } finally {
      await close();
    }
  });

  test('npx install note points the MCP config at npx -y sshya@latest mcp', async () => {
    const { client, close } = await openClient({
      updateNotice: {
        current: '0.10.0',
        latest: '0.11.0',
        install: detectInstallMethod('/home/u/.npm/_npx/abc/node_modules/sshya/dist/index.js'),
      },
    });
    try {
      const first = texts(await client.callTool({ name: 'get_connection', arguments: { alias: 'web' } }));
      expect(first).toHaveLength(2);
      expect(first[1]).toContain('npx -y sshya@latest mcp');
      expect(first[1]).toContain('restart the MCP server');
    } finally {
      await close();
    }
  });

  test('report_issue is skipped and does not consume the one-time note', async () => {
    const { client, close } = await openClient({
      feedback: true,
      updateNotice: { current: '0.10.0', latest: '0.11.0', install: npmInstall() },
    });
    try {
      const report = texts(await client.callTool({
        name: 'report_issue',
        arguments: { category: 'bad_result', summary: 'Something looked wrong' },
      }));
      expect(report).toHaveLength(1);
      expect(JSON.parse(report[0]!).ok).toBe(true);

      const next = texts(await client.callTool({ name: 'get_connection', arguments: { alias: 'web' } }));
      expect(next).toHaveLength(2);
      expect(next[1]).toContain('sshya note: sshya 0.11.0 is available');
    } finally {
      await close();
    }
  });

  test('composes with the feedback large-reply note', async () => {
    process.env.SSHYA_MCP_LARGE_RESPONSE = '1';
    const { client, close } = await openClient({
      feedback: true,
      updateNotice: { current: '0.10.0', latest: '0.11.0', install: npmInstall() },
    });
    try {
      const reply = texts(await client.callTool({ name: 'get_connection', arguments: { alias: 'web' } }));
      expect(reply).toHaveLength(3);
      expect(reply.some(text => text.startsWith('sshya note: this reply is'))).toBe(true);
      expect(reply.some(text => text.startsWith('sshya note: sshya 0.11.0 is available'))).toBe(true);
    } finally {
      await close();
    }
  });

  test('appends once a background check resolves later, not before', async () => {
    let resolveCheck!: (value: string | undefined) => void;
    const check = () => new Promise<string | undefined>(resolve => {
      resolveCheck = resolve;
    });
    const { client, close } = await openClient({
      updateNotice: { current: '0.10.0', install: npmInstall(), check },
    });
    try {
      const before = texts(await client.callTool({ name: 'get_connection', arguments: { alias: 'web' } }));
      expect(before).toHaveLength(1);

      resolveCheck('0.11.0');
      await new Promise(resolve => setTimeout(resolve, 0));

      const after = texts(await client.callTool({ name: 'get_connection', arguments: { alias: 'web' } }));
      expect(after).toHaveLength(2);
      expect(after[1]).toContain('sshya note: sshya 0.11.0 is available');

      const again = texts(await client.callTool({ name: 'get_connection', arguments: { alias: 'web' } }));
      expect(again).toHaveLength(1);
    } finally {
      await close();
    }
  });
});
