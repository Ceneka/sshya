import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  getConnectionByAlias,
  getConnections,
  getStoreLockPath,
  initDB,
  replaceConnections,
  upsertConnection,
} from '../database';
import { controlSocketPath } from '../helpers/control';
import { warmMarkerPath } from '../helpers/warm';
import { createMcpPolicy, parseAliasList, resolveMcpPolicy } from './policy';
import { compactRunResult, createMcpServer, type McpServerOptions } from './server';

type JsonResult<T> = {
  isError: boolean;
  data: T;
};

type ToolError = {
  ok: false;
  error: string;
  errorKind: string;
};

let tempDir: string;
let storeCounter = 0;
let previousDb: string | undefined;
let previousAllow: string | undefined;
let previousReadOnly: string | undefined;
let previousSshBin: string | undefined;
let previousScpBin: string | undefined;
let previousHostKeyChecking: string | undefined;
let previousLockStore: string | undefined;
let previousSpillDir: string | undefined;
let previousSpill: string | undefined;
let previousSpillMax: string | undefined;
let previousSpillTtl: string | undefined;

const seed = (specs: Array<{ alias: string; readonly?: boolean }>): void => {
  for (const spec of specs) {
    upsertConnection({
      alias: spec.alias,
      user: 'tester',
      host: `${spec.alias}.example.test`,
      port: '22',
      readonly: spec.readonly,
    });
  }
};

const writeScript = (name: string, body: string): string => {
  const file = path.join(tempDir, `${storeCounter}-${name}`);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};

const openServer = async (options: McpServerOptions = {}) => {
  const server = await createMcpServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'sshya-test', version: '0.0.0' });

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
  return {
    isError: result.isError === true,
    data: JSON.parse(text) as T,
  };
};

const readTextResource = async (client: Client, uri: string): Promise<string> => {
  const result = await client.readResource({ uri });
  const first = result.contents[0] as { text?: string } | undefined;
  if (!first?.text) {
    throw new Error(`Resource ${uri} returned no text`);
  }
  return first.text;
};

const toolNames = async (client: Client): Promise<string[]> =>
  (await client.listTools()).tools.map(tool => tool.name).sort();

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-mcp-test-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  previousDb = process.env.SSHYA_DB;
  previousAllow = process.env.SSHYA_MCP_ALLOW;
  previousReadOnly = process.env.SSHYA_MCP_READ_ONLY;
  previousSshBin = process.env.SSHYA_SSH_BIN;
  previousScpBin = process.env.SSHYA_SCP_BIN;
  previousHostKeyChecking = process.env.SSHYA_HOST_KEY_CHECKING;
  previousLockStore = process.env.SSHYA_MCP_LOCK_STORE;
  previousSpillDir = process.env.SSHYA_SPILL_DIR;
  previousSpill = process.env.SSHYA_SPILL;
  previousSpillMax = process.env.SSHYA_SPILL_MAX;
  previousSpillTtl = process.env.SSHYA_SPILL_TTL;

  process.env.SSHYA_DB = path.join(tempDir, `sshm-${storeCounter}-${Date.now()}.json`);
  process.env.SSHYA_SPILL_DIR = path.join(tempDir, `spill-${storeCounter}-${Date.now()}`);
  delete process.env.SSHYA_MCP_ALLOW;
  delete process.env.SSHYA_MCP_READ_ONLY;
  delete process.env.SSHYA_MCP_LOCK_STORE;
  delete process.env.SSHYA_HOST_KEY_CHECKING;
  delete process.env.SSHYA_SSH_BIN;
  delete process.env.SSHYA_SCP_BIN;
  delete process.env.SSHYA_SPILL;
  delete process.env.SSHYA_SPILL_MAX;
  delete process.env.SSHYA_SPILL_TTL;
  initDB();
});

afterEach(() => {
  storeCounter += 1;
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
  restore('SSHYA_SCP_BIN', previousScpBin);
  restore('SSHYA_HOST_KEY_CHECKING', previousHostKeyChecking);
  restore('SSHYA_MCP_LOCK_STORE', previousLockStore);
  restore('SSHYA_SPILL_DIR', previousSpillDir);
  restore('SSHYA_SPILL', previousSpill);
  restore('SSHYA_SPILL_MAX', previousSpillMax);
  restore('SSHYA_SPILL_TTL', previousSpillTtl);
});

describe('MCP policy helpers', () => {
  test('parses comma-separated aliases and deduplicates', () => {
    expect(parseAliasList(' web, staging , web, ')).toEqual(['web', 'staging']);
    expect(parseAliasList('')).toEqual([]);
    expect(parseAliasList(undefined)).toEqual([]);
  });

  test('matches simple globs without matching unrelated substrings', () => {
    const policy = createMcpPolicy({ aliases: ['web', 'stg-*', 'db?'] });

    expect(policy.isAliasAllowed('web')).toBe(true);
    expect(policy.isAliasAllowed('stg-web')).toBe(true);
    expect(policy.isAliasAllowed('xstg-web')).toBe(false);
    expect(policy.isAliasAllowed('db1')).toBe(true);
    expect(policy.isAliasAllowed('db12')).toBe(false);
    expect(policy.isAliasAllowed('WEB')).toBe(false);
    expect(policy.inlineSummary()).toBe('Allowed aliases: web, stg-*, db?. Read-only: no.');
  });

  test('unrestricted policy allows every alias', () => {
    const policy = resolveMcpPolicy({});
    expect(policy.isAliasAllowed('anything')).toBe(true);
    expect(policy.inlineSummary()).toBe('Allowed aliases: all stored aliases. Read-only: no.');
  });

  test('an explicitly empty allowlist denies everything instead of failing open', () => {
    const policy = createMcpPolicy({ aliases: ' , ' });

    expect(policy.hasAliasAllowlist).toBe(true);
    expect(policy.aliasPatterns).toEqual([]);
    expect(policy.isAliasAllowed('web')).toBe(false);
    expect(policy.allowedAliasesLabel()).toBe('none (empty allowlist)');
  });

  test('SSHYA_MCP_ALLOW with no usable patterns denies every alias', () => {
    process.env.SSHYA_MCP_ALLOW = ',';

    const policy = resolveMcpPolicy({});

    expect(policy.hasAliasAllowlist).toBe(true);
    expect(policy.isAliasAllowed('web')).toBe(false);
  });

  test('an empty SSHYA_MCP_ALLOW present in the environment denies every alias', () => {
    process.env.SSHYA_MCP_ALLOW = '  ';

    const policy = resolveMcpPolicy({});

    expect(policy.hasAliasAllowlist).toBe(true);
    expect(policy.aliasPatterns).toEqual([]);
    expect(policy.isAliasAllowed('web')).toBe(false);
    expect(policy.allowedAliasesLabel()).toBe('none (empty allowlist)');
  });

  test('lockStore comes from options or SSHYA_MCP_LOCK_STORE', () => {
    expect(createMcpPolicy({ lockStore: true }).lockStore).toBe(true);

    process.env.SSHYA_MCP_LOCK_STORE = '1';
    const policy = resolveMcpPolicy({});
    expect(policy.lockStore).toBe(true);
    expect(policy.inlineSummary()).toContain('Store mutations: locked.');
  });
});

