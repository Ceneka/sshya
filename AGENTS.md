# SSHya CLI - SSH Connection Manager

**Purpose**: CLI tool for managing SSH connections with aliases, interactive prompts, optional fzf selection, and an agent-friendly JSON + MCP interface.

## Core Features
- **Connection Management**: Add, remove, update, list, show SSH connections with custom aliases
- **Remote Execution**: Run non-interactive commands over a stored connection (`run`)
- **Import/Export**: JSON-based connection backup and restore (stdin/stdout supported)
- **Agent Interface**: Non-interactive flags, `--json`, meaningful exit codes, and `sshya mcp`
- **lazybackup link**: Optional pull-sync from a lazybackup instance, whose web UI is the source of truth for linked servers

## Architecture
- **Runtime**: Node.js >= 20 for the published CLI; Bun >= 1.2 for development, tests, and builds
- **Language**: TypeScript
- **Packaging**: `scripts/build.ts` runs `bun build --target node` with dependency bundling, minification, and code splitting; writes `dist/index.js` / `dist/s.js` plus hashed chunks, rewrites shebangs to `#!/usr/bin/env node`, and publishes with no runtime `dependencies` (third-party code ships inside `dist`)

## Key Components

### Database (`src/database.ts`)
- `Connection` interface with id, alias, user, host, key_path, port, remote_path, lastUsed, and optional `readonly`
- `upsertConnection()` for idempotent add-or-replace
- `getDbPath()` honors `SSHYA_DB` so tests and agents can use an isolated store
- Cache is keyed on file mtime/size so a long-running MCP server sees external edits. The cache stays valid after sshya's own writes (they re-stat the file), so `recordConnectionUsage` does not force a re-read per call
- `recordConnectionsUsage(aliases)` updates several aliases with one store write; `run_on_many` uses it instead of one write per host

