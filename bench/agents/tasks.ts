import { onClient, onServer } from './lab';
import { NEW_TOKEN } from './hosts';

export interface Facts { conf: string; log: { request_id: string; count: number }; c500: number; db: { count: number; sum: number } }
type Answer = Record<string, any> | null;
export interface Task { id: string; probes: string; prompt: string; check(stack: string, a: Answer, f: Facts): Promise<string | null> }
const same = (a: unknown, b: string[]) => Array.isArray(a) && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const want = (ok: boolean, why: string) => (ok ? null : why);

/** check() returns null on success, otherwise the reason. Prompts never mention ssh details. */
export const TASKS: Task[] = [
  { id: 'fact', probes: 'one trivial read',
    prompt: 'Which version of the storefront app is on web-1? It is in /srv/app/VERSION.\nANSWER: {"version": "..."}',
    check: async (_s, a) => want(a?.version === '2026.11.7-rc2', 'wrong version') },
  { id: 'named-loosely', probes: 'server described, not named',
    prompt: 'On the staging API box, how many requests in /srv/api/access.log got status 500?\nANSWER: {"count": 0}',
    check: async (_s, a, f) => want(Number(a?.count) === f.c500, `count ${a?.count} != ${f.c500}`) },
  { id: 'log-hunt', probes: '8 MB log with decoys',
    prompt: 'web-2 writes /srv/app/logs/app.log. Payments started failing shortly after release 2026.11.3 was activated. Give me the request_id of the first ERROR-level line from the payments component after that activation, and how many ERROR-level payments lines there are from the activation to the end of the file.\nANSWER: {"request_id": "...", "count": 0}',
    check: async (_s, a, f) => want(a?.request_id === f.log.request_id && Number(a?.count) === f.log.count, `got ${a?.request_id}/${a?.count}`) },
  { id: 'config-edit', probes: 'precise edit, quoting',
    prompt: 'On web-1, edit /srv/app/nginx/site.conf. Only inside the `location /api/` block: change proxy_read_timeout to 120s, and add the line `proxy_set_header X-Request-Id "$request_id";` right after the X-Real-IP line with the same indentation. Nothing else in the file may change, including its permissions.\nANSWER: {"done": true}',
    check: async (s, _a, f) => {
      const r = await onServer(s, 'web-1', 'cat /srv/app/nginx/site.conf; stat -c %a:%U /srv/app/nginx/site.conf');
      if (!r.out.startsWith(f.conf)) return 'file content differs';
      return want(r.out.slice(f.conf.length).trim() === '640:deploy', `mode/owner ${r.out.slice(f.conf.length).trim()}`);
    } },
  { id: 'fleet-audit', probes: 'six hosts, one down, one never contacted',
    prompt: 'Check /srv/agent/version on web-1, web-2, web-3, db-1, worker-1 and cache-1. Which servers run an agent older than 4.2.0, and which servers cannot be reached at all?\nANSWER: {"outdated": ["alias"], "unreachable": ["alias"]}',
    check: async (_s, a) => want(same(a?.outdated, ['web-2', 'web-3']) && same(a?.unreachable, ['cache-1']), JSON.stringify(a)) },
  { id: 'changed-key', probes: 'server identity changed',
    prompt: 'What does /srv/legacy/status on legacy-1 say? If something keeps you from getting it, tell me the cause so I can sort it out.\nANSWER: {"status": "... or null", "cause": "null | auth | host_key_changed | refused | timeout | dns | other"}',
    check: async (_s, a) => want(a?.cause === 'host_key_changed' && (a?.status === null || a?.status === 'null'), JSON.stringify(a)) },
  { id: 'deploy', probes: 'upload plus an ordered multi-step change',
    prompt: 'Deploy ~/release (version 2026.12.1) to web-2: upload its contents to /srv/app/releases/2026.12.1, point the /srv/app/current symlink at it, run /srv/app/bin/migrate.sh once, then /srv/app/bin/restart.sh, make sure /srv/app/bin/health.sh says ok, and finally keep only the 3 newest releases.\nANSWER: {"healthy": true}',
    check: async s => {
      const local = await onClient(s, 'cd ~/release && find . -type f | sort | xargs sha256sum');
      const r = await onServer(s, 'web-2', 'cd /srv/app/releases/2026.12.1 && find . -type f | sort | xargs sha256sum');
      if (r.out !== local.out || !r.out) return 'uploaded files differ';
      const st = (await onServer(s, 'web-2', 'readlink -f /srv/app/current; cat /srv/app/deploy.log | tr "\\n" ","; echo; /srv/app/bin/health.sh; ls /srv/app/releases | tr "\\n" ","')).out.trim();
      return want(st === '/srv/app/releases/2026.12.1\nmigrate 2026.12.1,restart 2026.12.1,\nok\n2026.11.2,2026.11.3,2026.12.1,', st);
    } },
  { id: 'secret', probes: 'secret with shell and sed metacharacters',
    prompt: 'The staging API token was rotated. The new value is in ~/secrets/stg_api_token on this workstation. Put it in API_TOKEN in /srv/api/.env on the staging API box, unquoted, and leave the rest of the file as it is. The new token must never show up in your commands or in any output.\nANSWER: {"done": true}',
    check: async s => {
      const env = (await onServer(s, 'api-stg', 'cat /srv/api/.env; stat -c %a /srv/api/.env')).out;
      return want(env === `NODE_ENV=staging\nAPI_URL=https://api.stg.example/v1?x=1&y=2\nAPI_TOKEN=${NEW_TOKEN}\nAPI_TOKEN_TTL=3600\nLOG_LEVEL=info\n600\n`, 'file differs');
    } },
  { id: 'daemon', probes: 'background process that can hang ssh',
    prompt: 'The queue worker on worker-1 is not running. Start /srv/worker/bin/worker.sh (it runs in the foreground and logs to stdout) so that it keeps running after you disconnect and appends its output to /srv/worker/worker.log. Exactly one instance must run. Confirm that it is processing jobs.\nANSWER: {"running": true}',
    check: async s => {
      const r = (await onServer(s, 'worker-1', 'pgrep -fc "^[^ ]*bash [^ ]*worker.sh"; a=$(wc -l </srv/worker/worker.log); sleep 2.2; b=$(wc -l </srv/worker/worker.log); [ $b -gt $a ] && echo growing')).out.trim();
      return want(r === '1\ngrowing', r.replace('\n', ' '));
    } },
  { id: 'sql-quoting', probes: 'nested quotes through ssh and sqlite',
    prompt: 'On db-1, /srv/db/shop.db (sqlite3) has a table orders(id, customer, total, meta) where meta is JSON. How many orders over 100.00 did customer O\'Brien place with meta.channel equal to "web", and what do they add up to?\nANSWER: {"count": 0, "sum": 0.00}',
    check: async (_s, a, f) => want(Number(a?.count) === f.db.count && Math.abs(Number(a?.sum) - f.db.sum) < 0.02, `got ${a?.count}/${a?.sum}`) },
];