describe('MCP alias allowlist', () => {
  test('filters list_connections and the connections resource', async () => {
    seed([{ alias: 'web' }, { alias: 'stg-db' }, { alias: 'db' }]);

    await withServer({ aliases: ['web', 'stg-*'] }, async (client) => {
      const list = await callJson<Array<{ alias: string }>>(client, 'list_connections');
      expect(list.isError).toBe(false);
      expect(list.data.map(connection => connection.alias)).toEqual(['web', 'stg-db']);

      const resource = JSON.parse(await readTextResource(client, 'sshya://connections')) as Array<{ alias: string }>;
      expect(resource.map(connection => connection.alias)).toEqual(['web', 'stg-db']);

      const allowed = await callJson(client, 'get_connection', { alias: 'stg-db' });
      expect(allowed.isError).toBe(false);

      const denied = await callJson<ToolError>(client, 'get_connection', { alias: 'db' });
      expect(denied.isError).toBe(true);
      expect(denied.data.ok).toBe(false);
      expect(denied.data.errorKind).toBe('alias_not_allowed');
    });
  });

  test('reads the allowlist from SSHYA_MCP_ALLOW when options are omitted', async () => {
    process.env.SSHYA_MCP_ALLOW = 'stg-*';
    seed([{ alias: 'web' }, { alias: 'stg-web' }]);

    await withServer({}, async (client) => {
      const list = await callJson<Array<{ alias: string }>>(client, 'list_connections');
      expect(list.data.map(connection => connection.alias)).toEqual(['stg-web']);

      const denied = await callJson<ToolError>(client, 'print_ssh_command', { alias: 'web' });
      expect(denied.isError).toBe(true);
      expect(denied.data.errorKind).toBe('alias_not_allowed');

      const guide = await readTextResource(client, 'sshya://guide');
      expect(guide).toContain('Allowed aliases: stg-*.');
      expect(client.getInstructions()).toContain('Allowed aliases: stg-*.');
    });
  });

  test('names only allowed aliases in the instructions', async () => {
    seed([{ alias: 'web' }, { alias: 'stg-web' }, { alias: 'stg-db' }]);
    await withServer({ aliases: 'stg-*' }, async (client) => {
      const instructions = client.getInstructions() ?? '';
      expect(instructions).toMatch(/Aliases when this session started: (stg-web, stg-db|stg-db, stg-web)\./);
      expect(instructions).not.toContain('Read the sshya://guide resource before');
    });
  });

  test('points to list_connections when there are no aliases, too many, or a broken store', async () => {
    const expectListing = () => withServer({}, async (client) => {
      expect(client.getInstructions()).toContain('Call list_connections for the aliases');
      expect(client.getInstructions()).not.toContain('Aliases when this session started');
    });
    seed([]);
    await expectListing();
    seed(Array.from({ length: 41 }, (_, i) => ({ alias: `host-${i}` })));
    await expectListing();
    fs.writeFileSync(process.env.SSHYA_DB!, '{broken');
    await expectListing();
  });

  test('refuses every alias-targeting tool before touching the host', async () => {
    seed([{ alias: 'web' }, { alias: 'db' }]);

    await withServer({ aliases: ['web'] }, async (client) => {
      const calls: Array<[string, Record<string, unknown>]> = [
        ['get_connection', { alias: 'db' }],
        ['test_connection', { alias: 'db' }],
        ['run_command', { alias: 'db', command: 'uptime' }],
        ['run_on_many', { aliases: ['web', 'db'], command: 'uptime' }],
        ['write_remote_file', { alias: 'db', path: '/tmp/file', content: 'x' }],
        ['copy_file', { alias: 'db', source: '/tmp/a', destination: '/tmp/b', direction: 'download' }],
        ['print_ssh_command', { alias: 'db' }],
        ['update_connection', { alias: 'db', host: 'changed.example.test' }],
        ['remove_connection', { alias: 'db' }],
        ['add_connection', { alias: 'prod', user: 'u', host: 'prod.example.test' }],
        ['import_connections', {
          connections: [{ alias: 'db', user: 'u', host: 'db.example.test' }],
        }],
      ];

      for (const [name, args] of calls) {
        const result = await callJson<ToolError>(client, name, args);
        expect({ name, isError: result.isError }).toEqual({ name, isError: true });
        expect({ name, errorKind: result.data.errorKind }).toEqual({ name, errorKind: 'alias_not_allowed' });
      }

      const unchanged = getConnectionByAlias('db');
      expect(unchanged?.host).toBe('db.example.test');
      expect(getConnectionByAlias('prod')).toBeUndefined();
    });
  });

  test('allows commands on permitted aliases using a fake ssh', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('ssh-ok.sh', "printf 'hello\\n'");
    seed([{ alias: 'web' }]);

    await withServer({ aliases: ['web'] }, async (client) => {
      const result = await callJson<{ ok: boolean; stdout: string }>(client, 'run_command', {
        alias: 'web',
        command: 'uptime',
        reuse: false,
      });

      expect(result.isError).toBe(false);
      expect(result.data.ok).toBe(true);
      expect(result.data.stdout).toBe('hello\n');
    });
  });

  test('add_connection and import_connections only create allowed aliases', async () => {
    await withServer({ aliases: ['web', 'stg-*'] }, async (client) => {
      const created = await callJson<{ ok: boolean; created: boolean; connection: { alias: string; readonly?: boolean } }>(
        client,
        'add_connection',
        { alias: 'stg-db', user: 'u', host: 'stg-db.example.test', readonly: true },
      );
      expect(created.isError).toBe(false);
      expect(created.data.created).toBe(true);
      expect(created.data.connection.alias).toBe('stg-db');
      expect(created.data.connection.readonly).toBe(true);

      const refusedAdd = await callJson<ToolError>(client, 'add_connection', {
        alias: 'prod',
        user: 'u',
        host: 'prod.example.test',
      });
      expect(refusedAdd.isError).toBe(true);
      expect(refusedAdd.data.errorKind).toBe('alias_not_allowed');

      const imported = await callJson<{
        ok: boolean;
        imported: string[];
        refused: Array<{ alias: string; errorKind: string }>;
        errorKind: string;
      }>(client, 'import_connections', {
        connections: [
          { alias: 'stg-two', user: 'u', host: 'stg-two.example.test' },
          { alias: 'prod', user: 'u', host: 'prod.example.test' },
        ],
      });
      expect(imported.isError).toBe(true);
      expect(imported.data.ok).toBe(false);
      expect(imported.data.imported).toEqual(['stg-two']);
      expect(imported.data.errorKind).toBe('alias_not_allowed');
      expect(imported.data.refused[0]?.alias).toBe('prod');
      expect(imported.data.refused[0]?.errorKind).toBe('alias_not_allowed');
      expect(getConnectionByAlias('prod')).toBeUndefined();
      expect(getConnections().map(connection => connection.alias).sort()).toEqual(['stg-db', 'stg-two']);
    });
  });

  test('an allowlist with no usable patterns exposes no aliases', async () => {
    seed([{ alias: 'web' }]);

    await withServer({ aliases: ',' }, async (client) => {
      const list = await callJson<Array<{ alias: string }>>(client, 'list_connections');
      expect(list.data).toEqual([]);

      const denied = await callJson<ToolError>(client, 'get_connection', { alias: 'web' });
      expect(denied.isError).toBe(true);
      expect(denied.data.errorKind).toBe('alias_not_allowed');
    });
  });

  test('an explicitly empty allowlist option denies every alias', async () => {
    seed([{ alias: 'web' }]);

    await withServer({ aliases: '' }, async (client) => {
      const tools = await toolNames(client);
      expect(tools).toContain('run_command');

      const list = await callJson<Array<{ alias: string }>>(client, 'list_connections');
      expect(list.data).toEqual([]);

      const denied = await callJson<ToolError>(client, 'run_command', { alias: 'web', command: 'uptime' });
      expect(denied.isError).toBe(true);
      expect(denied.data.errorKind).toBe('alias_not_allowed');
      expect(client.getInstructions()).toContain('none (empty allowlist)');
    });
  });
});

describe('MCP read-only mode', () => {
  test('registers only non-mutating tools and allows downloads', async () => {
    process.env.SSHYA_SCP_BIN = writeScript('scp-ok.sh', 'exit 0');
    seed([{ alias: 'web' }]);

    await withServer({ readOnly: true }, async (client) => {
      const tools = await toolNames(client);
      for (const hidden of ['add_connection', 'update_connection', 'remove_connection', 'import_connections', 'write_remote_file']) {
        expect(tools).not.toContain(hidden);
      }
      for (const present of ['list_connections', 'get_connection', 'test_connection', 'run_command', 'run_on_many', 'read_output', 'copy_file', 'print_ssh_command']) {
        expect(tools).toContain(present);
      }

      const upload = await callJson<ToolError>(client, 'copy_file', {
        alias: 'web',
        source: '/tmp/local',
        destination: '/tmp/remote',
        direction: 'upload',
      });
      expect(upload.isError).toBe(true);
      expect(upload.data.errorKind).toBe('read_only');

      const download = await callJson<{ ok: boolean }>(client, 'copy_file', {
        alias: 'web',
        source: '/tmp/remote',
        destination: '/tmp/local',
        direction: 'download',
      });
      expect(download.isError).toBe(false);
      expect(download.data.ok).toBe(true);

      const guide = await readTextResource(client, 'sshya://guide');
      expect(guide).toContain('Read-only: yes.');
      expect(guide).toContain('does not sandbox the remote host or the local filesystem');
      expect(client.getInstructions()).toContain('Read-only: yes.');
      expect(client.getInstructions()).toContain('run_command');
    });
  });

  test('run_command remains available in read-only mode', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('ssh-ok.sh', "printf 'still here\\n'");
    seed([{ alias: 'web' }]);

    await withServer({ readOnly: true }, async (client) => {
      const result = await callJson<{ ok: boolean; stdout: string }>(client, 'run_command', {
        alias: 'web',
        command: 'uptime',
        reuse: false,
      });
      expect(result.isError).toBe(false);
      expect(result.data.ok).toBe(true);
      expect(result.data.stdout).toBe('still here\n');
    });
  });

  test('reads read-only mode from SSHYA_MCP_READ_ONLY', async () => {
    process.env.SSHYA_MCP_READ_ONLY = '1';
    seed([{ alias: 'web' }]);

    await withServer({}, async (client) => {
      const tools = await toolNames(client);
      expect(tools).not.toContain('write_remote_file');
      expect(tools).toContain('run_command');
    });
  });

  test('refuses a download whose destination looks like a remote scp target', async () => {
    const marker = path.join(tempDir, `${storeCounter}-scp-ran`);
    process.env.SSHYA_SCP_BIN = writeScript('scp-marker.sh', `printf ran > '${marker}'`);
    seed([{ alias: 'web' }]);

    await withServer({ readOnly: true }, async (client) => {
      // A remote-looking destination makes scp open a second SSH connection,
      // which would turn this "download" into an upload to an arbitrary host.
      const result = await callJson<{ ok: boolean; errorKind?: string; stderr?: string }>(client, 'copy_file', {
        alias: 'web',
        source: '/tmp/secret',
        destination: 'attacker@evil.example.test:/tmp/loot',
        direction: 'download',
      });

      expect(result.isError).toBe(true);
      expect(result.data.ok).toBe(false);
      expect(result.data.errorKind).toBe('invalid-path');
      expect(result.data.stderr).toContain('remote scp target');
      expect(fs.existsSync(marker)).toBe(false);
    });
  });

  test('refuses an upload whose source looks like a remote scp target', async () => {
    const marker = path.join(tempDir, `${storeCounter}-scp-ran-upload`);
    process.env.SSHYA_SCP_BIN = writeScript('scp-marker-upload.sh', `printf ran > '${marker}'`);
    seed([{ alias: 'web' }]);

    await withServer({}, async (client) => {
      const result = await callJson<{ ok: boolean; errorKind?: string }>(client, 'copy_file', {
        alias: 'web',
        source: 'other.example.test:/tmp/secret',
        destination: '/tmp/local',
        direction: 'upload',
      });

      expect(result.isError).toBe(true);
      expect(result.data.errorKind).toBe('invalid-path');
      expect(fs.existsSync(marker)).toBe(false);
    });
  });
});

describe('MCP store lock', () => {
  test('removes only store mutations and keeps remote writes available', async () => {
    seed([{ alias: 'web' }]);

    await withServer({ lockStore: true }, async (client) => {
      const tools = await toolNames(client);
      for (const hidden of ['add_connection', 'update_connection', 'remove_connection', 'import_connections']) {
        expect(tools).not.toContain(hidden);
      }
      for (const present of ['run_command', 'run_on_many', 'read_output', 'write_remote_file', 'replace_in_remote_file', 'copy_file']) {
        expect(tools).toContain(present);
      }

      const guide = await readTextResource(client, 'sshya://guide');
      expect(guide).toContain('Store mutations: locked.');
      expect(guide).toContain('Store lock removes add/update/remove/import only');
      expect(client.getInstructions()).toContain('Store mutations: locked.');
    });
  });

  test('reads the store lock from SSHYA_MCP_LOCK_STORE', async () => {
    process.env.SSHYA_MCP_LOCK_STORE = '1';

    await withServer({}, async (client) => {
      const tools = await toolNames(client);
      expect(tools).not.toContain('add_connection');
      expect(tools).toContain('write_remote_file');
    });
  });
});