### lazybackup link (`src/link/`)
- `config.ts`: `link.json` (0600) next to the store (`dirname(getDbPath())`) with url, token, Cloudflare Access service token, `ttlSeconds` (default 300), `keyMap` (default `/root/.ssh` → `~/.ssh`), `vaultKeys` (lazybackup stored-key id → local key path, set by `link key`), and `authorizeKeys` (default on); `SSHYA_LINK_URL`/`SSHYA_LINK_TOKEN`/`SSHYA_CF_ACCESS_CLIENT_ID`/`SSHYA_CF_ACCESS_CLIENT_SECRET`/`SSHYA_LINK_TTL`/`SSHYA_LINK_AUTHORIZE`/`SSHYA_LINK_BACKGROUND`/`SSHYA_LINK_AUTO` override it. `link-state.json` records `lastSyncAt`/`lastAttemptAt`/`lastError` and `authorizeFailures` (server id → `{at, error}`). `resolveLocalKeyPath()` maps a container key path to an existing local file (key map, as-is, then `~/.ssh/<basename>`)
- `lazybackup.ts`: `GET /api/servers` (+ `/api/ssh-keys` only when a server uses `sshKeyId`) with Bearer + `CF-Access-Client-*` headers and `redirect: 'manual'`; errors are `LinkFetchError` with `link_unreachable`, `link_unauthorized`, `link_access_blocked` (redirect/HTML login wall), or `link_bad_response`. Secrets are never fetched: lazybackup redacts passwords and key contents. `updateAuthorizedKey()` calls `POST`/`DELETE /api/servers/:id/authorize-key` and maps failures to `link_forbidden` (token lacks `authorize_keys`), `link_unsupported` (route missing, or an old lazybackup's read_only 403), or `link_authorize_failed` (5xx: lazybackup could not reach/update the server)
- `deviceKey.ts`: this machine's ed25519 key at `dirname(getDbPath())/keys/id_ed25519`, generated with `ssh-keygen` on first need (comment `sshya@<host>`, restricted to lazybackup's comment alphabet); `publicKeyFingerprint()` matches `ssh-keygen -lf`
- `sync.ts`: `planSync()` is pure. Match by `link.id`; alias = slugified name (duplicates get `-2`, ordered by id); adopt a local unlinked entry with the same alias and target; report a conflict for the same alias with another target; remove linked entries missing remotely; never touch unlinked entries. Key precedence: `vaultKeys[sshKeyId]` (if the file exists), then `systemKeyPath`/stored key path via `resolveLocalKeyPath()`; `key_path` follows the remote unless `link.localKey`. A key-auth server with no usable local key uses the device key when `link.deviceKey` equals its fingerprint; otherwise `planSync()` returns it in `pending`. `syncLink()` then (unless `authorizeKeys` is off) has lazybackup install the device key on pending servers (4 at a time; the first `link_forbidden`/`link_unsupported`/auth error stops further requests), re-plans with `authorizedIds`, reports `authorized`, and turns failures into `authorize_failed` warnings. `syncLink()` writes via `replaceConnections()` only when something changed. `autoSyncDue()` is the pure gate (disabled env, no config/TTL, TTL fresh, 60 s failure backoff); `autoSync()` uses it and never throws: 3 s timeout, `SSHYA_LINK_AUTO=0` disables it; it authorizes with `authorize: 'auto'` (10 s budget, skips servers that failed within the last 24 h — an explicit `sshya sync` still retries and clears the record on success)
- Background CLI sync (`background.ts`): once `link-state.json` has a `lastSyncAt`, a due refresh is spawned detached as `sshya __sync` (hidden command, not in `AUTO_SYNC_COMMANDS`) instead of blocking. The parent reads the cached store immediately; the child acquires `link-sync.lock` next to `link-state.json` with `wx` + pid/timestamp, runs the gated `autoSync()`, and always removes the lock. A lock younger than 60 s means another child is already syncing; older locks are stale and replaced. A store that has never synced still waits in the foreground (3 s) so the first run is not empty, and `SSHYA_LINK_BACKGROUND=0` forces the old foreground behavior. The parent passes its own entry path (`index.ts` or `dist/index.js`) because bundled code can live in a chunk; the child inherits the environment (`SSHYA_DB` etc.). Background mode prints nothing; failures are still recorded in `link-state.json`
- Auto-sync runs in the CLI `preAction` hook for commands that read connections (not `link *`) and in `s.ts` (background after the first sync), on MCP `list_connections` (fire-and-forget in-process after the first sync; awaited only when never synced), and on a 60 s unref'd timer in `runMcpServer()`. When an alias is missing and a link is configured, `resolveAliasForCommand()` (run/connect/show/print/test/copy) does one foreground `syncLink()` with a 3 s timeout and `authorize: 'off'`, then retries the lookup once; sync failures fall through to the original not-found error. MCP never spawns child processes
- `Connection.link = { source: 'lazybackup', id, name?, auth?, localKey?, deviceKey? }` (`deviceKey` is the fingerprint lazybackup installed). `updateConnection()` throws `LinkedConnectionError` (`errorKind: 'linked_connection'`) for alias/user/host/port changes; `removeConnection()` throws for linked entries. Changing `key_path` sets/clears `localKey`. CLI `remove`/`update`, `import` (skips), and MCP mutation tools surface it
- Commands: `link set [url] --token|--token-stdin --cf-client-id --cf-client-secret --ttl --[no-]authorize --no-sync` (same URL keeps token, CF secrets, key map, and `vaultKeys`), `link show`, `link key [id|name] [path] [--unset]` (lists stored keys with their servers, or maps one and syncs; always fetches `/api/ssh-keys`), `link revoke` (removes the device key from every server that has it and sets `authorizeKeys: false`), `link unset [--purge]` (default detaches linked entries into local ones), `sync`

### SSH argv (`src/helpers/ssh.ts`)
- Single source of truth for `-i`, `-p`, `-t`/`-tt`/`-T`, `BatchMode`, `ConnectTimeout`, keepalives, host-key policy, ControlMaster, and `cd <remote_path> && <command>`
- `buildSshArgs()` for non-interactive/agent use (`tty: true` emits `-tt`, which forces a pseudo-terminal even when stdin is not a terminal); `buildInteractiveSshArgs()` for a login shell keeps plain `-t`
- `resolveMcpHostKeyChecking()` is the MCP tri-state: `acceptNewHostKey: true` → `accept-new`, `false` → `strict`, omitted → `SSHYA_HOST_KEY_CHECKING` if set, otherwise `accept-new`
- `buildSshOptionArgs()` is shared with scp (which uses `-P` for the port)

