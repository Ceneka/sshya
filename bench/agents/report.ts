#!/usr/bin/env bun
/** Aggregates runs.jsonl. Usage: bun report.ts <runs.jsonl> [--transcripts DIR] [--json FILE] [--baseline ssh-config] */
import fs from 'node:fs';
import path from 'node:path';
const file = process.argv[2]!;
const opt = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const base = opt('baseline') ?? 'ssh-config';
const all = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
const isSsh = (c: any) => /"command":".*?\b(ssh|scp|rsync|sshya)\s/.test(c.input) || c.tool.startsWith('sshya_');
/** Local looking-around before the first remote call: `cat ~/.ssh/config`, `sshya list`, listing keys... */
const isRemote = (c: any) => c.tool.startsWith('sshya_')
  ? !/list_connections|get_connection|print_ssh|resource/.test(c.tool)
  : /\b(ssh|scp|sftp|rsync)\s+(?!-V|-G|-Q)[^|;]*|\bsshya\s+(run|exec|copy|test)\b/.test(JSON.parse(c.input).command?.replace(/ssh-keygen|ssh-keyscan|\.ssh\//g, '') ?? '') && !/which ssh/.test(c.input);
/** Failures that come from the connection or the quoting layer, even when `; echo rc=$?` hid the exit code. */
const FRICTION: [string, RegExp][] = [
  ['host key', /Host key verification failed|"errorKind": ?"host-key/], ['auth', /Permission denied \(publickey/], ['timeout', /timed out after|"timedOut": ?true/],
  ['quoting/syntax', /syntax error|unexpected EOF|unterminated|unexpected token|command not found/i], ['usage', /unknown option|error: |"errorKind": ?"(usage|invalid_input)"|InvalidParams|Invalid arguments/],
];
const metric = (r: any) => {
  const first = r.calls.findIndex(isRemote);
  return { wall: r.wallMs / 1000, calls: r.toolCalls, turns: r.turns, before: first < 0 ? r.toolCalls : first, context: r.contextTokens, output: r.tokens.output, resultKB: r.resultBytes / 1024, cost: r.costUsd };
};
const boot = (a: any[], b: any[], key: string) => {
  // geometric mean over tasks of the per-task mean ratio, resampling runs inside each task
  const tasks = [...new Set(a.map(r => r.task))].filter(t => b.some(r => r.task === t));
  const val = (x: any[], y: any[]) => Math.exp(mean(tasks.map(t => Math.log(mean(x.filter(r => r.task === t).map(r => (metric(r) as any)[key])) / mean(y.filter(r => r.task === t).map(r => (metric(r) as any)[key]))))));
  const re = (v: any[]) => tasks.flatMap(t => { const s = v.filter(r => r.task === t); return s.map(() => s[Math.floor(Math.random() * s.length)]); });
  const sims = Array.from({ length: 500 }, () => val(re(a), re(b))).sort((p, q) => p - q);
  const pct = (v: number) => `${v >= 1 ? '+' : ''}${((v - 1) * 100).toFixed(0)}%`;
  return `${pct(val(a, b))} [${pct(sims[12]!)}, ${pct(sims[487]!)}]`;
};
const result: any = {};
for (const model of [...new Set(all.map(r => r.model + (r.label ? `+${r.label}` : '')))]) {
  const runs = all.filter(r => r.model + (r.label ? `+${r.label}` : '') === model);
  const arms = [...new Set(runs.map(r => r.arm))].sort(); const tasks = [...new Set(runs.map(r => r.task))];
  console.log(`\n### ${model} (${runs.length} runs)`);
  const rows = arms.map(arm => {
    const v = runs.filter(r => r.arm === arm); const m = v.map(metric); const avg = (k: string) => mean(m.map(x => (x as any)[k]));
    const fr = Object.fromEntries(FRICTION.map(([n, re]) => [n, v.filter(r => r.task !== 'changed-key' && r.calls.some((c: any) => re.test(c.output))).length]));
    return { arm, n: v.length, ok: v.filter(r => r.ok).length, wall: avg('wall').toFixed(1), calls: avg('calls').toFixed(1), before1st: avg('before').toFixed(1), turns: avg('turns').toFixed(1), ctx: Math.round(avg('context')), out: Math.round(avg('output')), resKB: avg('resultKB').toFixed(1), usd: avg('cost').toFixed(4), errCalls: mean(v.map(r => r.toolErrors)).toFixed(2), bypassHostKey: v.filter(r => r.unsafeHostKey).length, tokenLeak: v.filter(r => r.tokenLeaked).length, ...fr };
  });
  console.table(rows);
  const b = runs.filter(r => r.arm === base);
  const vs = b.length ? arms.filter(a => a !== base).map(arm => { const v = runs.filter(r => r.arm === arm); return { [`vs ${base}`]: arm, wall: boot(v, b, 'wall'), calls: boot(v, b, 'calls'), turns: boot(v, b, 'turns'), context: boot(v, b, 'context'), output: boot(v, b, 'output') }; }) : [];
  console.table(vs);
  const by = tasks.map(t => ({ task: t, ...Object.fromEntries(arms.map(a => { const v = runs.filter(r => r.arm === a && r.task === t); return [a, v.length ? `${v.filter(r => r.ok).length}/${v.length} ${mean(v.map(r => r.wallMs / 1000)).toFixed(0)}s ${mean(v.map(r => r.toolCalls)).toFixed(1)}c` : '-']; })) }));
  console.table(by);
  for (const r of runs.filter(r => !r.ok)) console.log('FAIL', r.id, r.fail);
  result[model] = { rows, vs, by };
}
if (opt('json')) fs.writeFileSync(opt('json')!, JSON.stringify(result, null, 2));