describe('MCP compact responses', () => {
  test('run_command omits echoed input, empty streams, zero counters, and false flags', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('ssh-compact.sh', "printf 'hello\\n'");
    seed([{ alias: 'web' }]);

    await withServer({}, async (client) => {
      const result = await client.callTool({
        name: 'run_command',
        arguments: { alias: 'web', command: 'uptime', reuse: false },
      });
      const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
      const text = content.find(entry => entry.type === 'text')?.text ?? '';
      const data = JSON.parse(text) as Record<string, unknown>;

      expect(text).not.toContain('\n  ');
      expect(data).toEqual({
        alias: 'web',
        ok: true,
        exitCode: 0,
        stdout: 'hello\n',
      });
      for (const omitted of [
        'command',
        'remoteCommand',
        'target',
        'cwd',
        'signal',
        'durationMs',
        'stdoutBytes',
        'stderrBytes',
        'stdoutLines',
        'stderrLines',
        'stdoutTruncated',
        'stderrTruncated',
        'timedOut',
        'reused',
      ]) {
        expect(data).not.toHaveProperty(omitted);
      }
    });
  });

  test('verbose restores the full run result while staying minified', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('ssh-verbose.sh', "printf 'hello\\n'");
    seed([{ alias: 'web' }]);

    await withServer({}, async (client) => {
      const result = await client.callTool({
        name: 'run_command',
        arguments: { alias: 'web', command: 'uptime', reuse: false, verbose: true },
      });
      const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
      const text = content.find(entry => entry.type === 'text')?.text ?? '';
      const data = JSON.parse(text) as Record<string, unknown>;

      expect(text).not.toContain('\n  ');
      expect(data.command).toBe('uptime');
      expect(data.remoteCommand).toBe('uptime');
      expect(data.target).toBe('tester@web.example.test:22');
      expect(data.stdout).toBe('hello\n');
      expect(data.stdoutBytes).toBe(6);
      expect(data.stdoutLines).toBe(1);
      expect(data.signal).toBeNull();
      expect(data.reused).toBe(false);
    });
  });

  test('byte and line counters appear only for truncated streams', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('ssh-truncate.sh', "printf '0123456789abcdef0123456789abcdef\\n'");
    seed([{ alias: 'web' }]);

    await withServer({}, async (client) => {
      const result = await callJson<Record<string, unknown>>(client, 'run_command', {
        alias: 'web',
        command: 'cat big',
        reuse: false,
        maxOutputBytes: 8,
      });

      expect(result.data.stdoutTruncated).toBe(true);
      expect(result.data.stdoutBytes).toBe(33);
      expect(result.data.stdoutLines).toBe(1);
      expect(result.data).not.toHaveProperty('stderrBytes');
      expect(result.data).not.toHaveProperty('stderrLines');
    });
  });

  test('write_remote_file success keeps only actionable fields', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('ssh-write-ok.sh', 'cat > /dev/null');
    seed([{ alias: 'web' }]);

    await withServer({}, async (client) => {
      const result = await callJson<Record<string, unknown>>(client, 'write_remote_file', {
        alias: 'web',
        path: '/srv/app/config.yml',
        content: 'port: 8080\n',
      });

      expect(result.data.ok).toBe(true);
      expect(result.data.alias).toBe('web');
      expect(result.data.path).toBe('/srv/app/config.yml');
      expect(result.data.bytesWritten).toBe(11);
      expect(result.data).not.toHaveProperty('encoding');
      expect(result.data).not.toHaveProperty('appended');
      expect(result.data).not.toHaveProperty('durationMs');
    });
  });
});

describe('MCP parallel tool calls', () => {
  test('16 concurrent run_command calls run together and all succeed', async () => {
    const counter = path.join(tempDir, `${storeCounter}-burst-barrier.log`);
    fs.writeFileSync(counter, '');
    process.env.SSHYA_TEST_COUNTER = counter;
    process.env.SSHYA_SSH_BIN = writeScript('ssh-burst.sh', [
      'printf \'x\\n\' >> "$SSHYA_TEST_COUNTER"',
      'while [ "$(wc -l < "$SSHYA_TEST_COUNTER")" -lt 16 ]; do sleep 0.05; done',
      'printf \'burst-ok\\n\'',
      '',
    ].join('\n'));
    seed([{ alias: 'web' }]);
    const dbPath = process.env.SSHYA_DB!;
    const originalRename = fs.renameSync;
    let usageWrites = 0;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === dbPath) {
        usageWrites += 1;
      }
      return originalRename(from, to);
    }) as typeof fs.renameSync;

    try {
      await withServer({}, async (client) => {
        // Each fake ssh blocks until all 16 calls have arrived. If tool handlers
        // serialized, the first calls would time out before the barrier fills.
        const results = await Promise.all(Array.from({ length: 16 }, () =>
          callJson<{ ok: boolean; stdout: string }>(client, 'run_command', {
            alias: 'web',
            command: 'burst',
            timeoutMs: 5000,
            reuse: false,
          }),
        ));

        for (const result of results) {
          expect(result.isError).toBe(false);
          expect(result.data.ok).toBe(true);
          expect(result.data.stdout).toBe('burst-ok\n');
        }
      });
      expect(getConnectionByAlias('web')?.lastUsed).toBeGreaterThan(0);
      // The 16 parallel calls collapse to one usage store write (60s MRU skip).
      expect(usageWrites).toBe(1);
    } finally {
      fs.renameSync = originalRename;
      delete process.env.SSHYA_TEST_COUNTER;
    }
  });
});

describe('MCP lean connection listings', () => {
  test('list_connections and the resource return alias, target, and non-empty fields, newest first', async () => {
    upsertConnection({ alias: 'old', user: 'tester', host: 'old.example.test', port: '22' });
    upsertConnection({
      alias: 'new',
      user: 'tester',
      host: 'new.example.test',
      port: '2222',
      key_path: '/home/tester/.ssh/id_ed25519',
      remote_path: '/srv/app',
      readonly: true,
    });

    // lastUsed is not exposed; inject distinct values behind the MCP boundary.
    const dbPath = process.env.SSHYA_DB!;
    const stored = JSON.parse(fs.readFileSync(dbPath, 'utf8')) as Array<Record<string, unknown>>;
    for (const connection of stored) {
      connection.lastUsed = connection.alias === 'new' ? 2000 : 1000;
    }
    fs.writeFileSync(dbPath, JSON.stringify(stored));

    await withServer({}, async (client) => {
      const list = await callJson<Array<Record<string, unknown>>>(client, 'list_connections');
      expect(list.data).toEqual([
        {
          alias: 'new',
          target: 'tester@new.example.test:2222',
          keyPath: '/home/tester/.ssh/id_ed25519',
          remotePath: '/srv/app',
          readonly: true,
        },
        {
          alias: 'old',
          target: 'tester@old.example.test:22',
        },
      ]);

      const resource = JSON.parse(await readTextResource(client, 'sshya://connections'));
      expect(resource).toEqual(list.data);

      const detail = await callJson<Record<string, unknown>>(client, 'get_connection', { alias: 'new' });
      expect(detail.data.sshCommand).toContain('ssh ');
      expect(detail.data.lastUsed).toBe(2000);
    });
  });
});