### Connection pool (`src/helpers/control.ts`, `src/connection/pool.ts`)
- Deterministic `ControlPath` under `$XDG_RUNTIME_DIR/sshya-<uid>/pool` (falls back to the temp dir, 0700)
- `ControlMaster=auto` + `ControlPersist` (default 300s, `SSHYA_CONTROL_PERSIST`)
- Reuse is on for `run`/`test`/`copy`, off for `connect`; disabled with `SSHYA_REUSE=0` or `--no-reuse`
- `sshya pool list|close` inspects or drops masters with `ssh -O check|exit`

### Output and errors (`src/helpers/capture.ts`, `src/helpers/errors.ts`)
- `ByteCapture` caps each stream, counts bytes/lines, preserves UTF-8 boundaries, and emits a truncation marker. Modes: `head`, `tail`, and `headtail` (first ~N/2 + last ~N/2, tail kept in a fixed-size ring buffer, cuts preferred at newline boundaries)
- Defaults: 16 KiB per stream for the CLI/JSON (`SSHYA_MAX_OUTPUT` overrides); MCP passes 8 KiB stdout + 4 KiB stderr in `headtail` mode
- Results report `stdoutTruncated`/`stderrTruncated`; `truncation` (`head`|`tail`|`headtail`) is added only when something was actually cut
- `classifySshError()` maps stderr to `errorKind` plus an actionable `hint`; timeouts win over other patterns, and sudo failures split into `tty` (`tty: true` / `sudo -n`) and `sudo_password` (NOPASSWD / `sudo -n`)

### Commands (`index.ts` / `s.ts`)
- `add`/`remove`/`update`/`list`/`show`: Manage connections
- `run [alias] -- <command...>`: Non-interactive remote command, streams or captures output; `--max-output`, `--truncate head|tail|headtail`, `--tail` (deprecated alias for `--truncate tail`), `--no-reuse`, `--accept-new-host-key`
  - `--json` capture defaults to 16 KiB per stream in `headtail` mode; non-JSON runs stream stdout and are not truncated
  - Non-interactive runs (`--json` or non-TTY stdout) default to a 120 s timeout; `--timeout 0` disables it
  - In capture/JSON mode a non-TTY stdin is streamed to the remote command; `--no-stdin` or `</dev/null` forces it off
- Alias resolution is centralized in `resolveAliasForCommand()` (`src/helpers/selectAlias.ts`): exact matches always win, fuzzy matching only for interactive TTYs outside JSON mode, and failures return up to three suggestions
- `print [alias]`: Output an interactive SSH command string for scripting/fzf
- `import`/`export`: JSON file or stdin/stdout operations; import has `--strategy ask|skip|overwrite|error`
- `test [alias]`: Exits non-zero on failure and reports stderr/hint
- `pool [list|close]`: Inspect or close pooled SSH masters
- `doctor [--probe]`: Checks ssh/scp, keys, agent, DB, pool, and optionally every alias
- `fzf`: In-process fzf picker that connects to the selected alias
- `s`: Shortcut entrypoint that always runs `connect` (interactive picker or alias)
- `mcp`: Starts the stdio MCP server (`--aliases a,b`, `--read-only`, `--lock-store`, `--feedback`)
- `reports [list|show|open|export|clear]`: Review agent problem reports from `--feedback` (`src/connection/reports.ts`)
- `link set|show|unset` / `sync`: lazybackup link (see above)

### Output (`src/output.ts`)
- `jsonEnabled()` returns true for `--json` or `SSHYA_JSON=1`
- Human messages use chalk; JSON mode never mixes styling into the payload
- Errors go to stderr; machine-readable error objects are emitted in JSON mode

