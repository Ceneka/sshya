#!/usr/bin/env bun
/**
 * Transport cost without a model: the same remote command through each route, against a real sshd,
 * at several round-trip times. Usage: bun latency.ts --out FILE [--rtts 0,40,150] [--n 8]
 */
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { clientName, down, onClient, reset, up } from './lab';
const opt = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1]! : d; };
const n = Number(opt('n', '8'));
const med = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return Math.round(s[Math.floor(s.length / 2)]!); };
const rows: Record<string, unknown>[] = [];
const FLEET = ['web-1', 'web-2', 'db-1', 'worker-1', 'api-stg'];
const CONF = '-F /lab/home/ssh_config';
/** Times inside the container, so docker exec startup is not counted. */
const timed = async (stack: string, cmd: string, before = 'true') => {
  const r = await onClient(stack, `for i in $(seq ${n}); do ${before} >/dev/null 2>&1; s=$(date +%s%N); { ${cmd}; } >/dev/null 2>&1 || echo FAIL; e=$(date +%s%N); echo $(( (e-s)/10000 )); done`);
  if (r.out.includes('FAIL')) throw new Error(`failed: ${cmd}`);
  return med(r.out.trim().split('\n').map(x => Number(x) / 100));
};
await Promise.all(opt('rtts', '0,40,150').split(',').map(Number).map(async rtt => {
  const stack = `lat${rtt}`;
  await up(stack);
  try {
    await reset(stack, 'sshya-cli', rtt);
    const mux = `${CONF} -o ControlMaster=auto -o ControlPersist=300 -o ControlPath=/tmp/mux-%C`;
    const row: Record<string, unknown> = { rtt };
    row['ssh'] = await timed(stack, `ssh ${CONF} web-1 true`);
    await onClient(stack, `ssh ${mux} web-1 true`);
    row['ssh + ControlMaster'] = await timed(stack, `ssh ${mux} web-1 true`);
    row['sshya run (first)'] = await timed(stack, 'sshya run web-1 --json -- true', 'sshya pool close web-1');
    row['sshya run (pooled)'] = await timed(stack, 'sshya run web-1 --json -- true');
    row['5 hosts: ssh loop'] = await timed(stack, `for h in ${FLEET.join(' ')}; do ssh ${CONF} $h true; done`);
    row['5 hosts: sshya loop (pooled)'] = await timed(stack, `for h in ${FLEET.join(' ')}; do sshya run $h --json -- true; done`, 'true');
    const transport = new StdioClientTransport({ command: 'docker', args: ['exec', '-i', '-u', 'dev', '-e', 'HOME=/home/dev', '-e', 'SSHYA_UPDATE_CHECK=0', clientName(stack), 'sshya', 'mcp'] });
    const mcp = new Client({ name: 'bench', version: '1' }); await mcp.connect(transport);
    const call = async (name: string, args: Record<string, unknown>) => { const s = performance.now(); const r = await mcp.callTool({ name, arguments: args }); if (r.isError) throw new Error(JSON.stringify(r)); return performance.now() - s; };
    const many = async (f: () => Promise<number>) => { const v: number[] = []; for (let i = 0; i < n; i++) v.push(await f()); return med(v); };
    row['MCP run_command (pooled)'] = await many(() => call('run_command', { alias: 'web-1', command: 'true' }));
    row['5 hosts: MCP run_on_many (pooled)'] = await many(() => call('run_on_many', { aliases: FLEET, command: 'true' }));
    await mcp.close();
    rows.push(row);
  } finally { await down(stack); }
}));
rows.sort((a, b) => (a.rtt as number) - (b.rtt as number));
fs.writeFileSync(opt('out', '/dev/stdout'), `${JSON.stringify({ n, unit: 'ms, median', rows }, null, 2)}\n`);
console.table(rows);