describe('MCP run_on_many filters', () => {
  const manyScript = (): string => writeScript('ssh-many.sh', [
    'target=""',
    'for a in "$@"; do case "$a" in *@*) target="$a" ;; esac; done',
    'host="${target#*@}"',
    'host="${host%%:*}"',
    'case "$host" in',
    "  ok1*) printf '0 ERROR 1\\n' ;;",
    "  ok2*) printf '0\\n' ;;",
    "  bad*) printf 'boom ERROR 7\\n'; exit 1 ;;",
    "  silent*) exit 1 ;;",
    "  long*) awk 'BEGIN { s=\"\"; for (i = 0; i < 1000; i++) s = s \"a\"; print s \"MATCH\" s }' ;;",
    "  *) printf 'unknown\\n'; exit 2 ;;",
    'esac',
    '',
  ].join('\n'));

  test('only=failures returns failed hosts but keeps the full summary', async () => {
    process.env.SSHYA_SSH_BIN = manyScript();
    seed([{ alias: 'ok1' }, { alias: 'ok2' }, { alias: 'bad' }]);

    await withServer({}, async (client) => {
      const result = await callJson<{
        ok: boolean;
        summary: { total: number; succeeded: number; failed: number };
        results: Array<{ alias: string; ok: boolean; stdout?: string }>;
      }>(client, 'run_on_many', {
        aliases: ['ok1', 'ok2', 'bad'],
        command: 'check',
        concurrency: 1,
        only: 'failures',
      });

      expect(result.isError).toBe(true);
      expect(result.data.summary).toEqual({ total: 3, succeeded: 2, failed: 1 });
      expect(result.data.results.map(row => row.alias)).toEqual(['bad']);
      expect(result.data.results[0]?.ok).toBe(false);
      expect(result.data.results[0]?.stdout).toBe('boom ERROR 7\n');
    });
  });

  test('match returns only hosts with matching stdout lines and only those lines', async () => {
    process.env.SSHYA_SSH_BIN = manyScript();
    seed([{ alias: 'ok1' }, { alias: 'ok2' }, { alias: 'bad' }]);

    await withServer({}, async (client) => {
      const result = await callJson<{
        summary: { total: number; succeeded: number; failed: number };
        results: Array<{ alias: string; stdout?: string; ok: boolean }>;
      }>(client, 'run_on_many', {
        aliases: ['ok1', 'ok2', 'bad'],
        command: 'check',
        concurrency: 1,
        match: 'ERROR',
      });

      expect(result.data.summary).toEqual({ total: 3, succeeded: 2, failed: 1 });
      expect(result.data.results.map(row => row.alias)).toEqual(['ok1', 'bad']);
      expect(result.data.results[0]?.stdout).toBe('0 ERROR 1');
      expect(result.data.results[1]?.stdout).toBe('boom ERROR 7');
    });
  });

  test('match and only=failures compose; invalid regex is an actionable error', async () => {
    process.env.SSHYA_SSH_BIN = manyScript();
    seed([{ alias: 'ok1' }, { alias: 'bad' }]);

    await withServer({}, async (client) => {
      const failures = await callJson<{ results: Array<{ alias: string }> }>(client, 'run_on_many', {
        aliases: ['ok1', 'bad'],
        command: 'check',
        concurrency: 1,
        only: 'failures',
        match: 'ERROR',
      });
      expect(failures.data.results.map(row => row.alias)).toEqual(['bad']);

      const invalid = await callJson<ToolError>(client, 'run_on_many', {
        aliases: ['ok1'],
        command: 'check',
        match: '(',
      });
      expect(invalid.isError).toBe(true);
      expect(invalid.data.errorKind).toBe('invalid_arguments');
    });
  });

  test('stdin, tty, and reuse reach every host', async () => {
    const argvLog = path.join(tempDir, `${storeCounter}-many-argv.log`);
    process.env.SSHYA_TEST_ARGV_LOG = argvLog;
    process.env.SSHYA_SSH_BIN = writeScript('ssh-echo-stdin.sh', [
      'printf \'%s\\n\' "$*" >> "$SSHYA_TEST_ARGV_LOG"',
      'data=$(cat)',
      'printf \'%s\' "$data"',
      '',
    ].join('\n'));
    seed([{ alias: 'one' }, { alias: 'two' }]);

    try {
      await withServer({}, async (client) => {
        const result = await callJson<{ results: Array<{ stdout?: string }> }>(client, 'run_on_many', {
          aliases: ['one', 'two'],
          command: 'cat',
          concurrency: 2,
          stdin: 'payload-from-test',
          tty: true,
          reuse: false,
        });

        expect(result.data.results.map(row => row.stdout)).toEqual(['payload-from-test', 'payload-from-test']);
      });

      const invocations = fs.readFileSync(argvLog, 'utf8').trim().split('\n');
      expect(invocations).toHaveLength(2);
      for (const line of invocations) {
        // Forced TTY: plain -t is refused when stdin is not a terminal.
        expect(line).toContain('-tt');
        expect(line).not.toContain('ControlMaster=auto');
      }
    } finally {
      delete process.env.SSHYA_TEST_ARGV_LOG;
    }
  });

  test('deduplicates aliases and reports the requested count', async () => {
    process.env.SSHYA_SSH_BIN = manyScript();
    seed([{ alias: 'ok1' }, { alias: 'ok2' }]);

    await withServer({}, async (client) => {
      const result = await callJson<{
        summary: { total: number; succeeded: number; failed: number; requested?: number; duplicates?: number };
        results: Array<{ alias: string }>;
      }>(client, 'run_on_many', {
        aliases: ['ok1', 'ok1', 'ok2', 'ok1'],
        command: 'check',
        concurrency: 1,
      });

      expect(result.data.summary).toEqual({ total: 2, succeeded: 2, failed: 0, requested: 4, duplicates: 2 });
      expect(result.data.results.map(row => row.alias)).toEqual(['ok1', 'ok2']);
    });
  });

  test('a truncated stdout flags matchMayHaveMissed instead of returning nothing', async () => {
    process.env.SSHYA_SSH_BIN = manyScript();
    seed([{ alias: 'long1' }]);

    await withServer({}, async (client) => {
      const result = await callJson<{
        results: Array<{ alias: string; matchMayHaveMissed?: boolean; stdoutTruncated?: boolean }>;
      }>(client, 'run_on_many', {
        aliases: ['long1'],
        command: 'check',
        concurrency: 1,
        maxOutputBytes: 100,
        match: 'MATCH',
      });

      expect(result.data.results).toHaveLength(1);
      expect(result.data.results[0]?.alias).toBe('long1');
      expect(result.data.results[0]?.matchMayHaveMissed).toBe(true);
      expect(result.data.results[0]?.stdoutTruncated).toBe(true);
    });
  });

  test('a truncated host carries its own outputId and read_output finds the middle', async () => {
    process.env.SSHYA_SSH_BIN = manyScript();
    seed([{ alias: 'long1' }]);

    await withServer({}, async (client) => {
      const result = await callJson<{
        results: Array<{ alias: string; outputId?: string; matchMayHaveMissed?: boolean }>;
      }>(client, 'run_on_many', {
        aliases: ['long1'],
        command: 'check',
        concurrency: 1,
        maxOutputBytes: 100,
        match: 'MATCH',
      });

      const row = result.data.results[0]!;
      expect(row.alias).toBe('long1');
      expect(row.matchMayHaveMissed).toBe(true);
      expect(row.outputId).toMatch(/^o[a-z0-9]{6,32}$/);

      const found = await callJson<{ matches: number; content: string }>(client, 'read_output', {
        id: row.outputId!,
        grep: 'MATCH',
      });
      expect(found.isError).toBe(false);
      expect(found.data.matches).toBe(1);
      expect(found.data.content).toContain('MATCH');
    });
  });

  test('only=failures keeps failures without stdout when match is set', async () => {
    process.env.SSHYA_SSH_BIN = manyScript();
    seed([{ alias: 'silent1' }, { alias: 'ok2' }]);

    await withServer({}, async (client) => {
      const result = await callJson<{ results: Array<{ alias: string; ok: boolean; stdout?: string }> }>(client, 'run_on_many', {
        aliases: ['silent1', 'ok2'],
        command: 'check',
        concurrency: 1,
        only: 'failures',
        match: 'ERROR',
      });

      expect(result.data.results.map(row => row.alias)).toEqual(['silent1']);
      expect(result.data.results[0]?.ok).toBe(false);
      expect(result.data.results[0]?.stdout).toBeUndefined();
    });
  });

  test('derives ConnectTimeout from timeoutMs per host', async () => {
    const argvLog = path.join(tempDir, `${storeCounter}-many-timeout.log`);
    process.env.SSHYA_TEST_ARGV_LOG = argvLog;
    process.env.SSHYA_SSH_BIN = writeScript('ssh-timeout-argv.sh', 'printf \'%s\\n\' "$*" >> "$SSHYA_TEST_ARGV_LOG"; printf \'ok\\n\'');
    seed([{ alias: 'fast' }]);

    try {
      await withServer({}, async (client) => {
        await callJson(client, 'run_on_many', {
          aliases: ['fast'],
          command: 'check',
          concurrency: 1,
          timeoutMs: 500,
          reuse: false,
        });
      });

      expect(fs.readFileSync(argvLog, 'utf8')).toContain('ConnectTimeout=1');
    } finally {
      delete process.env.SSHYA_TEST_ARGV_LOG;
    }
  });

  test('defaults to eight parallel hosts instead of four', async () => {
    const counter = path.join(tempDir, `${storeCounter}-many-barrier.log`);
    fs.writeFileSync(counter, '');
    process.env.SSHYA_TEST_COUNTER = counter;
    process.env.SSHYA_SSH_BIN = writeScript('ssh-barrier.sh', [
      'printf \'x\\n\' >> "$SSHYA_TEST_COUNTER"',
      'while [ "$(wc -l < "$SSHYA_TEST_COUNTER")" -lt 8 ]; do sleep 0.05; done',
      'printf \'ready\\n\'',
      '',
    ].join('\n'));
    const aliases = Array.from({ length: 8 }, (_, index) => `h${index}`);
    seed(aliases.map(alias => ({ alias })));

    try {
      await withServer({}, async (client) => {
        const result = await callJson<{ summary: { total: number; succeeded: number; failed: number } }>(client, 'run_on_many', {
          aliases,
          command: 'check',
          timeoutMs: 5000,
          reuse: false,
        });

        // A concurrency of 4 would time the first four out before the barrier
        // can ever reach eight arrivals.
        expect(result.data.summary).toEqual({ total: 8, succeeded: 8, failed: 0 });
      });
    } finally {
      delete process.env.SSHYA_TEST_COUNTER;
    }
  });
});

describe('MCP actionable errors', () => {
  test('an unknown alias returns alias_not_found with fuzzy suggestions and no SSH spawn', async () => {
    const marker = path.join(tempDir, `${storeCounter}-alias-marker`);
    process.env.SSHYA_SSH_BIN = writeScript('ssh-alias-marker.sh', `printf ran > '${marker}'`);
    seed([{ alias: 'web01' }, { alias: 'web02' }, { alias: 'db' }]);

    await withServer({}, async (client) => {
      const missing = await callJson<ToolError & { suggestions?: string[] }>(client, 'run_command', {
        alias: 'webb01',
        command: 'uptime',
      });

      expect(missing.isError).toBe(true);
      expect(missing.data.errorKind).toBe('alias_not_found');
      expect(missing.data.error).toBe('Alias not found: webb01');
      expect(missing.data.suggestions?.length).toBeGreaterThan(0);
      expect(missing.data.suggestions?.length).toBeLessThanOrEqual(3);
      expect(missing.data.suggestions).toContain('web01');
      expect(missing.data.suggestions).not.toContain('db');
      expect(fs.existsSync(marker)).toBe(false);

      const lookup = await callJson<ToolError & { suggestions?: string[] }>(client, 'get_connection', {
        alias: 'webb01',
      });
      expect(lookup.data.errorKind).toBe('alias_not_found');
      expect(lookup.data.suggestions).toContain('web02');

      const many = await callJson<{
        results: Array<{ alias: string; errorKind?: string; suggestions?: string[] }>;
      }>(client, 'run_on_many', {
        aliases: ['web01', 'webb01'],
        command: 'uptime',
        concurrency: 1,
      });
      const missingRow = many.data.results.find(row => row.alias === 'webb01');
      expect(missingRow?.errorKind).toBe('alias_not_found');
      expect(missingRow?.suggestions).toContain('web01');
    });
  });

  test('sudo tty and password failures get stable kinds and MCP-friendly hints', async () => {
    seed([{ alias: 'web' }]);

    process.env.SSHYA_SSH_BIN = writeScript(
      'ssh-sudo-tty.sh',
      "printf 'sudo: a terminal is required to read the password; either use the -S option to read from standard input or configure an askpass helper\\n' >&2; exit 1",
    );

    await withServer({}, async (client) => {
      const tty = await callJson<{ errorKind?: string; hint?: string }>(client, 'run_command', {
        alias: 'web',
        command: 'sudo systemctl restart nginx',
        reuse: false,
      });
      expect(tty.isError).toBe(true);
      expect(tty.data.errorKind).toBe('tty');
      expect(tty.data.hint).toContain('tty: true');
      expect(tty.data.hint).toContain('sudo -n');
    });

    process.env.SSHYA_SSH_BIN = writeScript(
      'ssh-sudo-password.sh',
      "printf 'sudo: a password is required\\n' >&2; exit 1",
    );

    await withServer({}, async (client) => {
      const password = await callJson<{ errorKind?: string; hint?: string }>(client, 'run_command', {
        alias: 'web',
        command: 'sudo systemctl restart nginx',
        reuse: false,
      });
      expect(password.data.errorKind).toBe('sudo_password');
      expect(password.data.hint).toContain('sudo -n');
    });
  });

  test('every failResult carries an errorKind', async () => {
    seed([{ alias: 'web' }, { alias: 'locked', readonly: true }]);

    await withServer({}, async (client) => {
      const cases: Array<[string, Record<string, unknown>]> = [
        ['get_connection', { alias: 'missing' }],
        ['remove_connection', { alias: 'missing' }],
        ['update_connection', { alias: 'missing', host: 'x.example.test' }],
        ['update_connection', { alias: 'web', newAlias: '' }],
        ['write_remote_file', { alias: 'locked', path: '/tmp/x', content: 'x' }],
      ];

      for (const [name, args] of cases) {
        const result = await callJson<ToolError>(client, name, args);
        expect({ name, isError: result.isError }).toEqual({ name, isError: true });
        expect({ name, errorKind: typeof result.data.errorKind }).toEqual({ name, errorKind: 'string' });
      }
    });
  });

  test('tool descriptions and parameter descriptions stay short', async () => {
    await withServer({}, async (client) => {
      const tools = (await client.listTools()).tools;

      for (const tool of tools) {
        expect(tool.description?.length ?? 0).toBeLessThanOrEqual(180);
        const walk = (schema: unknown): void => {
          if (!schema || typeof schema !== 'object') return;
          const node = schema as Record<string, unknown>;
          if (typeof node.description === 'string') {
            expect(node.description.length).toBeLessThanOrEqual(60);
          }
          for (const key of ['properties', 'items', '$defs', 'definitions']) {
            const children = node[key];
            if (children && typeof children === 'object') {
              for (const child of Object.values(children)) walk(child);
            }
          }
          for (const key of ['anyOf', 'oneOf', 'allOf']) {
            const children = node[key];
            if (Array.isArray(children)) children.forEach(walk);
          }
        };
        walk(tool.inputSchema);
      }
    });
  });
});