### Remote file tools (`src/mcp/fileTools.ts`)
- `registerFileTools(server, policy)` adds `read_remote_file`, `grep_remote`, and `stat_remote`; `replace_in_remote_file` is only registered outside read-only mode
- `read_remote_file` does one round trip: existence/directory/binary guards, `sed -n '$='` for `totalLines`, and `sed -n 'a,bp'` piped through `dd` so the transfer is byte-capped. Lines are numbered `${line}\t${text}` by default
- `replace_in_remote_file` reads the file with a `cksum` fingerprint plus GNU/BSD `stat` mode/uid/gid, counts non-overlapping `oldText` matches locally, and fails with `errorKind: 'match_count'` (plus actual count and matching line numbers) unless `expectedCount` matches. It uploads through stdin to `.<base>.sshya-tmp.<random>` in the same directory, verifies the byte count, restores mode/owner where possible, then `mv`s it into place. A changed `cksum` fails with `errorKind: 'conflict'`; files over 2 MiB are refused
- `grep_remote` runs `grep -rnE`/`-rnF` with an optional `--include` glob and returns compact `file:line:text` matches; a leading `./` is stripped
- `stat_remote` reports size/mode/mtime/type for up to 50 paths. It uses one `stat -c`/`stat -f` per path (three separate invocations were the dominant cost at 10+ paths), with missing paths reported as `type: "missing"`
- `buildAtomicWriteCommand()` builds the temp-file-plus-`mv` script used by both `replace_in_remote_file` and `write_remote_file` with `atomic: true`; mode/owner come from one `stat` and are copied from the existing file where the platform allows it
- Remote scripts must not rely on word splitting (`set -- $var`): the remote login shell can be zsh, which does not split unquoted expansions. Parse multi-field output with `${var%% *}` / `${var#* }`
- The binary guard reads the first 8 KiB with `od -An -v -tx1 -N 8192` (GNU, BSD, and BusyBox) instead of `dd | od`, saving a process per read

