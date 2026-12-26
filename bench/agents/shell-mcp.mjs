#!/usr/bin/env node
// A bash tool that runs inside the workstation container, so a benchmarked agent never
// touches the real machine. Mirrors a coding agent's Bash tool: fresh shell per call,
// 120 s default timeout, 30k character output cap.
import { spawn } from 'node:child_process';
import readline from 'node:readline';
const container = process.argv[2];
const CAP = 30_000;
const tool = {
  name: 'bash',
  description: "Executes a bash command on the user's workstation and returns its output. Each call is a fresh shell in the home directory. No interactive input is possible. timeout is in milliseconds (default 120000, max 300000).",
  inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'number' } }, required: ['command'], additionalProperties: false },
};
const run = ({ command, timeout }) => new Promise(resolve => {
  const secs = Math.min(300, Math.max(1, Math.ceil((timeout ?? 120_000) / 1000)));
  const p = spawn('docker', ['exec', '-u', 'dev', '-w', '/home/dev', '-e', 'HOME=/home/dev', container, 'timeout', '-k', '2', String(secs), 'bash', '-c', command], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { out += d; });
  p.on('close', code => {
    if (out.length > CAP) out = `${out.slice(0, CAP / 2)}\n... [${out.length - CAP} characters truncated] ...\n${out.slice(-CAP / 2)}`;
    const failed = code !== 0;
    if (code === 124) out += `\nCommand timed out after ${secs}s`;
    else if (failed) out = `Exit code ${code}\n${out}`;
    resolve({ content: [{ type: 'text', text: out || '(no output)' }], ...(failed ? { isError: true } : {}) });
  });
});
const send = m => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
readline.createInterface({ input: process.stdin }).on('line', async line => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'term', version: '1' } } });
  else if (m.method === 'tools/list') send({ id: m.id, result: { tools: [tool] } });
  else if (m.method === 'tools/call') send({ id: m.id, result: await run(m.params.arguments) });
  else if (m.method === 'ping') send({ id: m.id, result: {} });
  else send({ id: m.id, error: { code: -32601, message: 'not found' } });
});
