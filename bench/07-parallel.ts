/**
 * 07 — Parallel tool calls and truncation recovery.
 *
 * Real local sshd (same throwaway fixture as e2e/ and 06-hot-path.ts), MCP via
 * createMcpServer + InMemoryTransport + SDK Client, CLI via the built
 * dist/index.js. Measurements:
 *
 *   1. MCP run_command serial vs Promise.all for N in {1,4,8,16} (warm master).
 *   2. Eight different read-only tools in one parallel burst vs serial.
 *   3. Six cold parallel calls after closing the master (MCP and CLI): wall
 *      time, sshd authentication count, and "disabling multiplexing" stderr.
 *   4. run_on_many over K aliases vs K parallel run_command calls: wall time
 *      and total response tokens.
 *   5. Truncation recovery: ~1 MiB log with a unique needle at the 50% mark.
 *      Baseline recovery (raise maxOutputBytes, shell grep) and, when the
 *      feature exists on this tree, run_command outputId + read_output.
 *
 * The script detects `read_output` in tools/list and `outputId` in truncated
 * results, so the same file measures main and later feature branches. It skips
 * cleanly (writing results/parallel.json with skipped: true) when no local sshd
 * is available.
 *
 * Run:
 *   (cd .. && bun run build)   # or let this script build dist/ when missing
 *   bun run 07-parallel.ts
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp/server';
import {
  REPO_ROOT,
  SSHD_BIN,
  createIsolation,
  startSshd,
  stopSshd,
  type Isolation,
  type SshdHandle,
} from '../e2e/harness';
import { median, writeResults } from './lib/harness';
import { fmt, tokens, TOKENIZER_NAME } from './lib/tokenizer';

const DIST = path.join(REPO_ROOT, 'dist/index.js');
const REPS = 5;
const TRUNCATION_REPS = 3;
const PARALLEL_COUNTS = [1, 4, 8, 16];
const COLD_BURST_SIZE = 6;
const COLD_BURST_REPS = 3;
const MANY_HOST_COUNT = 8;
const MCP_MAX_OUTPUT_BYTES = 1024 * 1024;
const NEEDLE = 'needle-7f3a';
const NEEDLE_LINE_TEXT = `[error] 4242#4242: *125000 upstream request failed: ERROR ${NEEDLE} code=42 while reading response header from upstream, client: 203.0.113.42, server: api.example.com, request: "GET /v1/orders?page=2500 HTTP/1.1", host: "api.example.com"`;

const round = (value: number): number => Number(value.toFixed(2));

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const applyEnvToProcess = (env: NodeJS.ProcessEnv): void => {
  for (const key of Object.keys(process.env)) {
    if (!(key in env) || env[key] === undefined) delete process.env[key];
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) process.env[key] = value;
  }
};

let distAvailable = fs.existsSync(DIST);

const ensureDist = (): boolean => {
  if (distAvailable) return true;
  if (fs.existsSync(DIST)) {
    distAvailable = true;
    return true;
  }
  console.log(`dist/index.js is missing; running "bun run build" in ${REPO_ROOT}`);
  const built = spawnSync('bun', ['run', 'build'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (built.status !== 0) {
    console.log(`could not build dist/: ${(built.stderr || built.stdout || '').trim().split('\n').slice(-3).join(' | ')}`);
    return false;
  }
  distAvailable = fs.existsSync(DIST);
  return distAvailable;
};

const cliRuntime = (): string => {
  if (process.env.SSHYA_BENCH_NODE) return process.env.SSHYA_BENCH_NODE;
  const probe = spawnSync('node', ['--version'], { encoding: 'utf8' });
  return probe.status === 0 ? 'node' : process.execPath;
};

interface CliResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  wallMs: number;
}

const runCliSync = (iso: Isolation, args: string[]): CliResult => {
  const started = performance.now();
  const result = spawnSync(cliRuntime(), [DIST, ...args], {
    cwd: REPO_ROOT,
    env: iso.env(),
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    wallMs: performance.now() - started,
  };
};

const runCliAsync = (
  iso: Isolation,
  args: string[],
  timeoutMs = 60_000,
): Promise<CliResult> => new Promise((resolve) => {
  const started = performance.now();
  const child = spawn(cliRuntime(), [DIST, ...args], {
    cwd: REPO_ROOT,
    env: iso.env(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
  let settled = false;
  const finish = (status: number | null, signal: NodeJS.Signals | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve({ status, signal, stdout, stderr, wallMs: performance.now() - started });
  };
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
  }, timeoutMs);
  child.once('close', (status, signal) => finish(status, signal));
  child.once('error', (error) => {
    stderr += String(error);
    finish(null, null);
  });
});

interface ToolResult {
  tool: string;
  text: string;
  parsed: Record<string, unknown> | undefined;
  isError: boolean;
  ms: number;
}

interface McpSession {
  client: Client;
  tools: string[];
  hasReadOutput: boolean;
  call: (tool: string, args?: Record<string, unknown>) => Promise<ToolResult>;
  close: () => Promise<void>;
}

const startInMemoryMcp = async (iso: Isolation): Promise<McpSession> => {
  applyEnvToProcess(iso.env());
  const server = await createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'sshya-parallel-bench', version: '0.0.0' }, { capabilities: {} });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  const listed = await client.listTools();
  const tools = listed.tools.map(tool => tool.name);
  const call: McpSession['call'] = async (tool, args = {}) => {
    const started = performance.now();
    const raw = await client.callTool({ name: tool, arguments: args });
    const ms = performance.now() - started;
    const content = raw.content as Array<{ type?: string; text?: string }> | undefined;
    const text = Array.isArray(content)
      ? content
        .filter(part => part.type === 'text' && typeof part.text === 'string')
        .map(part => part.text!)
        .join('')
      : '';
    let parsed: Record<string, unknown> | undefined;
    try {
      const value = JSON.parse(text) as unknown;
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }
    return { tool, text, parsed, isError: raw.isError === true, ms };
  };
  return {
    client,
    tools,
    hasReadOutput: tools.includes('read_output'),
    call,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
};

const assertToolOk = (result: ToolResult, label: string): void => {
  if (result.isError || result.parsed?.ok === false) {
    throw new Error(`${label} failed: ${result.text.slice(0, 500)}`);
  }
};

const makeKeyCopy = (iso: Isolation, source: string, name: string): string => {
  const keysDir = path.join(iso.root, 'keys');
  fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  const destination = path.join(keysDir, name);
  fs.copyFileSync(source, destination);
  fs.chmodSync(destination, 0o600);
  return destination;
};

interface SeedConnection {
  id: number;
  alias: string;
  user: string;
  host: string;
  key_path: string;
  port: string;
  remote_path: string;
}

const seedStore = (iso: Isolation, sshd: SshdHandle): string[] => {
  const connections: SeedConnection[] = [
    {
      id: 1,
      alias: 'local',
      user: sshd.user,
      host: sshd.host,
      key_path: sshd.clientKeyPath,
      port: String(sshd.port),
      remote_path: iso.remoteDir,
    },
  ];
  const hostAliases: string[] = [];
  for (let index = 1; index <= MANY_HOST_COUNT; index += 1) {
    const alias = `host${String(index).padStart(2, '0')}`;
    hostAliases.push(alias);
    // A distinct key path gives each alias its own ControlMaster socket while
    // still authenticating to the same throwaway sshd.
    connections.push({
      id: index + 1,
      alias,
      user: sshd.user,
      host: sshd.host,
      key_path: makeKeyCopy(iso, sshd.clientKeyPath, `client_key_${index}`),
      port: String(sshd.port),
      remote_path: iso.remoteDir,
    });
  }
  fs.writeFileSync(iso.dbPath, `${JSON.stringify(connections, null, 2)}\n`, { mode: 0o600 });
  return hostAliases;
};

const makeBigLog = (targetBytes = 1_000_000): { text: string; lines: number; needleLine: number; bytes: number } => {
  const lines: string[] = [];
  let bytes = 0;
  let index = 0;
  while (bytes < targetBytes) {
    const stamp = `2026/11/18 14:${String(Math.floor(index / 60) % 60).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}`;
    const line = `${stamp} [info] 4242#4242: *${100000 + index} upstream ok page=${index} request: "GET /v1/orders?page=${index} HTTP/1.1" host: "api.example.com" latency=12ms`;
    lines.push(line);
    bytes += line.length + 1;
    index += 1;
  }
  const needleLine = Math.floor(lines.length / 2) + 1;
  const stamp = '2026/11/18 14:02:30';
  lines[needleLine - 1] = `${stamp} ${NEEDLE_LINE_TEXT}`;
  const text = `${lines.join('\n')}\n`;
  if (text.split(NEEDLE).length !== 2) {
    throw new Error(`needle must appear exactly once in the generated log (found ${text.split(NEEDLE).length - 1})`);
  }
  return { text, lines: lines.length, needleLine, bytes: Buffer.byteLength(text) };
};

const outputIdOf = (parsed: Record<string, unknown> | undefined): string | undefined => {
  if (!parsed) return undefined;
  if (typeof parsed.outputId === 'string' && parsed.outputId.length > 0) return parsed.outputId;
  for (const key of ['stdoutOutputId', 'stderrOutputId']) {
    const value = parsed[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  const nested = parsed.outputId;
  if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
    const record = nested as Record<string, unknown>;
    for (const key of ['stdout', 'stderr']) {
      const value = record[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
  }
  return undefined;
};

const authCount = (sshd: SshdHandle): number =>
  (sshd.readLog().match(/Accepted publickey for /g) ?? []).length;

const hasDisablingMultiplexing = (text: string, parsed?: Record<string, unknown>): boolean => {
  if (typeof parsed?.stderr === 'string' && /disabling multiplexing/i.test(parsed.stderr)) return true;
  return /disabling multiplexing/i.test(text);
};

const closePool = async (iso: Isolation): Promise<void> => {
  if (distAvailable) {
    runCliSync(iso, ['pool', 'close', '--all', '--json']);
  }
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const entries = fs.existsSync(iso.poolDir) ? fs.readdirSync(iso.poolDir) : [];
    if (entries.length === 0) break;
    await delay(20);
  }
  if (fs.existsSync(iso.poolDir)) {
    for (const entry of fs.readdirSync(iso.poolDir)) {
      fs.rmSync(path.join(iso.poolDir, entry), { recursive: true, force: true });
    }
  }
  await delay(30);
};

const scenarioWarmParallel = async (session: McpSession) => {
  await session.call('run_command', { alias: 'local', command: 'true' });
  const rows: Array<Record<string, unknown>> = [];
  for (const n of PARALLEL_COUNTS) {
    const serialSamples: number[] = [];
    const parallelSamples: number[] = [];
    for (let rep = 0; rep < REPS; rep += 1) {
      const serialStarted = performance.now();
      for (let index = 0; index < n; index += 1) {
        const result = await session.call('run_command', { alias: 'local', command: `echo ${index}; sleep 0.2` });
        assertToolOk(result, `warm serial n=${n}`);
        if (String(result.parsed?.stdout ?? '').trim() !== String(index)) {
          throw new Error(`warm serial n=${n}: unexpected stdout ${JSON.stringify(result.parsed?.stdout)}`);
        }
      }
      serialSamples.push(performance.now() - serialStarted);

      const parallelStarted = performance.now();
      const results = await Promise.all(
        Array.from({ length: n }, (_, index) => session.call('run_command', { alias: 'local', command: `echo ${index}; sleep 0.2` })),
      );
      parallelSamples.push(performance.now() - parallelStarted);
      results.forEach((result, index) => {
        assertToolOk(result, `warm parallel n=${n}`);
        if (String(result.parsed?.stdout ?? '').trim() !== String(index)) {
          throw new Error(`warm parallel n=${n}: unexpected stdout ${JSON.stringify(result.parsed?.stdout)}`);
        }
      });
    }
    const serialMedianMs = median(serialSamples);
    const parallelMedianMs = median(parallelSamples);
    rows.push({
      n,
      reps: REPS,
      serialMedianMs: round(serialMedianMs),
      parallelMedianMs: round(parallelMedianMs),
      speedup: round(serialMedianMs / parallelMedianMs),
      serialSamplesMs: serialSamples.map(round),
      parallelSamplesMs: parallelSamples.map(round),
    });
  }
  return rows;
};

const scenarioMixedBurst = async (
  session: McpSession,
  iso: Isolation,
  filePath: string,
) => {
  const tasks: Array<{ label: string; tool: string; args: Record<string, unknown> }> = [
    { label: 'list_connections', tool: 'list_connections', args: {} },
    { label: 'get_connection', tool: 'get_connection', args: { alias: 'local' } },
    { label: 'test_connection', tool: 'test_connection', args: { alias: 'local' } },
    { label: 'run_command', tool: 'run_command', args: { alias: 'local', command: 'echo mixed; sleep 0.2' } },
    { label: 'read_remote_file', tool: 'read_remote_file', args: { alias: 'local', path: filePath } },
    { label: 'grep_remote', tool: 'grep_remote', args: { alias: 'local', pattern: 'line_7=', path: filePath } },
    { label: 'stat_remote', tool: 'stat_remote', args: { alias: 'local', paths: [filePath] } },
    { label: 'list_remote_dir', tool: 'list_remote_dir', args: { alias: 'local', path: iso.remoteDir } },
  ];
  const serialSamples: number[] = [];
  const parallelSamples: number[] = [];
  let serialTokens = 0;
  let parallelTokens = 0;
  for (let rep = 0; rep < REPS; rep += 1) {
    const serialStarted = performance.now();
    for (const task of tasks) {
      const result = await session.call(task.tool, task.args);
      assertToolOk(result, `mixed serial ${task.label}`);
      if (rep === 0) serialTokens += tokens(result.text);
    }
    serialSamples.push(performance.now() - serialStarted);

    const parallelStarted = performance.now();
    const results = await Promise.all(tasks.map(task => session.call(task.tool, task.args)));
    parallelSamples.push(performance.now() - parallelStarted);
    results.forEach((result, index) => {
      assertToolOk(result, `mixed parallel ${tasks[index]!.label}`);
      if (rep === 0) parallelTokens += tokens(result.text);
    });
  }
  const serialMedianMs = median(serialSamples);
  const parallelMedianMs = median(parallelSamples);
  return {
    reps: REPS,
    tools: tasks.map(task => task.tool),
    serialMedianMs: round(serialMedianMs),
    parallelMedianMs: round(parallelMedianMs),
    speedup: round(serialMedianMs / parallelMedianMs),
    serialTokens,
    parallelTokens,
    serialSamplesMs: serialSamples.map(round),
    parallelSamplesMs: parallelSamples.map(round),
  };
};

const scenarioColdBurst = async (
  session: McpSession,
  iso: Isolation,
  sshd: SshdHandle,
) => {
  const mcpSamples: Array<Record<string, unknown>> = [];
  for (let rep = 0; rep < COLD_BURST_REPS; rep += 1) {
    await closePool(iso);
    const before = authCount(sshd);
    const started = performance.now();
    const results = await Promise.all(
      Array.from({ length: COLD_BURST_SIZE }, (_, index) =>
        session.call('run_command', { alias: 'local', command: `echo cold-${index}; sleep 0.3` })),
    );
    const wallMs = performance.now() - started;
    await delay(50);
    const auths = authCount(sshd) - before;
    results.forEach((result, index) => assertToolOk(result, `cold mcp ${index}`));
    const disabling = results.filter(result => hasDisablingMultiplexing(result.text, result.parsed)).length;
    mcpSamples.push({
      rep,
      wallMs: round(wallMs),
      auths,
      disablingMultiplexing: disabling,
      stderrSamples: results
        .map(result => (typeof result.parsed?.stderr === 'string' ? result.parsed.stderr.trim().split('\n')[0] : ''))
        .filter(line => line.length > 0)
        .slice(0, 2),
    });
  }
  const mcp = {
    calls: COLD_BURST_SIZE,
    reps: COLD_BURST_REPS,
    wallMsMedian: round(median(mcpSamples.map(sample => Number(sample.wallMs)))),
    authsMedian: median(mcpSamples.map(sample => Number(sample.auths))),
    disablingMultiplexingMedian: median(mcpSamples.map(sample => Number(sample.disablingMultiplexing))),
    samples: mcpSamples,
  };

  if (!distAvailable) {
    return {
      mcp,
      cli: { skipped: true, reason: 'dist/index.js unavailable (bun run build failed)' },
    };
  }

  const cliSamples: Array<Record<string, unknown>> = [];
  for (let rep = 0; rep < COLD_BURST_REPS; rep += 1) {
    await closePool(iso);
    const before = authCount(sshd);
    const started = performance.now();
    const results = await Promise.all(
      Array.from({ length: COLD_BURST_SIZE }, (_, index) =>
        runCliAsync(iso, ['run', 'local', '--json', '--', `echo cold-cli-${index}; sleep 0.3`])),
    );
    const wallMs = performance.now() - started;
    await delay(50);
    const auths = authCount(sshd) - before;
    let parsingFailures = 0;
    let disabling = 0;
    for (const [index, result] of results.entries()) {
      let parsed: Record<string, unknown> | undefined;
      try {
        const value = JSON.parse(result.stdout) as unknown;
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
          parsed = value as Record<string, unknown>;
        }
      } catch {
        parsingFailures += 1;
      }
      if (result.status !== 0 || parsed?.ok !== true || parsed?.exitCode !== 0) {
        throw new Error(`cold cli ${index} failed: status=${result.status} stdout=${result.stdout.slice(0, 400)} stderr=${result.stderr.slice(0, 400)}`);
      }
      if (hasDisablingMultiplexing(`${result.stdout}\n${result.stderr}`, parsed)) disabling += 1;
    }
    cliSamples.push({
      rep,
      wallMs: round(wallMs),
      auths,
      disablingMultiplexing: disabling,
      parsingFailures,
    });
  }
  return {
    mcp,
    cli: {
      calls: COLD_BURST_SIZE,
      reps: COLD_BURST_REPS,
      wallMsMedian: round(median(cliSamples.map(sample => Number(sample.wallMs)))),
      authsMedian: median(cliSamples.map(sample => Number(sample.auths))),
      disablingMultiplexingMedian: median(cliSamples.map(sample => Number(sample.disablingMultiplexing))),
      samples: cliSamples,
    },
  };
};

const scenarioManyHosts = async (session: McpSession, aliases: string[]) => {
  // Each alias has its own key_path, hence its own ControlMaster. Warm them all
  // before timing so this measures fan-out, not N cold handshakes.
  const warmups = await Promise.all(
    aliases.map(alias => session.call('run_command', { alias, command: 'true' })),
  );
  warmups.forEach((result, index) => assertToolOk(result, `many-hosts warm ${aliases[index]}`));
  await delay(50);

  const runOnManySamples: number[] = [];
  const parallelSamples: number[] = [];
  let runOnManyText = '';
  let parallelTexts: string[] = [];
  for (let rep = 0; rep < REPS; rep += 1) {
    const manyStarted = performance.now();
    const many = await session.call('run_on_many', { aliases, command: 'echo ok; sleep 0.2' });
    runOnManySamples.push(performance.now() - manyStarted);
    assertToolOk(many, 'many-hosts run_on_many');
    if (rep === 0) runOnManyText = many.text;
    const summary = many.parsed?.summary as Record<string, unknown> | undefined;
    if (summary?.succeeded !== aliases.length) {
      throw new Error(`run_on_many succeeded=${String(summary?.succeeded)} expected ${aliases.length}`);
    }

    const parallelStarted = performance.now();
    const results = await Promise.all(
      aliases.map(alias => session.call('run_command', { alias, command: 'echo ok; sleep 0.2' })),
    );
    parallelSamples.push(performance.now() - parallelStarted);
    results.forEach((result, index) => assertToolOk(result, `many-hosts parallel ${aliases[index]}`));
    if (rep === 0) parallelTexts = results.map(result => result.text);
  }
  const runOnManyTokens = tokens(runOnManyText);
  const parallelTokens = parallelTexts.reduce((sum, text) => sum + tokens(text), 0);
  return {
    k: aliases.length,
    aliases,
    reps: REPS,
    runOnManyMsMedian: round(median(runOnManySamples)),
    parallelMsMedian: round(median(parallelSamples)),
    runOnManyTokens,
    parallelTotalTokens: parallelTokens,
    tokenRatio: round(parallelTokens / Math.max(1, runOnManyTokens)),
    runOnManySamplesMs: runOnManySamples.map(round),
    parallelSamplesMs: parallelSamples.map(round),
  };
};

const scenarioTruncation = async (session: McpSession, iso: Isolation) => {
  const log = makeBigLog();
  const logPath = path.join(iso.remoteDir, 'big.log');
  fs.writeFileSync(logPath, log.text);

  interface ArmSample {
    initialMs: number;
    recoveryMs: number;
    totalMs: number;
  }

  const measureArm = async (
    name: string,
    recovery: (first: ToolResult) => Promise<ToolResult>,
    available: (first: ToolResult) => { ok: boolean; note?: string },
    reps: number,
  ) => {
    let firstProbe: ToolResult | undefined;
    // Probe once up-front so availability/outputId detection is deterministic.
    const probe = await session.call('run_command', { alias: 'local', command: 'cat big.log' });
    assertToolOk(probe, `${name} initial probe`);
    firstProbe = probe;
    const availability = available(probe);
    if (!availability.ok) {
      return {
        strategy: name,
        available: false,
        note: availability.note,
        calls: 2,
        found: false,
        initialResponseTokens: tokens(probe.text),
        recoveryTokens: null,
        totalTokens: null,
        wallMsMedian: null,
        initialMsMedian: null,
        recoveryMsMedian: null,
        initialHasNeedle: probe.text.includes(NEEDLE),
        initialOutputIdPresent: outputIdOf(probe.parsed) !== undefined,
      };
    }

    const samples: ArmSample[] = [];
    let lastFirst = probe;
    let lastRecovery: ToolResult | undefined;
    for (let rep = 0; rep < reps; rep += 1) {
      const started = performance.now();
      const first = await session.call('run_command', { alias: 'local', command: 'cat big.log' });
      assertToolOk(first, `${name} initial`);
      const recoveryResult = await recovery(first);
      const totalMs = performance.now() - started;
      lastFirst = first;
      lastRecovery = recoveryResult;
      samples.push({
        initialMs: first.ms,
        recoveryMs: recoveryResult.ms,
        totalMs,
      });
    }
    const recoveryResult = lastRecovery!;
    const initialResponseTokens = tokens(lastFirst.text);
    const recoveryTokens = tokens(recoveryResult.text);
    const found = recoveryResult.text.includes(NEEDLE);
    return {
      strategy: name,
      available: true,
      calls: 2,
      found,
      initialResponseTokens,
      recoveryTokens,
      totalTokens: initialResponseTokens + recoveryTokens,
      recoveryResponseChars: recoveryResult.text.length,
      wallMsMedian: round(median(samples.map(sample => sample.totalMs))),
      initialMsMedian: round(median(samples.map(sample => sample.initialMs))),
      recoveryMsMedian: round(median(samples.map(sample => sample.recoveryMs))),
      initialHasNeedle: lastFirst.text.includes(NEEDLE),
      initialOutputIdPresent: outputIdOf(lastFirst.parsed) !== undefined,
      recoveryIsError: recoveryResult.isError,
      recoverySample: recoveryResult.text.slice(0, 300),
      samplesMs: samples.map(sample => round(sample.totalMs)),
    };
  };

  // Characterize the first default (head+tail 8 KiB) call on its own.
  const firstWalls: number[] = [];
  let firstResult: ToolResult | undefined;
  for (let rep = 0; rep < TRUNCATION_REPS; rep += 1) {
    const result = await session.call('run_command', { alias: 'local', command: 'cat big.log' });
    assertToolOk(result, 'truncation initial');
    firstWalls.push(result.ms);
    firstResult = result;
  }
  const initial = firstResult!;
  const initialParsed = initial.parsed;
  const firstOutputId = outputIdOf(initialParsed);
  const initialSummary = {
    responseChars: initial.text.length,
    responseTokens: tokens(initial.text),
    wallMsMedian: round(median(firstWalls)),
    stdoutTruncated: initialParsed?.stdoutTruncated === true,
    stderrTruncated: initialParsed?.stderrTruncated === true,
    truncation: initialParsed?.truncation ?? null,
    stdoutBytes: initialParsed?.stdoutBytes ?? null,
    stdoutLines: initialParsed?.stdoutLines ?? null,
    needleInResponse: initial.text.includes(NEEDLE),
    outputIdPresent: firstOutputId !== undefined,
    resultKeys: Object.keys(initialParsed ?? {}),
  };

  const raisedCap = await measureArm(
    'raise maxOutputBytes to 1 MiB',
    first => session.call('run_command', { alias: 'local', command: 'cat big.log', maxOutputBytes: MCP_MAX_OUTPUT_BYTES }),
    () => ({ ok: true }),
    TRUNCATION_REPS,
  );
  const grepRerun = await measureArm(
    "shell grep -n 'needle-7f3a' big.log",
    () => session.call('run_command', { alias: 'local', command: `grep -n '${NEEDLE}' big.log` }),
    () => ({ ok: true }),
    TRUNCATION_REPS,
  );
  const readOutput = await measureArm(
    "read_output {id, grep: 'needle'}",
    (first) => {
      const id = outputIdOf(first.parsed);
      if (id === undefined) throw new Error('outputId missing from first truncated result');
      return session.call('read_output', { id, grep: 'needle' });
    },
    (first) => {
      if (!session.hasReadOutput) {
        return { ok: false, note: 'read_output tool is not present in tools/list on this tree' };
      }
      if (outputIdOf(first.parsed) === undefined) {
        return { ok: false, note: 'read_output exists but the truncated run_command result has no outputId' };
      }
      return { ok: true };
    },
    TRUNCATION_REPS,
  );

  return {
    log: {
      bytes: log.bytes,
      lines: log.lines,
      needleLine: log.needleLine,
      needle: NEEDLE,
    },
    initial: initialSummary,
    strategies: [raisedCap, grepRerun, readOutput],
  };
};

const main = async () => {
  if (!fs.existsSync(SSHD_BIN)) {
    const reason = `sshd not found at ${SSHD_BIN}; set SSHYA_E2E_SSHD to override`;
    console.log(`07-parallel.ts skipped: ${reason}`);
    writeResults('parallel.json', {
      skipped: true,
      reason,
      environment: { platform: process.platform, bun: process.versions.bun, tokenizer: TOKENIZER_NAME },
    });
    return;
  }

  let sshd: SshdHandle;
  try {
    sshd = await startSshd();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.log(`07-parallel.ts skipped: local sshd could not be started (${reason.split('\n')[0]})`);
    writeResults('parallel.json', {
      skipped: true,
      reason,
      environment: { platform: process.platform, bun: process.versions.bun, tokenizer: TOKENIZER_NAME },
    });
    return;
  }

  const tmpBase = fs.existsSync('/tmp/opencode') ? '/tmp/opencode' : undefined;
  const root = fs.mkdtempSync(path.join(tmpBase ?? path.dirname(sshd.root), 'sshya-parallel-'));
  const iso = createIsolation(root, 'parallel', sshd);

  try {
    const hostAliases = seedStore(iso, sshd);
    const hasDist = ensureDist();

    const filePath = path.join(iso.remoteDir, 'app.conf');
    fs.writeFileSync(
      filePath,
      `${Array.from({ length: 120 }, (_, index) => `line_${index + 1}=${'x'.repeat(20)}`).join('\n')}\n`,
    );

    const session = await startInMemoryMcp(iso);
    let warmRows: Array<Record<string, unknown>>;
    let mixed: Record<string, unknown>;
    let cold: Record<string, unknown>;
    let many: Record<string, unknown>;
    let truncation: Record<string, unknown>;
    try {
      // Establish the local master before the warm measurements.
      await session.call('run_command', { alias: 'local', command: 'true' });

      warmRows = await scenarioWarmParallel(session);
      mixed = await scenarioMixedBurst(session, iso, filePath);
      cold = await scenarioColdBurst(session, iso, sshd);
      many = await scenarioManyHosts(session, hostAliases);
      truncation = await scenarioTruncation(session, iso);
    } finally {
      await session.close();
    }

    const features = {
      readOutputTool: session.hasReadOutput,
      outputIdInTruncatedResult: Boolean((truncation.initial as Record<string, unknown>)?.outputIdPresent),
    };

    const result = {
      skipped: false,
      environment: {
        platform: process.platform,
        bun: process.versions.bun ?? null,
        nodeCli: hasDist ? cliRuntime() : null,
        sshd: `${sshd.host}:${sshd.port}`,
        tokenizer: TOKENIZER_NAME,
        reps: REPS,
        truncationReps: TRUNCATION_REPS,
        note: 'real local sshd; MCP via createMcpServer + InMemoryTransport + SDK Client; CLI via built dist/index.js',
      },
      features,
      scenario1WarmSerialVsParallel: warmRows,
      scenario2MixedBurst: mixed,
      scenario3ColdParallelBurst: cold,
      scenario4ManyHosts: many,
      scenario5TruncationRecovery: truncation,
    };

    const outFile = writeResults('parallel.json', result);

    console.log('\n1. MCP run_command serial vs parallel (warm ControlMaster, echo N; sleep 0.2, 5 reps)\n');
    console.log('N'.padStart(3) + 'serial ms'.padStart(13) + 'parallel ms'.padStart(14) + 'speedup'.padStart(10));
    for (const row of warmRows) {
      console.log(
        String(row.n).padStart(3)
        + String(row.serialMedianMs).padStart(13)
        + String(row.parallelMedianMs).padStart(14)
        + `${row.speedup}x`.padStart(10),
      );
    }

    console.log('\n2. Mixed 8-tool read-only burst vs serial (5 reps)\n');
    console.log('mode'.padEnd(12) + 'median ms'.padStart(12) + 'response tok'.padStart(14));
    console.log('serial'.padEnd(12) + String(mixed.serialMedianMs).padStart(12) + fmt(Number(mixed.serialTokens)).padStart(14));
    console.log('parallel'.padEnd(12) + String(mixed.parallelMedianMs).padStart(12) + fmt(Number(mixed.parallelTokens)).padStart(14));
    console.log(`speedup: ${String(mixed.speedup)}x  tools: ${(mixed.tools as string[]).join(', ')}`);

    console.log('\n3. Cold parallel burst, 6 calls to the same host after closing the master (3 reps)\n');
    console.log('surface'.padEnd(10) + 'wall ms'.padStart(10) + 'auths'.padStart(8) + 'disabling-mux'.padStart(16));
    const coldMcp = cold.mcp as Record<string, unknown>;
    console.log(
      'MCP'.padEnd(10)
      + String(coldMcp.wallMsMedian).padStart(10)
      + String(coldMcp.authsMedian).padStart(8)
      + String(coldMcp.disablingMultiplexingMedian).padStart(16),
    );
    const coldCli = cold.cli as Record<string, unknown>;
    if (coldCli.skipped === true) {
      console.log(`CLI skipped: ${String(coldCli.reason)}`);
    } else {
      console.log(
        'CLI'.padEnd(10)
        + String(coldCli.wallMsMedian).padStart(10)
        + String(coldCli.authsMedian).padStart(8)
        + String(coldCli.disablingMultiplexingMedian).padStart(16),
      );
    }

    console.log('\n4. Many hosts: run_on_many vs 8 parallel run_command calls (8 aliases, distinct ControlPaths, 5 reps)\n');
    console.log('mode'.padEnd(18) + 'median ms'.padStart(12) + 'total response tok'.padStart(20));
    console.log('run_on_many'.padEnd(18) + String(many.runOnManyMsMedian).padStart(12) + fmt(Number(many.runOnManyTokens)).padStart(20));
    console.log('8x run_command'.padEnd(18) + String(many.parallelMsMedian).padStart(12) + fmt(Number(many.parallelTotalTokens)).padStart(20));
    console.log(`response-token ratio (parallel / run_on_many): ${String(many.tokenRatio)}x`);

    console.log('\n5. Truncation recovery: ~1 MiB log, needle at the 50% mark\n');
    const truncInitial = truncation.initial as Record<string, unknown>;
    const truncLog = truncation.log as Record<string, unknown>;
    console.log(
      `log: ${fmt(Number(truncLog.bytes))} bytes, ${fmt(Number(truncLog.lines))} lines, needle at line ${truncLog.needleLine} ("${truncLog.needle}")`,
    );
    console.log(
      `initial run_command: ${fmt(Number(truncInitial.responseTokens))} tok, ${truncInitial.responseChars} chars, truncated=${String(truncInitial.stdoutTruncated)}, `
      + `needle in response=${String(truncInitial.needleInResponse)}, outputId=${String(truncInitial.outputIdPresent)}`,
    );
    console.log(`features: read_output tool=${String(features.readOutputTool)}, outputId in truncated result=${String(features.outputIdInTruncatedResult)}\n`);
    console.log('strategy'.padEnd(36) + 'calls'.padStart(6) + 'recovery tok'.padStart(14) + 'total tok'.padStart(13) + 'wall ms'.padStart(10) + 'found'.padStart(7));
    for (const arm of truncation.strategies as Array<Record<string, unknown>>) {
      if (arm.available === false) {
        console.log(
          String(arm.strategy).padEnd(36)
          + String(arm.calls).padStart(6)
          + 'n/a'.padStart(14)
          + 'n/a'.padStart(13)
          + 'n/a'.padStart(10)
          + 'no'.padStart(7)
          + `  (skip: ${String(arm.note)})`,
        );
        continue;
      }
      console.log(
        String(arm.strategy).padEnd(36)
        + String(arm.calls).padStart(6)
        + fmt(Number(arm.recoveryTokens)).padStart(14)
        + fmt(Number(arm.totalTokens)).padStart(13)
        + String(arm.wallMsMedian).padStart(10)
        + String(arm.found ? 'yes' : 'no').padStart(7)
        + (arm.recoveryIsError === true ? '  (tool error)' : ''),
      );
    }

    console.log(`\nwrote ${outFile}`);
  } finally {
    if (distAvailable) {
      try {
        await closePool(iso);
      } catch {
        // Best-effort cleanup.
      }
    }
    await stopSshd(sshd);
    fs.rmSync(sshd.root, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
};

await main();