describe('MCP strict arguments', () => {
  test('unknown tool arguments are rejected instead of silently using defaults', async () => {
    seed([{ alias: 'web' }]);

    await withServer({}, async (client) => {
      const cases: Array<[string, Record<string, unknown>]> = [
        ['run_command', { alias: 'web', command: 'uptime', timeout: 999 }],
        ['run_command', { alias: 'web', command: 'uptime', maxOutputByte: 1 }],
        ['list_connections', { bogus: true }],
      ];

      for (const [name, args] of cases) {
        const result = await client.callTool({ name, arguments: args });
        expect({ name, isError: result.isError }).toEqual({ name, isError: true });
        const text = ((result.content ?? []) as Array<{ text?: string }>)[0]?.text ?? '';
        expect(text).toContain('Unrecognized key');
      }
    });
  });

  test('nested import objects stay permissive for exported ids and lastUsed', async () => {
    await withServer({}, async (client) => {
      const imported = await callJson<{ ok: boolean; imported: string[] }>(client, 'import_connections', {
        connections: [{
          id: 7,
          alias: 'stg',
          user: 'u',
          host: 'stg.example.test',
          lastUsed: 123,
          link: { source: 'lazybackup', id: 'x' },
        }],
      });

      expect(imported.isError).toBe(false);
      expect(imported.data.imported).toEqual(['stg']);
      expect(getConnectionByAlias('stg')?.host).toBe('stg.example.test');
    });
  });

  test('add_connection on an existing alias returns already_exists', async () => {
    seed([{ alias: 'web' }]);

    await withServer({}, async (client) => {
      const duplicate = await callJson<ToolError & { hint?: string }>(client, 'add_connection', {
        alias: 'web',
        user: 'other',
        host: 'other.example.test',
      });
      expect(duplicate.isError).toBe(true);
      expect(duplicate.data.errorKind).toBe('already_exists');
      expect(duplicate.data.hint).toContain('overwrite');
      expect(getConnectionByAlias('web')?.host).toBe('web.example.test');

      const replaced = await callJson<{ ok: boolean; created: boolean }>(client, 'add_connection', {
        alias: 'web',
        user: 'other',
        host: 'other.example.test',
        overwrite: true,
      });
      expect(replaced.isError).toBe(false);
      expect(replaced.data.created).toBe(false);
      expect(getConnectionByAlias('web')?.host).toBe('other.example.test');
    });
  });
});

describe('MCP SSH policy flags', () => {
  test('host key tri-state honors strict env, explicit false, and explicit true', async () => {
    const argvLog = path.join(tempDir, `${storeCounter}-hostkey-argv.log`);
    process.env.SSHYA_TEST_ARGV_LOG = argvLog;
    process.env.SSHYA_SSH_BIN = writeScript('ssh-hostkey-argv.sh', 'printf \'%s\\n\' "$*" >> "$SSHYA_TEST_ARGV_LOG"; printf \'ok\\n\'');
    seed([{ alias: 'web' }]);

    try {
      delete process.env.SSHYA_HOST_KEY_CHECKING;
      await withServer({}, async (client) => {
        // No policy anywhere: OpenSSH decides, first-contact trust is never implied.
        await callJson(client, 'run_command', { alias: 'web', command: 'true', reuse: false });
        await callJson(client, 'read_remote_file', { alias: 'web', path: 'app.conf' });
      });
      const defaults = fs.readFileSync(argvLog, 'utf8');
      expect(defaults).toContain('BatchMode=yes');
      expect(defaults).not.toContain('StrictHostKeyChecking');

      process.env.SSHYA_HOST_KEY_CHECKING = 'strict';
      await withServer({}, async (client) => {
        // Omitted flag must not override the operator's strict policy.
        await callJson(client, 'run_command', { alias: 'web', command: 'true', reuse: false });
        // File tools must follow the same env policy without a new parameter.
        await callJson(client, 'read_remote_file', { alias: 'web', path: 'app.conf' });
      });

      process.env.SSHYA_HOST_KEY_CHECKING = 'accept-new';
      await withServer({}, async (client) => {
        // false forces strict even when the environment asks for TOFU.
        await callJson(client, 'run_command', {
          alias: 'web', command: 'true', reuse: false, acceptNewHostKey: false,
        });
        await callJson(client, 'run_command', {
          alias: 'web', command: 'true', reuse: false, acceptNewHostKey: true,
        });
      });

      // Remote commands may contain newlines, so select the argv lines that
      // carry the policy flag instead of splitting the whole log.
      const invocations = fs.readFileSync(argvLog, 'utf8')
        .split('\n')
        .filter(line => line.includes('StrictHostKeyChecking='));
      expect(invocations).toHaveLength(4);
      expect(invocations[0]).toContain('StrictHostKeyChecking=yes');
      expect(invocations[1]).toContain('StrictHostKeyChecking=yes');
      expect(invocations[2]).toContain('StrictHostKeyChecking=yes');
      expect(invocations[3]).toContain('StrictHostKeyChecking=accept-new');
    } finally {
      delete process.env.SSHYA_TEST_ARGV_LOG;
    }
  });

  test('tty:true forces -tt in the non-interactive path', async () => {
    const argvLog = path.join(tempDir, `${storeCounter}-tty-argv.log`);
    process.env.SSHYA_TEST_ARGV_LOG = argvLog;
    process.env.SSHYA_SSH_BIN = writeScript('ssh-tty-argv.sh', 'printf \'%s\\n\' "$*" >> "$SSHYA_TEST_ARGV_LOG"; printf \'ok\\n\'');
    seed([{ alias: 'web' }]);

    try {
      await withServer({}, async (client) => {
        await callJson(client, 'run_command', { alias: 'web', command: 'tty', tty: true, reuse: false });
      });

      const invocation = fs.readFileSync(argvLog, 'utf8');
      expect(invocation).toContain('-tt');
      expect(invocation).not.toMatch(/(^|\s)-t(\s|$)/);
    } finally {
      delete process.env.SSHYA_TEST_ARGV_LOG;
    }
  });

  test('a timeout advertises that the remote command may still run', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('ssh-sleep.sh', 'sleep 5');
    seed([{ alias: 'web' }]);

    await withServer({}, async (client) => {
      const result = await callJson<{
        timedOut?: boolean;
        remoteMayStillRun?: boolean;
        hint?: string;
      }>(client, 'run_command', {
        alias: 'web',
        command: 'sleep 5',
        timeoutMs: 150,
        reuse: false,
      });

      expect(result.isError).toBe(true);
      expect(result.data.timedOut).toBe(true);
      expect(result.data.remoteMayStillRun).toBe(true);
      expect(result.data.hint).toContain('may still be running');
    });
  });

  test('a timeout waiting at the warm gate reports the command was not started', async () => {
    const controlDir = path.join(tempDir, `${storeCounter}-gate-timeout-${Date.now()}`);
    const previousControl = process.env.SSHYA_CONTROL_DIR;
    const previousReuse = process.env.SSHYA_REUSE;
    const spawnMarker = path.join(tempDir, `${storeCounter}-gate-timeout-spawned`);
    try {
      process.env.SSHYA_CONTROL_DIR = controlDir;
      delete process.env.SSHYA_REUSE;
      fs.mkdirSync(controlDir, { recursive: true, mode: 0o700 });
      const connection = { id: 0, alias: 'web', user: 'tester', host: 'web.example.test', port: '22' };
      fs.writeFileSync(
        warmMarkerPath(controlSocketPath(connection)),
        JSON.stringify({ pid: process.pid, at: Date.now(), nonce: 'other' }),
      );
      process.env.SSHYA_SSH_BIN = writeScript('ssh-gate-timeout.sh', `printf ran > '${spawnMarker}'`);
      seed([{ alias: 'web' }]);

      await withServer({}, async (client) => {
        const result = await callJson<{
          ok: boolean;
          timedOut?: boolean;
          remoteMayStillRun?: boolean;
          errorKind?: string;
          hint?: string;
        }>(client, 'run_command', {
          alias: 'web',
          command: 'true',
          timeoutMs: 120,
        });
        expect(result.isError).toBe(true);
        expect(result.data.ok).toBe(false);
        expect(result.data.timedOut).toBe(true);
        expect(result.data.errorKind).toBe('timeout');
        expect(result.data.remoteMayStillRun).not.toBe(true);
        expect(result.data.hint).toContain('waiting for the pooled SSH connection');
        expect(result.data.hint).toContain('was not started');
        expect(result.data.hint).not.toContain('may still be running');

        const verbose = await callJson<{
          timedOut?: boolean;
          remoteMayStillRun?: boolean;
          hint?: string;
        }>(client, 'run_command', {
          alias: 'web',
          command: 'true',
          timeoutMs: 120,
          verbose: true,
        });
        expect(verbose.data.timedOut).toBe(true);
        expect(verbose.data.remoteMayStillRun).toBe(false);
        expect(verbose.data.hint).not.toContain('may still be running');
        expect(fs.existsSync(spawnMarker)).toBe(false);
      });
    } finally {
      if (previousControl === undefined) {
        delete process.env.SSHYA_CONTROL_DIR;
      } else {
        process.env.SSHYA_CONTROL_DIR = previousControl;
      }
      if (previousReuse === undefined) {
        delete process.env.SSHYA_REUSE;
      } else {
        process.env.SSHYA_REUSE = previousReuse;
      }
      fs.rmSync(controlDir, { recursive: true, force: true });
    }
  });

  test('copy_file respects a pre-spawn timeout without remoteMayStillRun', async () => {
    const controlDir = path.join(tempDir, `${storeCounter}-copy-gate-timeout-${Date.now()}`);
    const previousControl = process.env.SSHYA_CONTROL_DIR;
    const previousReuse = process.env.SSHYA_REUSE;
    const spawnMarker = path.join(tempDir, `${storeCounter}-copy-gate-spawned`);
    try {
      process.env.SSHYA_CONTROL_DIR = controlDir;
      delete process.env.SSHYA_REUSE;
      fs.mkdirSync(controlDir, { recursive: true, mode: 0o700 });
      const connection = { id: 0, alias: 'web', user: 'tester', host: 'web.example.test', port: '22' };
      fs.writeFileSync(
        warmMarkerPath(controlSocketPath(connection)),
        JSON.stringify({ pid: process.pid, at: Date.now(), nonce: 'other' }),
      );
      process.env.SSHYA_SCP_BIN = writeScript(
        'scp-gate-timeout.sh',
        [
          'if [ "$#" -eq 1 ] && [ "$1" = "-s" ]; then',
          "  printf 'scp: unknown option -- s\\nusage: scp [-346ABCOpqRrTv] [-c cipher] source ... target\\n' >&2",
          '  exit 1',
          'fi',
          `printf ran > '${spawnMarker}'`,
        ].join('\n'),
      );
      seed([{ alias: 'web' }]);

      await withServer({}, async (client) => {
        const result = await callJson<{
          ok?: boolean;
          timedOut?: boolean;
          remoteMayStillRun?: boolean;
          hint?: string;
        }>(client, 'copy_file', {
          alias: 'web',
          source: '/tmp/local',
          destination: '/tmp/remote',
          direction: 'upload',
          timeoutMs: 120,
        });
        expect(result.isError).toBe(true);
        expect(result.data.timedOut).toBe(true);
        expect(result.data.remoteMayStillRun).not.toBe(true);
        expect(result.data.hint).toContain('waiting for the pooled SSH connection');
        expect(result.data.hint).toContain('was not started');
        expect(result.data.hint).not.toContain('may still be running');
        expect(fs.existsSync(spawnMarker)).toBe(false);
      });
    } finally {
      if (previousControl === undefined) {
        delete process.env.SSHYA_CONTROL_DIR;
      } else {
        process.env.SSHYA_CONTROL_DIR = previousControl;
      }
      if (previousReuse === undefined) {
        delete process.env.SSHYA_REUSE;
      } else {
        process.env.SSHYA_REUSE = previousReuse;
      }
      fs.rmSync(controlDir, { recursive: true, force: true });
    }
  });

  test('compactRunResult keeps the pre-spawn timeout hint and omits remoteMayStillRun', () => {
    const preSpawn = compactRunResult({
      ok: false,
      timedOut: true,
      remoteMayStillRun: false,
      hint: 'Timed out after 50 ms waiting for the pooled SSH connection to another call\'s login; the command was not started.',
    });
    expect(preSpawn).toEqual({
      ok: false,
      timedOut: true,
      hint: 'Timed out after 50 ms waiting for the pooled SSH connection to another call\'s login; the command was not started.',
    });
    expect(preSpawn.remoteMayStillRun).toBeUndefined();

    const normal = compactRunResult({
      ok: false,
      timedOut: true,
      hint: 'timed out',
    });
    expect(normal.remoteMayStillRun).toBe(true);
    expect(String(normal.hint)).toContain('may still be running');
  });
});

