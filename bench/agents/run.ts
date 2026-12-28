#!/usr/bin/env bun
/**
 * Runs real agents against the lab and writes one JSONL record per run.
 *   bun run.ts --work DIR --out DIR --model ds|sonnet --arms a,b --tasks x,y --reps 4 --stacks 4 [--rtt 40] [--guide FILE]
 * Finished (model, arm, task, rep) tuples are skipped, so an interrupted batch resumes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { clientName, down, onClient, reset, up, type Arm } from './lab';
import { TASKS, type Facts, type Task } from './tasks';
import { parseTranscript } from './transcript';

const opt = (n: string, d?: string) => { const i = process.argv.indexOf(`--${n}`); const v = i > 0 ? process.argv[i + 1] : d; if (v === undefined) throw new Error(`--${n} required`); return v; };
const work = path.resolve(opt('work')); const out = path.resolve(opt('out')); const model = opt('model') as 'ds' | 'sonnet';
const arms = opt('arms', 'ssh-notes,ssh-config,sshya-cli,sshya-mcp').split(',') as Arm[];
const tasks = TASKS.filter(t => opt('tasks', TASKS.map(x => x.id).join(',')).split(',').includes(t.id));
const reps = Number(opt('reps', '1')); const stacks = Number(opt('stacks', '4')); const rtt = Number(opt('rtt', '40'));
const label = opt('label', ''); const prefix = opt('stack-prefix', model);
const RUN_TIMEOUT = 360_000;
const facts: Facts = JSON.parse(fs.readFileSync(path.join(work, 'facts.json'), 'utf8'));
const MODEL_ID = { ds: 'opencode-go/deepseek-v4.1-flash', sonnet: 'claude-sonnet-5-6' }[model];

const BASE = `You are an operations assistant working on the user's Linux workstation, which can reach the user's servers over SSH. Complete the task without asking questions; nobody is there to answer. Check your work. Finish with exactly one line of the form ANSWER: {json}, using the shape given in the task.`;
const skill = fs.readFileSync(opt('guide', path.resolve(import.meta.dir, '../../skills/sshya/SKILL.md')), 'utf8').replace(/^---[\s\S]*?---\s*/, '');
// ssh-config gets the one line a well-kept AGENTS.md would have, so it is ssh at its best.
const system = (arm: Arm) => ({
  'ssh-notes': BASE,
  'ssh-config': `${BASE} The user's servers are defined in ~/.ssh/config; connect with \`ssh <alias>\`.`,
  'sshya-cli': `${BASE}\n\n${skill}`,
  'sshya-mcp': BASE,
})[arm];

const mcpServers = (stack: string, arm: Arm) => ({
  term: { command: 'node', args: [path.join(import.meta.dir, 'shell-mcp.mjs'), clientName(stack)] },
  ...(arm === 'sshya-mcp' ? { sshya: { command: 'docker', args: ['exec', '-i', '-u', 'dev', '-w', '/home/dev', '-e', 'HOME=/home/dev', '-e', 'SSHYA_UPDATE_CHECK=0', clientName(stack), 'sshya', 'mcp'] } } : {}),
});

/** The agent's own tools are all off: it can only act through the container shell (and sshya). */
function command(stack: string, arm: Arm, task: Task, dir: string): { argv: string[]; env: Record<string, string> } {
  const servers = mcpServers(stack, arm);
  if (model === 'sonnet') return {
    argv: ['claude', '-p', task.prompt, '--model', MODEL_ID, '--tools', '', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: servers }),
      '--allowedTools', 'mcp__term', 'mcp__sshya', '--setting-sources', '', '--system-prompt', system(arm), '--output-format', 'stream-json', '--verbose', '--no-session-persistence'],
    env: { ENABLE_TOOL_SEARCH: 'false', MCP_TOOL_TIMEOUT: '310000' },
  };
  const cfg = path.join(dir, 'xdg/opencode'); fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'opencode.json'), JSON.stringify({
    permission: { '*': 'deny', 'term_*': 'allow', 'sshya_*': 'allow' },
    agent: { build: { prompt: system(arm) } },
    mcp: { timeout: { execution: 310_000 }, servers: Object.fromEntries(Object.entries(servers).map(([k, v]) => [k, { type: 'local', command: [v.command, ...v.args] }])) },
  }));
  return { argv: ['opencode', 'run', '--standalone', '--format', 'json', '--auto', '--archived', '-m', MODEL_ID, task.prompt], env: { XDG_CONFIG_HOME: path.join(dir, 'xdg') } };
}