### MCP (`src/mcp/server.ts`, `src/mcp/policy.ts`, `src/mcp/fileTools.ts`)
- `createMcpServer(options?)` is reusable for tests; `runMcpServer()` starts stdio
- Tools: `list_connections`, `get_connection`, `add_connection`, `update_connection`, `remove_connection`, `test_connection`, `run_command`, `run_on_many`, `read_remote_file`, `replace_in_remote_file`, `grep_remote`, `stat_remote`, `write_remote_file`, `copy_file`, `print_ssh_command`, `import_connections`
- Resources: `sshya://connections` (JSON store) and `sshya://guide` (agent conventions, compact-response details, and the active policy)
- Responses are compact and minified: `ok()` uses `JSON.stringify` and `compactRunResult()` omits echoed input (`command`, `remoteCommand`, `target`, `cwd`), empty streams, zero counters, and false flags while always keeping `ok`, `exitCode`, and failure `errorKind`/`hint`. Timed-out results add `timedOut: true`, `remoteMayStillRun: true`, and a hint saying only local waiting stopped. `run_command`/`run_on_many` accept `verbose: true` for the full shape.
- Input schemas are `z.object(...).strict()` (`additionalProperties: false`): unknown keys fail with an InvalidParams error instead of silently applying defaults. `import_connections.connections[]` stays permissive so exported `id`/`lastUsed`/`link` fields are accepted. The deprecated MCP `tail` parameter was removed; use `truncate: 'tail'` (the CLI keeps `--tail`).
- `list_connections` and `sshya://connections` return only `alias`, `target` (`user@host[:port]`), and non-empty `keyPath`/`remotePath`/`readonly`/`linked`, sorted by `lastUsed` desc. `get_connection`/`print_ssh_command` keep the full detail and ssh argv. Mutations and link syncs send `notifications/resources/list_changed` and `notifications/resources/updated` for `sshya://connections`.
- `run_on_many` supports `only: 'all' | 'failures'`, `match` (regex; matching stdout lines only), and `stdin`/`tty`/`reuse` parity with `run_command`; duplicate aliases are deduplicated and reported as `summary.requested`/`summary.duplicates`; the summary `{total, succeeded, failed}` always covers every unique host. Failed hosts are never hidden by filters. With `match`, a truncated stdout that produced no match carries `matchMayHaveMissed: true`. Default concurrency is `min(8, hosts)` and `ConnectTimeout = min(10, max(1, ceil(timeoutMs/1000)))`.
- Errors are actionable: unknown aliases return `errorKind: 'alias_not_found'` plus up to three `suggestions`; a duplicate `add_connection` returns `already_exists`; sudo failures classify as `tty` (`tty: true` / `sudo -n`) or `sudo_password` (NOPASSWD / `sudo -n`). Every `failResult` carries an `errorKind`.
- MCP defaults: `acceptNewHostKey` omitted → `SSHYA_HOST_KEY_CHECKING` or TOFU, `reuse=true`, output capped at 8 KiB stdout + 4 KiB stderr (`headtail`), `cwd=true`. `run_command.maxOutputBytes` is capped at 1 MiB; `run_on_many` shares a 2 MiB aggregate budget (`min(requested, floor(2 MiB / hosts))` per host) so a reply stays below the SDK stdio buffer. Keep tool descriptions to one short sentence and param descriptions in `sshya://guide`; the default `tools/list` is a bit under 2.4k tokens (file-tool schemas dominate) and is enforced by a test.
- Guardrails: `--aliases`/`SSHYA_MCP_ALLOW` allowlist (simple `*`/`?` globs) makes alias-target tools refuse with `errorKind: 'alias_not_allowed'`, filters list/resource output, and constrains add/import. Presence matters: `--aliases ""` or `SSHYA_MCP_ALLOW=""` is an empty allowlist and denies every alias (never fail open). The allowlist filters aliases, not hosts: without `--lock-store`, add/update can point an allowed alias at another host.
- Guardrails: `--lock-store`/`SSHYA_MCP_LOCK_STORE=1` skips `add_connection`, `update_connection`, `remove_connection`, and `import_connections` while keeping remote execution and all file writes. Use it when the connection store must stay fixed but agents still deploy.
- Feedback (`src/mcp/feedback.ts`, `src/feedback/store.ts`): opt-in via `--feedback`/`SSHYA_MCP_FEEDBACK=1`; nothing changes when off. `instrumentToolCalls()` wraps `server.registerTool` before tools are registered and keeps the last 20 calls (tool, ms, reply bytes, `isError`/`errorKind`, `truncated`; never arguments or output). Replies at or above `SSHYA_MCP_LARGE_RESPONSE` (16 KiB) get an extra `sshya note` text item. `report_issue` appends a report to `reports.jsonl` (0600) next to the store; `sshya reports open` only builds a prefilled GitHub issue URL from `pkg.bugs.url`, so nothing leaves the machine without the user
- Guardrails: `--read-only`/`SSHYA_MCP_READ_ONLY=1` skips `add_connection`, `update_connection`, `remove_connection`, `import_connections`, `write_remote_file`, and `replace_in_remote_file`, and restricts `copy_file` to downloads. `run_command`/`run_on_many` stay because they are arbitrary remote execution, and the read-only file tools (`read_remote_file`, `grep_remote`, `stat_remote`) stay because they only read; read-only guards the sshya store against MCP mutations and the remote host against uploads, but `copy_file` downloads still write local files at the caller-chosen path
- Guardrails: `copy`/`copy_file` refuse local operands that scp would interpret as remote (`host:path`) or that start with `-` (`errorKind: 'invalid-path'`), so a read-only download cannot become an upload to another host
- Connections with `readonly: true` refuse `replace_in_remote_file`, `write_remote_file`, and `copy_file` uploads (`errorKind: 'connection_readonly'`); `run_command` is not restricted by the flag. The flag is sticky from MCP: `update_connection {readonly:false}`, `add_connection {overwrite:true, readonly:false}`, `import_connections` and `remove_connection` are refused with a hint to use the CLI
- The active policy is exposed in server instructions and `sshya://guide`
- Never call `process.exit` from a tool; return `{ ok, error }` with `isError` instead
- Never `console.log` in the MCP process (stdout is the protocol channel)