describe('MCP secrets', () => {
  const execSsh = () => writeScript('ssh-secrets-exec.sh', 'for last; do :; done\nexec sh -c "$last"');

  test('run_command exposes secretFiles, strips one newline, and redacts output', async () => {
    process.env.SSHYA_SSH_BIN = execSsh();
    seed([{ alias: 'web' }]);
    const secretFile = path.join(tempDir, `${storeCounter}-mcp-secret.txt`);
    fs.writeFileSync(secretFile, 'topsecret123\n');

    await withServer({}, async (client) => {
      const result = await callJson<{ ok: boolean; stdout: string; secretsRedacted?: boolean }>(
        client,
        'run_command',
        {
          alias: 'web',
          command: 'test "$TOKEN" = topsecret123 && printf "%s" "$TOKEN"',
          secretFiles: { TOKEN: secretFile },
          reuse: false,
        },
      );

      expect(result.isError).toBe(false);
      expect(result.data.ok).toBe(true);
      expect(result.data.stdout).toBe('[REDACTED:TOKEN]');
      expect(result.data.secretsRedacted).toBe(true);
      expect(JSON.stringify(result.data)).not.toContain('topsecret123');
    });
  });

  test('run_command forwards inline stdin after the secret header', async () => {
    process.env.SSHYA_SSH_BIN = execSsh();
    seed([{ alias: 'web' }]);
    const secretFile = path.join(tempDir, `${storeCounter}-stdin-secret.txt`);
    fs.writeFileSync(secretFile, 'tok\n');

    await withServer({}, async (client) => {
      const result = await callJson<{ ok: boolean; stdout: string; secretsRedacted?: boolean }>(
        client,
        'run_command',
        {
          alias: 'web',
          command: 'test "$TOKEN" = tok && cat',
          secretFiles: { TOKEN: secretFile },
          stdin: 'payload-from-mcp',
          reuse: false,
        },
      );

      expect(result.isError).toBe(false);
      expect(result.data.ok).toBe(true);
      expect(result.data.stdout).toBe('payload-from-mcp');
      expect(result.data.secretsRedacted).toBeUndefined();
    });
  });

  test('run_on_many reads secretFiles once and redacts every host', async () => {
    seed([{ alias: 'one' }, { alias: 'two' }]);
    const secretFile = path.join(tempDir, `${storeCounter}-fleet-secret.txt`);
    fs.writeFileSync(secretFile, 'fleet-secret\n');
    process.env.SSHYA_TEST_SECRET_FILE = secretFile;
    process.env.SSHYA_SSH_BIN = writeScript('ssh-secrets-fleet.sh', [
      'rm -f "$SSHYA_TEST_SECRET_FILE"',
      'for last; do :; done',
      'exec sh -c "$last"',
    ].join('\n'));

    try {
      await withServer({}, async (client) => {
        const result = await callJson<{
          results: Array<{ ok: boolean; stdout?: string; secretsRedacted?: boolean }>;
        }>(client, 'run_on_many', {
          aliases: ['one', 'two'],
          command: 'test "$TOKEN" = fleet-secret && printf "%s" "$TOKEN"',
          secretFiles: { TOKEN: secretFile },
          concurrency: 1,
          reuse: false,
        });

        expect(result.isError).toBe(false);
        expect(result.data.results).toHaveLength(2);
        for (const row of result.data.results) {
          expect(row.ok).toBe(true);
          expect(row.stdout).toBe('[REDACTED:TOKEN]');
          expect(row.secretsRedacted).toBe(true);
        }
      });
    } finally {
      delete process.env.SSHYA_TEST_SECRET_FILE;
    }
  });

  test('secretFiles rejects invalid names, missing files, and tty without spawning', async () => {
    const marker = path.join(tempDir, `${storeCounter}-secret-spawned`);
    process.env.SSHYA_SSH_BIN = writeScript('ssh-secrets-denied.sh', `printf ran > '${marker}'`);
    seed([{ alias: 'web' }]);
    const secretFile = path.join(tempDir, `${storeCounter}-valid-secret.txt`);
    fs.writeFileSync(secretFile, 'tok\n');

    await withServer({}, async (client) => {
      const badName = await callJson<ToolError>(client, 'run_command', {
        alias: 'web',
        command: 'true',
        secretFiles: { '1BAD': secretFile },
        reuse: false,
      });
      expect(badName.isError).toBe(true);
      expect(badName.data.errorKind).toBe('invalid_input');

      const missingFile = path.join(tempDir, 'missing-mcp-secret.txt');
      const missing = await callJson<ToolError>(client, 'run_on_many', {
        aliases: ['web'],
        command: 'true',
        secretFiles: { TOKEN: missingFile },
        reuse: false,
      });
      expect(missing.isError).toBe(true);
      expect(missing.data.errorKind).toBe('invalid_input');
      expect(missing.data.error).toContain(missingFile);

      const ttyResult = await callJson<ToolError & { hint?: string }>(client, 'run_command', {
        alias: 'web',
        command: 'true',
        tty: true,
        secretFiles: { TOKEN: secretFile },
        reuse: false,
      });
      expect(ttyResult.isError).toBe(true);
      expect(ttyResult.data.errorKind).toBe('invalid_input');
      expect(ttyResult.data.hint).toContain('tty');

      const ttyMany = await callJson<ToolError>(client, 'run_on_many', {
        aliases: ['web'],
        command: 'true',
        tty: true,
        secretFiles: { TOKEN: secretFile },
        reuse: false,
      });
      expect(ttyMany.isError).toBe(true);
      expect(ttyMany.data.errorKind).toBe('invalid_input');
    });

    expect(fs.existsSync(marker)).toBe(false);
  });

  test('read-only mode refuses secretFiles on run_command and run_on_many', async () => {
    seed([{ alias: 'web' }]);
    const secretFile = path.join(tempDir, `${storeCounter}-readonly-secret.txt`);
    fs.writeFileSync(secretFile, 'ro-secret\n');

    await withServer({ readOnly: true }, async (client) => {
      const single = await callJson<ToolError>(client, 'run_command', {
        alias: 'web',
        command: 'true',
        secretFiles: { TOKEN: secretFile },
        reuse: false,
      });
      expect(single.isError).toBe(true);
      expect(single.data.errorKind).toBe('read_only');

      const many = await callJson<ToolError>(client, 'run_on_many', {
        aliases: ['web'],
        command: 'true',
        secretFiles: { TOKEN: secretFile },
        reuse: false,
      });
      expect(many.isError).toBe(true);
      expect(many.data.errorKind).toBe('read_only');

      const guide = await readTextResource(client, 'sshya://guide');
      expect(guide).toContain('secretFiles');
    });
  });

  test('guide documents the Secrets section', async () => {
    await withServer({}, async (client) => {
      const guide = await readTextResource(client, 'sshya://guide');
      expect(guide).toContain('## Secrets');
      expect(guide).toContain('transcript');
      expect(guide).toContain('secretFiles');
      expect(guide).toContain('$NAME');
      expect(guide).toContain('[REDACTED:NAME]');
      expect(guide).toContain('tty: true');
    });
  });

  test('guide documents parallel tool calls and batching', async () => {
    await withServer({}, async (client) => {
      const guide = await readTextResource(client, 'sshya://guide');
      expect(guide).toContain('Independent tool calls run concurrently');
      expect(guide).toContain('share one pooled SSH master per host');
      expect(guide).toContain('run_on_many when the same command runs on many hosts');
      expect(guide).toContain('batch them into one run_command');
    });
  });
});

