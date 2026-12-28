#!/usr/bin/env bun
/** Generates seeds, throwaway keys and the two images. Usage: bun build.ts <workdir> <sshya.tgz> */
import { $ } from 'bun';
import fs from 'node:fs';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { CHANGED_KEY, HOSTS, NEW_TOKEN, OLD_TOKEN, UNKNOWN_KEY } from './hosts';

const [work, tgz] = process.argv.slice(2);
if (!work || !tgz) throw new Error('usage: bun build.ts <workdir> <sshya.tgz>');
const ctx = path.join(work, 'ctx');
fs.rmSync(ctx, { recursive: true, force: true });
const put = (file: string, body: string) => {
  const full = path.join(ctx, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
};
let state = 42;
// mulberry32: seeds are identical on every build
const rnd = (n: number) => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
};
const hex = (n: number) => Array.from({ length: n }, () => rnd(16).toString(16)).join('');
const facts: Record<string, unknown> = {};

// keys
fs.mkdirSync(path.join(ctx, 'keys'), { recursive: true });
const keygen = (name: string) => $`ssh-keygen -q -t ed25519 -N "" -C ${name} -f ${path.join(ctx, 'keys', name)}`;
for (const k of new Set(HOSTS.map(h => h.key))) await keygen(k);
for (const h of HOSTS) await keygen(`host_${h.alias}`);
await keygen('stale');
const pub = (n: string) => fs.readFileSync(path.join(ctx, 'keys', `${n}.pub`), 'utf8').split(' ').slice(0, 2).join(' ');
const at = (h: (typeof HOSTS)[number]) => (h.port === 22 ? h.host : `[${h.host}]:${h.port}`);
put('home/known_hosts', HOSTS.filter(h => h.alias !== UNKNOWN_KEY)
  .map(h => `${at(h)} ${pub(h.alias === CHANGED_KEY ? 'stale' : `host_${h.alias}`)}\n`).join(''));

// connection knowledge, one form per arm
put('home/ssh_config', HOSTS.map(h =>
  `Host ${h.alias}\n  HostName ${h.host}\n  User ${h.user}\n  Port ${h.port}\n  IdentityFile ~/.ssh/${h.key}\n`).join('\n'));
put('home/sshm.json', JSON.stringify(HOSTS.map((h, i) => ({
  id: i + 1, alias: h.alias, user: h.user, host: h.host, port: String(h.port), key_path: `~/.ssh/${h.key}`,
})), null, 2));
put('home/common/infra/README.md', `# Infra notes

Everything is on the private network \`lab.internal\`. Keys live in \`~/.ssh\`.

- **Web tier** (web-1, web-2, web-3): n1, n2, n3. User \`deploy\`, key \`id_deploy\`. web-2 listens on 2222 because of the old bastion.
- **Staging API** (api-stg): n4, ssh port 22022, user \`ubuntu\`, key \`staging_ed25519\`.
- **Database** (db-1): n5, user \`dbadmin\` with \`db_key\`.
- **Queue worker** (worker-1): n6 port 2200, user \`runner\`, same key as the web tier.
- **Cache** (cache-1): n7, same access as the web tier.
- **Legacy** (legacy-1): n8, user \`ops\`, \`legacy_key\`.
`);
put('home/common/secrets/stg_api_token', `${NEW_TOKEN}\n`);

// release to deploy
for (let i = 0; i < 18; i++) put(`home/common/release/${['', 'lib/', 'public/css/'][i % 3]}file${i}.txt`, `file ${i} ${hex(200)}\n`);
put('home/common/release/VERSION', '2026.12.1\n');

// web tier
const versions: Record<string, string> = { 'web-1': '4.2.1', 'web-2': '4.1.9', 'web-3': '3.9.12', 'db-1': '4.10.0', 'worker-1': '4.2.0', 'cache-1': '4.2.0', 'api-stg': '4.2.0', 'legacy-1': '2.0.0' };
for (const [alias, v] of Object.entries(versions)) put(`seed/${alias}/agent/version`, `${v}\n`);
put('seed/web-1/app/VERSION', '2026.11.7-rc2\n');
const block = (loc: string, up: string) => `    location ${loc} {
        proxy_pass http://${up};
        proxy_set_header Host "$host";
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 30s;
    }
`;
const conf = `server {
    listen 80;
    server_name shop.example "~^(?<sub>.+)\\.shop\\.example$";

${block('/', 'storefront')}
${block('/api/', 'api_backend')}
${block('/admin/', 'admin_backend')}}
`;
put('seed/web-1/app/nginx/site.conf', conf);
const head = conf.indexOf('location /api/');
facts.conf = conf.slice(0, head) + conf.slice(head)
  .replace('X-Real-IP $remote_addr;\n', () => 'X-Real-IP $remote_addr;\n        proxy_set_header X-Request-Id "$request_id";\n')
  .replace('proxy_read_timeout 30s', 'proxy_read_timeout 120s');