## Usage Patterns
1. **Direct**: `sshya add` → Interactive prompt flow (TTY only)
2. **Fast connect**: `s` or `sshya connect` → built-in fuzzy picker (no shell rc changes)
3. **Agent store**: `sshya add web root@host --port 22 --json` → one-shot, no prompts
4. **Agent execute**: `sshya run web --json -- uptime` → ok/stdout/stderr/exitCode/truncation/hint
5. **MCP**: configure `sshya mcp` as a stdio MCP server (`run_command`, `run_on_many`, `write_remote_file`, ...)
6. **Scripting**: `sshya print my-server` → Outputs `ssh -p 2222 -t -i ~/.ssh/key user@host`
7. **Bulk**: `cat conns.json | sshya import - --strategy overwrite --json`
8. **Diagnose**: `sshya doctor --probe --accept-new-host-key` → checks binaries, keys, agent, pool, and reachability

## Notable Implementation Details
- `package.json` bins: `sshya` → `dist/index.js`, `s` → `dist/s.js` (built artifacts; `index.ts` / `s.ts` are the Bun-run dev entrypoints). Ship the whole `dist/` directory: `build.ts` emits content-hashed chunks next to the entry files
- The published artifact bundles every runtime dependency and has empty `dependencies`; the libraries stay in `devDependencies` for building and tests. Interactive/MCP-only code should stay behind dynamic `import()` so splitting keeps it out of the eager `index.js` graph (the MCP SDK chunk is ~300 KiB and is only loaded by `sshya mcp`)
- Startup is part of the product for agent loops. Measure with `bun run bench:startup` (10 runs per case, median, isolated `SSHYA_DB` and a throwaway local sshd; nothing under `~/.sshya` or `~/.ssh` is touched)
- `index.ts` must not read `import.meta.main` directly: Bun's bundler rewrites it into a Bun-only `require` shim that throws under Node. It reads the property dynamically and falls back to comparing `argv[1]` with `import.meta.url`
- Runtime code must stay Node-compatible (no `Bun.*`, `bun:` imports, or `import.meta.dir`); run `bun run build` before `npm pack` / `npm publish`
- Startup path: `index.ts` registers commander commands only; every action dynamically imports its command module. Heavy modules stay dynamic at their use site too — `src/lib/prompts` (interactive prompts), `zod` (`src/schema.ts` `loadConnectionSchema`), and the MCP SDK (`createMcpServer`). Bun's bundler hoists *static* external imports into the single `dist/index.js` even when the local module is only reached through `await import()`, so new heavy deps must be imported dynamically inside functions to stay off `--version`/`list`/`run`
- `src/lib/color.ts`, `src/lib/fuzzy.ts`, and `src/lib/prompts.ts` replace chalk, fuse.js, and inquirer with dependency-free ports. Their `*.test.ts` files compare output against the original libraries (kept in `devDependencies` for that purpose only); keep them in parity when changing behavior, and never import the originals from app code
- Usage tracking via `lastUsed` timestamps
- Interactive commands guard on `process.stdin.isTTY`; no-TTY runs fail instead of hanging
- `run`/`test` default to `BatchMode=yes`, `-T`, and a connect timeout
- Timeout values are clamped to the `setTimeout` maximum (2^31-1 ms), and `run --timeout` rejects non-numeric/negative values instead of silently disabling the default
- Timeout exit code is `124`; otherwise SSH's exit code is passed through
- Interactive sessions always include `-t` (required for a proper pseudo-terminal); non-interactive `tty: true` uses `-tt` so it works with piped/ignored stdin
- Timeouts kill the whole ssh process group (including helpers) and resolve even if pipes stay open
- Output is captured through `ByteCapture`; JSON callers never get an unbounded stdout/stderr
- Import validates every entry with zod before writing; `--strategy error` refuses to write partially
- File writes are plain JSON at `~/.sshya/sshm.json` by default
- Typecheck with `bun run typecheck`, tests with `bun test`

This tool prioritizes developer experience with fast, keyboard-driven workflows while remaining predictable for automated agents and MCP clients.