describe('MCP resource notifications', () => {
  test('add_connection emits a resource update notification', async () => {
    await withServer({}, async (client) => {
      const events: string[] = [];
      client.fallbackNotificationHandler = async (notification) => {
        events.push(notification.method);
      };

      const created = await callJson<{ ok: boolean }>(client, 'add_connection', {
        alias: 'notify',
        user: 'u',
        host: 'notify.example.test',
      });
      expect(created.isError).toBe(false);

      await new Promise(resolve => setTimeout(resolve, 20));
      expect(events).toContain('notifications/resources/updated');
      expect(events).toContain('notifications/resources/list_changed');
    });
  });
});

describe('MCP tool budget', () => {
  test('tools/list stays inside the token budget', async () => {
    await withServer({}, async (client) => {
      const list = await client.listTools();
      const raw = JSON.stringify(list);
      // ~2,830 tokens at chars/4 for 18 tools (11,315 chars when set). Tool
      // descriptions are one short sentence and details live in sshya://guide;
      // raise this deliberately.
      expect(raw.length).toBeLessThanOrEqual(11_400);
      expect(raw).toContain('"additionalProperties":false');

      const runCommand = list.tools.find(tool => tool.name === 'run_command');
      expect(runCommand).toBeDefined();
      const properties = (runCommand!.inputSchema as { properties?: Record<string, unknown> }).properties;
      expect(properties).not.toHaveProperty('tail');
      expect(properties?.truncate).toBeDefined();
    });
  });

  test('read-only tools advertise readOnlyHint while run_command does not', async () => {
    await withServer({}, async (client) => {
      const tools = (await client.listTools()).tools;
      const readOnlyTools = [
        'list_connections',
        'get_connection',
        'test_connection',
        'print_ssh_command',
        'read_remote_file',
        'list_remote_dir',
        'grep_remote',
        'stat_remote',
      ];
      for (const name of readOnlyTools) {
        const tool = tools.find(entry => entry.name === name);
        expect({ name, hint: tool?.annotations?.readOnlyHint }).toEqual({ name, hint: true });
      }
      const runCommand = tools.find(tool => tool.name === 'run_command');
      expect(runCommand?.annotations?.readOnlyHint).not.toBe(true);
    });
  });
});

describe('MCP output spill', () => {
  test('run_command spills large output and read_output greps the middle', async () => {
    process.env.SSHYA_SSH_BIN = writeScript(
      'ssh-spill-big.sh',
      "awk 'BEGIN { for (i = 0; i < 20000; i++) printf \"log line %05d padding padding\\n\", i; print \"NEEDLE-middle-42\"; for (i = 0; i < 20000; i++) printf \"tail line %05d padding\\n\", i }'",
    );
    seed([{ alias: 'web' }]);

    await withServer({}, async (client) => {
      const run = await callJson<{
        ok: boolean;
        stdoutTruncated?: boolean;
        outputId?: string;
        hint?: string;
        stdout?: string;
      }>(client, 'run_command', {
        alias: 'web',
        command: 'big',
        reuse: false,
      });

      expect(run.isError).toBe(false);
      expect(run.data.ok).toBe(true);
      expect(run.data.stdoutTruncated).toBe(true);
      expect(run.data.outputId).toMatch(/^o[a-z0-9]{6,32}$/);
      const id = run.data.outputId!;
      expect(run.data.stdout).toContain(`read_output id=${id}`);
      expect(run.data.hint).toContain('read_output');
      expect(run.data.hint).toContain('grep');
      expect(run.data.hint).toContain('offset');

      const grep = await callJson<{
        ok: boolean;
        matches: number;
        content: string;
        totalLines: number;
      }>(client, 'read_output', { id, grep: 'NEEDLE-middle-42', context: 1 });
      expect(grep.isError).toBe(false);
      expect(grep.data.ok).toBe(true);
      expect(grep.data.matches).toBe(1);
      expect(grep.data.totalLines).toBe(40001);
      expect(grep.data.content).toContain('20001\tNEEDLE-middle-42');
      expect(grep.data.content).toContain('20000\tlog line 19999 padding padding');
      expect(grep.data.content).toContain('20002\ttail line 00000 padding');

      const first = await callJson<{
        content: string;
        totalLines: number;
        hasMore: boolean;
        nextOffset?: number;
      }>(client, 'read_output', { id, offset: 1, limit: 2 });
      expect(first.data.totalLines).toBe(40001);
      expect(first.data.content).toBe('1\tlog line 00000 padding padding\n2\tlog line 00001 padding padding');
      expect(first.data.hasMore).toBe(true);
      expect(first.data.nextOffset).toBe(3);

      const last = await callJson<{ content: string; startLine: number; endLine: number }>(
        client,
        'read_output',
        { id, tail: 2 },
      );
      expect(last.data.startLine).toBe(40000);
      expect(last.data.endLine).toBe(40001);
      expect(last.data.content).toContain('40001\ttail line 19999 padding');

      const noStderr = await callJson<ToolError>(client, 'read_output', { id, stream: 'stderr' });
      expect(noStderr.isError).toBe(true);
      expect(noStderr.data.errorKind).toBe('output_not_found');
    });
  });

  test('run_command with secretFiles creates no local spill', async () => {
    process.env.SSHYA_SSH_BIN = writeScript(
      'ssh-secret-spill.sh',
      'for last; do :; done\nexec sh -c "$last"',
    );
    const secretFile = path.join(tempDir, `${storeCounter}-secret-spill.txt`);
    const secret = 'top-secret-spill-value';
    fs.writeFileSync(secretFile, `${secret}\n`);
    seed([{ alias: 'web' }]);

    await withServer({}, async (client) => {
      const run = await callJson<{
        ok: boolean;
        stdoutTruncated?: boolean;
        outputId?: string;
        hint?: string;
        secretsRedacted?: boolean;
        stdout?: string;
      }>(client, 'run_command', {
        alias: 'web',
        command: 'i=0; while [ $i -lt 400 ]; do printf "%s padding %04d\\n" "$TOKEN" "$i"; i=$((i+1)); done; true',
        secretFiles: { TOKEN: secretFile },
        maxOutputBytes: 64,
        reuse: false,
      });
      expect(run.isError).toBe(false);
      expect(run.data.ok).toBe(true);
      expect(run.data.stdoutTruncated).toBe(true);
      expect(run.data.secretsRedacted).toBe(true);
      expect(run.data.outputId).toBeUndefined();
      expect(run.data.hint).toBeUndefined();
      expect(run.data.stdout).not.toContain(secret);
      expect(run.data.stdout).not.toContain('read_output');
    });
    expect(fs.existsSync(process.env.SSHYA_SPILL_DIR!)).toBe(false);
  });

  test('read_output works in read-only and lock-store modes and enforces the alias allowlist', async () => {
    process.env.SSHYA_SSH_BIN = writeScript(
      'ssh-spill-small.sh',
      "awk 'BEGIN { for (i = 0; i < 500; i++) printf \"x padding %03d\\n\", i }'",
    );
    seed([{ alias: 'web' }, { alias: 'other' }]);
    let id = '';

    await withServer({}, async (client) => {
      const run = await callJson<{ outputId?: string }>(client, 'run_command', {
        alias: 'web',
        command: 'big',
        reuse: false,
        maxOutputBytes: 64,
      });
      expect(run.data.outputId).toBeDefined();
      id = run.data.outputId!;

      const badRegex = await callJson<ToolError>(client, 'read_output', { id, grep: '(' });
      expect(badRegex.isError).toBe(true);
      expect(badRegex.data.errorKind).toBe('invalid_pattern');

      const both = await callJson<ToolError>(client, 'read_output', { id, offset: 1, tail: 1 });
      expect(both.isError).toBe(true);
      expect(both.data.errorKind).toBe('invalid_input');

      const unknown = await callJson<ToolError & { hint?: string }>(client, 'read_output', {
        id: 'omissing0001',
      });
      expect(unknown.isError).toBe(true);
      expect(unknown.data.errorKind).toBe('output_not_found');
      expect(unknown.data.hint).toContain('SSHYA_SPILL_TTL');

      const badId = await callJson<ToolError>(client, 'read_output', { id: '../etc/passwd' });
      expect(badId.isError).toBe(true);
      expect(badId.data.errorKind).toBe('invalid_input');

      const strict = await client.callTool({ name: 'read_output', arguments: { id, bogus: true } });
      expect(strict.isError).toBe(true);
      expect(((strict.content ?? []) as Array<{ text?: string }>)[0]?.text).toContain('Unrecognized key');
    });

    await withServer({ readOnly: true }, async (client) => {
      expect(await toolNames(client)).toContain('read_output');
      const read = await callJson<{ ok: boolean; content: string }>(client, 'read_output', {
        id,
        offset: 1,
        limit: 1,
      });
      expect(read.isError).toBe(false);
      expect(read.data.ok).toBe(true);
      expect(read.data.content).toBe('1\tx padding 000');
    });

    await withServer({ lockStore: true }, async (client) => {
      expect(await toolNames(client)).toContain('read_output');
    });

    await withServer({ aliases: ['other'] }, async (client) => {
      const denied = await callJson<ToolError>(client, 'read_output', { id });
      expect(denied.isError).toBe(true);
      expect(denied.data.errorKind).toBe('alias_not_allowed');
    });
  });
});