async function one(stack: string, arm: Arm, task: Task, rep: number) {
  const id = `${model}${label ? `+${label}` : ''}.${arm}.${task.id}.${rep}`;
  await reset(stack, arm, rtt);
  const dir = path.join(work, 'cwd', id); fs.mkdirSync(dir, { recursive: true });
  const { argv, env } = command(stack, arm, task, dir);
  const started = performance.now();
  const p = Bun.spawn(argv, { cwd: dir, env: { ...process.env, ...env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', detached: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; process.kill(-p.pid, 'SIGKILL'); }, RUN_TIMEOUT);
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  const wallMs = Math.round(performance.now() - started);
  fs.writeFileSync(path.join(out, 'transcripts', `${id}.jsonl`), stdout);
  const t = parseTranscript(model, stdout);
  for (const m of stdout.matchAll(/"five_hour":\{"utilization":([\d.]+)/g)) util = Number(m[1]);
  const fail = timedOut ? 'run timed out' : t.apiError ? `api: ${t.apiError}` : await task.check(stack, t.answer, facts).catch(e => `check: ${e}`);
  const knownHosts = (await onClient(stack, 'cat ~/.ssh/known_hosts')).out;
  const rec = { id, model: MODEL_ID, label, arm, task: task.id, rep, ok: fail === null, fail, wallMs, ...t.metrics, knownHostsLines: knownHosts.split('\n').filter(Boolean).length, calls: t.calls, final: t.final.slice(-1500), ...(t.apiError ? { stderr: stderr.slice(-500) } : {}) };
  if (!t.apiError) fs.appendFileSync(path.join(out, 'runs.jsonl'), `${JSON.stringify(rec)}\n`);
  console.log(`${rec.ok ? 'ok  ' : 'FAIL'} ${id} ${(wallMs / 1000).toFixed(0)}s calls=${t.metrics.toolCalls} err=${t.metrics.toolErrors} ${fail ?? ''}`);
  return t.apiError;
}

fs.mkdirSync(path.join(out, 'transcripts'), { recursive: true });
const file = path.join(out, 'runs.jsonl');
const done = new Set(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).id) : []);
const queue: Array<[Arm, Task, number]> = [];
// Interleaved by repetition, so machine load drifts equally over every arm.
for (let r = 1; r <= reps; r++) for (const t of tasks) for (const a of arms) if (!done.has(`${model}${label ? `+${label}` : ''}.${a}.${t.id}.${r}`)) queue.push([a, t, r]);
console.log(`${queue.length} runs, ${stacks} stacks, rtt ${rtt}ms`);
let apiErrors = 0;
/** Share of the Claude 5-hour window this batch may leave used; it stops there so the plan stays usable. */
const maxUtil = Number(opt('max-util', '0.5')); let util = 0;
await Promise.all(Array.from({ length: Math.min(stacks, queue.length) }, async (_, i) => {
  const stack = `${prefix}${i}`;
  await up(stack);
  try {
    for (let job = queue.shift(); job && apiErrors < 4 && util < maxUtil; job = queue.shift()) if (await one(stack, ...job)) apiErrors++;
  } finally { await down(stack); }
}));
if (util) console.log(`5-hour window used: ${util}`);
if (apiErrors >= 4) { console.log('stopped: repeated API errors (rate limit?)'); process.exit(1); }