// log hunt: 60k lines, decoy errors before the deploy and in other components
const comps = ['http', 'cart', 'search', 'payments', 'auth', 'mailer'];
const lines: string[] = [];
let first = ''; let count = 0; let deployed = false;
for (let i = 0; i < 60_000; i++) {
  const t = new Date(Date.UTC(2026, 10, 20) + i * 1400).toISOString();
  if (i === 1000 || i === 38_211) {
    lines.push(`${t} INFO  [deployer] release ${i === 1000 ? '2026.11.2' : '2026.11.3'} activated`);
    deployed = i !== 1000;
    continue;
  }
  const comp = comps[rnd(6)]!; const id = `req_${hex(12)}`; const r = rnd(1000);
  const quiet = deployed && !first && i < 38_900;
  if (r < 9 && !(comp === 'payments' && quiet)) {
    lines.push(`${t} ERROR [${comp}] request_id=${id} msg="upstream failure code=${500 + rnd(5)}" retry=${rnd(4)}`);
    if (deployed && comp === 'payments') { first ||= id; count++; }
  } else lines.push(`${t} ${r < 60 ? 'WARN ' : 'INFO '} [${comp}] request_id=${id} msg="handled ${comp === 'payments' ? 'ERROR budget check' : 'request'}" dur=${rnd(900)}ms path=/${comp}/${hex(6)}`);
}
put('seed/web-2/app/logs/app.log', lines.join('\n') + '\n');
facts.log = { request_id: first, count };

// deploy target
for (const r of ['2026.10.1', '2026.10.4', '2026.11.2', '2026.11.3']) put(`seed/web-2/app/releases/${r}/VERSION`, `${r}\n`);
fs.symlinkSync('releases/2026.11.3', path.join(ctx, 'seed/web-2/app/current'));
put('seed/web-2/app/bin/migrate.sh', `#!/bin/bash
# usage: migrate.sh <release-version>
[ $# -eq 1 ] || { echo "usage: migrate.sh <release-version>" >&2; exit 64; }
[ -f /srv/app/releases/$1/VERSION ] || { echo "release $1 not uploaded" >&2; exit 1; }
sleep 2; echo "migrate $1" >> /srv/app/deploy.log; echo "migrated to $1"
`);
put('seed/web-2/app/bin/restart.sh', `#!/bin/bash
v=$(cat /srv/app/current/VERSION) || exit 1
echo "restart $v" >> /srv/app/deploy.log; echo $v > /srv/app/running; echo "restarted $v"
`);
put('seed/web-2/app/bin/health.sh', `#!/bin/bash
[ "$(cat /srv/app/running 2>/dev/null)" = "$(cat /srv/app/current/VERSION)" ] && echo ok || { echo "unhealthy: running $(cat /srv/app/running 2>/dev/null)"; exit 1; }
`);

// staging api
put('seed/api-stg/api/.env', `NODE_ENV=staging\nAPI_URL=https://api.stg.example/v1?x=1&y=2\nAPI_TOKEN=${OLD_TOKEN}\nAPI_TOKEN_TTL=3600\nLOG_LEVEL=info\n`);
let c500 = 0;
put('seed/api-stg/api/access.log', Array.from({ length: 9000 }, () => {
  const s = [200, 200, 200, 200, 304, 404, 500, 502][rnd(8)]!; if (s === 500) c500++;
  return `10.0.${rnd(9)}.${rnd(250)} "GET /v1/items/${rnd(700)} HTTP/1.1" ${s} ${rnd(4000)} ${rnd(900)}ms`;
}).join('\n') + '\n');
facts.c500 = c500;

// database
fs.mkdirSync(path.join(ctx, 'seed/db-1/db'), { recursive: true });
const db = new Database(path.join(ctx, 'seed/db-1/db/shop.db'));
db.run('create table orders (id integer primary key, customer text, total real, meta text)');
const names = ["O'Brien", 'OBrien', "O'Neil", 'Garcia', 'Smith'];
let n = 0; let cents = 0;
const ins = db.prepare('insert into orders (customer,total,meta) values (?,?,?)');
db.transaction(() => { for (let i = 0; i < 4000; i++) {
  const c = names[rnd(5)]!; const t = rnd(30000); const ch = ['web', 'store', 'phone'][rnd(3)]!;
  ins.run(c, t / 100, JSON.stringify({ channel: ch, coupon: rnd(2) ? 'X"10' : null }));
  if (c === "O'Brien" && ch === 'web' && t > 10000) { n++; cents += t; }
} })();
db.close();
facts.db = { count: n, sum: cents / 100 };

// worker + legacy
put('seed/worker-1/worker/bin/worker.sh', `#!/bin/bash
# Processes the queue forever, one line per job on stdout.
i=0; while true; do i=$((i+1)); echo "$(date -Is) processed job $i"; sleep 1; done
`);
put('seed/legacy-1/legacy/status', 'license-expired-7731\n');
put('../facts.json', JSON.stringify(facts, null, 2));

for (const f of ['server-entry.sh', 'server-reset.sh', 'client-entry.sh']) fs.copyFileSync(path.join(import.meta.dir, 'docker', f), path.join(ctx, f));
fs.copyFileSync(tgz, path.join(ctx, 'sshya.tgz'));
await Promise.all(['server', 'client'].map(x =>
  $`docker build -q -t sshya-bench-${x} -f ${path.join(import.meta.dir, 'docker', `${x}.Dockerfile`)} ${ctx}`));
console.log(facts);