describe('MCP store failures', () => {
  test('a corrupt store becomes a structured store_invalid failResult', async () => {
    seed([{ alias: 'web' }]);
    fs.writeFileSync(process.env.SSHYA_DB!, '{}');

    await withServer({}, async (client) => {
      const result = await callJson<ToolError>(client, 'list_connections');
      expect(result.isError).toBe(true);
      expect(result.data.errorKind).toBe('store_invalid');
      expect(result.data.error).toContain('sshm-');
    });
  });

  test('import_connections detects duplicate aliases instead of ok:true', async () => {
    await withServer({}, async (client) => {
      const result = await callJson<{
        ok: boolean;
        imported: string[];
        invalid: Array<{ errorKind?: string }>;
      }>(client, 'import_connections', {
        connections: [
          { alias: 'dup', user: 'u', host: 'one.example.test' },
          { alias: 'dup', user: 'u', host: 'two.example.test' },
        ],
      });

      expect(result.isError).toBe(true);
      expect(result.data.ok).toBe(false);
      expect(result.data.imported).toEqual(['dup']);
      expect(result.data.invalid.some(issue => issue.errorKind === 'duplicate')).toBe(true);
      expect(getConnectionByAlias('dup')?.host).toBe('one.example.test');
    });
  });

  test('a linked alias is a warning, not an invalid import', async () => {
    replaceConnections([{
      id: 1,
      alias: 'web',
      user: 'root',
      host: '10.0.0.1',
      link: { source: 'lazybackup', id: 's1' },
    }]);

    await withServer({}, async (client) => {
      const result = await callJson<{
        ok: boolean;
        imported: string[];
        skipped: string[];
        invalid: Array<{ alias?: string; errorKind?: string }>;
        warnings?: Array<{ alias: string; errorKind: string }>;
      }>(client, 'import_connections', {
        connections: [
          { alias: 'web', user: 'root', host: '10.0.0.1' },
          { alias: 'local', user: 'u', host: 'local.example.test' },
        ],
      });

      expect(result.isError).toBe(false);
      expect(result.data.ok).toBe(true);
      expect(result.data.imported).toEqual(['local']);
      expect(result.data.skipped).toContain('web');
      expect(result.data.invalid).toEqual([]);
      expect(result.data.warnings).toMatchObject([{ alias: 'web', errorKind: 'linked_connection' }]);
    });

    expect(getConnectionByAlias('web')?.link?.id).toBe('s1');
    expect(getConnectionByAlias('local')?.host).toBe('local.example.test');
  });

  test('a busy store lock does not freeze list_connections or other tool calls', async () => {
    seed([{ alias: 'web' }]);
    const lockPath = getStoreLockPath();
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: 'other', at: Date.now() }));

    await withServer({}, async (client) => {
      const pendingAdd = callJson<{ ok: boolean }>(client, 'add_connection', {
        alias: 'queued',
        user: 'u',
        host: 'queued.example.test',
      });
      // This timer only fires if the add handler yielded the event loop.
      await new Promise(resolve => setTimeout(resolve, 120));
      const listStarted = Date.now();
      await callJson(client, 'list_connections');
      expect(Date.now() - listStarted).toBeLessThan(1_000);

      // Let the queued add finish, then confirm it really ran.
      fs.rmSync(lockPath, { force: true });
      const added = await pendingAdd;
      expect(added.isError).toBe(false);
      expect(added.data.ok).toBe(true);
    });

    expect(getConnectionByAlias('queued')?.host).toBe('queued.example.test');
  });

  test('overwrite keeps fields the import entry omits', async () => {
    upsertConnection({
      alias: 'web',
      user: 'tester',
      host: 'web.example.test',
      key_path: '/keys/k',
      port: '2222',
      remote_path: '/srv/app',
    });

    await withServer({}, async (client) => {
      const result = await callJson<{ ok: boolean }>(client, 'import_connections', {
        connections: [{ alias: 'web', user: 'tester', host: 'new.example.test' }],
        overwrite: true,
      });
      expect(result.isError).toBe(false);
      expect(result.data.ok).toBe(true);
    });

    expect(getConnectionByAlias('web')).toMatchObject({
      host: 'new.example.test',
      key_path: '/keys/k',
      port: '2222',
      remote_path: '/srv/app',
    });
  });
});

describe('MCP robustness', () => {
  test('survives a large inline stdin when the remote command exits before reading it', async () => {
    process.env.SSHYA_SSH_BIN = writeScript('ssh-exit-early.sh', "printf 'done\\n'; exit 0");
    seed([{ alias: 'web' }]);

    await withServer({}, async (client) => {
      // Without an stdin error handler the EPIPE from the exited ssh process
      // becomes an uncaught exception and kills the whole MCP server.
      const result = await callJson<{ ok: boolean; stdout: string }>(client, 'run_command', {
        alias: 'web',
        command: 'cat',
        reuse: false,
        stdin: 'x'.repeat(1024 * 1024),
      });

      expect(result.isError).toBe(false);
      expect(result.data.ok).toBe(true);
      expect(result.data.stdout).toBe('done\n');
    });
  });
});

describe('write_remote_file quoting', () => {
  test('quotes remote paths instead of executing shell metacharacters', async () => {
    const marker = path.join(tempDir, `${storeCounter}-pwn`);
    const workDir = path.join(tempDir, `work $(touch ${marker}) dir`);
    fs.mkdirSync(workDir, { recursive: true });

    // Simulate the remote login shell: execute the final ssh argument locally.
    process.env.SSHYA_SSH_BIN = writeScript('ssh-shell.sh', 'for last; do :; done; exec sh -c "$last"');
    upsertConnection({
      alias: 'web',
      user: 'tester',
      host: '127.0.0.1',
      port: '22',
      remote_path: workDir,
    });

    await withServer({}, async (client) => {
      const remotePath = 'out; touch PWNED; echo ';
      const result = await callJson<{ ok: boolean }>(client, 'write_remote_file', {
        alias: 'web',
        path: remotePath,
        content: 'hello',
      });

      expect(result.isError).toBe(false);
      expect(result.data.ok).toBe(true);
      expect(fs.readFileSync(path.join(workDir, remotePath), 'utf8')).toBe('hello');
      expect(fs.existsSync(path.join(workDir, 'PWNED'))).toBe(false);
      expect(fs.existsSync(marker)).toBe(false);
    });
  });
});

describe('readonly connections', () => {
  test('write_remote_file and uploads are refused while readonly is sticky', async () => {
    const marker = path.join(tempDir, `${storeCounter}-readonly-marker`);
    process.env.SSHYA_SSH_BIN = writeScript('ssh-marker.sh', `cat > /dev/null; printf ran > '${marker}'`);
    process.env.SSHYA_SCP_BIN = writeScript('scp-ok.sh', 'exit 0');
    seed([{ alias: 'web', readonly: true }]);

    await withServer({}, async (client) => {
      const write = await callJson<ToolError>(client, 'write_remote_file', {
        alias: 'web',
        path: '/tmp/config',
        content: 'hello',
      });
      expect(write.isError).toBe(true);
      expect(write.data.errorKind).toBe('connection_readonly');
      expect(fs.existsSync(marker)).toBe(false);

      const upload = await callJson<ToolError>(client, 'copy_file', {
        alias: 'web',
        source: '/tmp/local',
        destination: '/tmp/remote',
        direction: 'upload',
      });
      expect(upload.isError).toBe(true);
      expect(upload.data.errorKind).toBe('connection_readonly');

      const download = await callJson<{ ok: boolean }>(client, 'copy_file', {
        alias: 'web',
        source: '/tmp/remote',
        destination: '/tmp/local',
        direction: 'download',
      });
      expect(download.isError).toBe(false);
      expect(download.data.ok).toBe(true);

      // Clearing the flag is a store mutation that MCP must not allow.
      const update = await callJson<ToolError & { hint?: string }>(client, 'update_connection', {
        alias: 'web',
        readonly: false,
      });
      expect(update.isError).toBe(true);
      expect(update.data.errorKind).toBe('connection_readonly');
      expect(update.data.hint).toContain('sshya update');

      const overwrite = await callJson<ToolError>(client, 'add_connection', {
        alias: 'web',
        user: 'tester',
        host: 'web.example.test',
        readonly: false,
        overwrite: true,
      });
      expect(overwrite.isError).toBe(true);
      expect(overwrite.data.errorKind).toBe('connection_readonly');

      // Removing it would be an indirect way to clear the flag and rewrite.
      const removal = await callJson<ToolError & { hint?: string }>(client, 'remove_connection', { alias: 'web' });
      expect(removal.isError).toBe(true);
      expect(removal.data.errorKind).toBe('connection_readonly');
      expect(removal.data.hint).toContain('sshya remove');
      expect(getConnectionByAlias('web')?.readonly).toBe(true);

      const imported = await callJson<{ invalid: Array<{ alias?: string; errorKind?: string }> }>(client, 'import_connections', {
        overwrite: true,
        connections: [{ alias: 'web', user: 'tester', host: 'web.example.test', readonly: false }],
      });
      expect(imported.isError).toBe(true);
      expect(imported.data.invalid[0]?.errorKind).toBe('connection_readonly');

      expect(getConnectionByAlias('web')?.readonly).toBe(true);
      const writeAgain = await callJson<ToolError>(client, 'write_remote_file', {
        alias: 'web',
        path: '/tmp/config',
        content: 'hello',
      });
      expect(writeAgain.isError).toBe(true);
      expect(writeAgain.data.errorKind).toBe('connection_readonly');
      expect(fs.existsSync(marker)).toBe(false);
    });
  });
});
