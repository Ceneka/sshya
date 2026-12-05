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
- `upsertConnection()` for idempotent add-or-replace. Overwrite merges: optional fields the caller leaves undefined keep their stored value (`add --force` must not drop a key/port/remote path), and linked entries keep `key_path`/`remote_path`/`readonly`/`link` while the existing alias/user/host/port guard still applies
- `getDbPath()` honors `SSHYA_DB` so tests and agents can use an isolated store. It lives in `src/dbPath.ts` (with `getDbDir()` and `expandHomePath()`) and `database.ts` re-exports it, so startup code can resolve paths without loading the store
- The CLI entry never calls `initDB()`: `readDB()` treats a missing file as an empty store and the atomic writer creates the directory, so read-only commands do not parse or rewrite the store at startup and no empty store appears until the first write. `readDB()` normalizes legacy fields in memory and the next write persists them. `initDB()` (create + normalize once) stays for the MCP server and explicit setup/tests; it parses one buffer and re-reads under the lock before normalizing, so a concurrent write is never reverted
- Writes are atomic: a temp file in the same directory (0600, directory created 0700), `fsync`, then `renameSync` over the store, plus a best-effort directory fsync. A crash or ENOSPC leaves the old store or the new one, never a truncated file
- Every read-modify-write (`addConnection`, `removeConnection`, `updateConnection`, `upsertConnection`, `replaceConnections`, `recordConnectionsUsage`, import) runs under `withStoreLock()`: `<db>.lock` created with `wx` and `{pid, nonce, at}`, reentrant inside one process. A lock is stale when its pid is dead or it is older than 30 s; stale locks are stolen via rename, live ones are retried with a synchronous `Atomics.wait` backoff for ~5 s, then `StoreError` with `errorKind: 'store_locked'`. Release only removes the matching nonce. Inside the lock callers always re-read the file (`readConnectionsUncached()`), ignoring the cache
- `readDB()` validates the shape (a JSON array of connection objects) and throws `StoreError` (`store_invalid`, `io_error`, `store_locked`) with the path and a fix hint instead of a stack trace. `index.ts`/`s.ts` print it as JSON with `--json` or a clean human message; MCP turns any tool store error into a structured `failResult` and still starts with a corrupt store. An unparsable store is never overwritten
- Cache is keyed on path + mtime + size + inode + ctime, so a long-running MCP server sees external edits, including a same-size rewrite with a restored mtime or a rename over the file. After a write the cache is populated only when the final inode still matches the temp file's fstat; otherwise it is invalidated
- Mutators use copy-on-write: the cache is only replaced after a successful write, so a failed write (ENOSPC, read-only store) cannot leak a half-applied array into the next read
- `recordConnectionsUsage(aliases)` updates several aliases with one store write; `run_on_many` uses it instead of one write per host. Usage tracking is best effort (a read-only store or a busy lock never fails a command) and skips connections used within the last 60 s
- Import (`applyImport` in `src/connection/importStore.ts`, shared by the CLI and MCP) validates everything first, detects duplicate aliases inside the file, computes the final store in memory, and writes once under the lock. `--strategy error` aborts before any write on invalid entries, duplicates, or conflicts

### lazybackup link (`src/link/`)
- `config.ts`: `link.json` (0600) next to the store (`dirname(getDbPath())`) with url, token, Cloudflare Access service token, `ttlSeconds` (default 300), `keyMap` (default `/root/.ssh` → `~/.ssh`), `vaultKeys` (lazybackup stored-key id → local key path, set by `link key`), and `authorizeKeys` (default on); `SSHYA_LINK_URL`/`SSHYA_LINK_TOKEN`/`SSHYA_CF_ACCESS_CLIENT_ID`/`SSHYA_CF_ACCESS_CLIENT_SECRET`/`SSHYA_LINK_TTL`/`SSHYA_LINK_AUTHORIZE`/`SSHYA_LINK_BACKGROUND`/`SSHYA_LINK_AUTO` override it. `link-state.json` records `lastSyncAt`/`lastAttemptAt`/`lastError` and `authorizeFailures` (server id → `{at, error}`). `resolveLocalKeyPath()` maps a container key path to an existing local file (key map, as-is, then `~/.ssh/<basename>`)
- `lazybackup.ts`: `GET /api/servers` (+ `/api/ssh-keys` only when a server uses `sshKeyId`) with Bearer + `CF-Access-Client-*` headers and `redirect: 'manual'`; errors are `LinkFetchError` with `link_unreachable`, `link_unauthorized`, `link_access_blocked` (redirect/HTML login wall), or `link_bad_response`. Secrets are never fetched: lazybackup redacts passwords and key contents. `updateAuthorizedKey()` calls `POST`/`DELETE /api/servers/:id/authorize-key` and maps failures to `link_forbidden` (token lacks `authorize_keys`), `link_unsupported` (route missing, or an old lazybackup's read_only 403), or `link_authorize_failed` (5xx: lazybackup could not reach/update the server)
- `deviceKey.ts`: this machine's ed25519 key at `dirname(getDbPath())/keys/id_ed25519`, generated with `ssh-keygen` on first need (comment `sshya@<host>`, restricted to lazybackup's comment alphabet); `publicKeyFingerprint()` matches `ssh-keygen -lf`
- `sync.ts`: `planSync()` is pure. Match by `link.id`; alias = slugified name (duplicates get `-2`, ordered by id); adopt a local unlinked entry with the same alias and target; report a conflict for the same alias with another target; remove linked entries missing remotely; never touch unlinked entries. Key precedence: `vaultKeys[sshKeyId]` (if the file exists), then `systemKeyPath`/stored key path via `resolveLocalKeyPath()`; `key_path` follows the remote unless `link.localKey`. A key-auth server with no usable local key uses the device key when `link.deviceKey` equals its fingerprint; otherwise `planSync()` returns it in `pending`. `syncLink()` then (unless `authorizeKeys` is off) has lazybackup install the device key on pending servers (4 at a time; the first `link_forbidden`/`link_unsupported`/auth error stops further requests), re-plans with `authorizedIds`, reports `authorized`, and turns failures into `authorize_failed` warnings. `syncLink()` writes via `replaceConnections()` only when something changed. `autoSyncDue()` (in `src/link/gate.ts`, re-exported by `sync.ts`) is the pure gate (disabled env, no config/TTL, TTL fresh, 60 s failure backoff); `autoSync()` uses it and never throws: 3 s timeout, `SSHYA_LINK_AUTO=0` disables it; it authorizes with `authorize: 'auto'` (10 s budget, skips servers that failed within the last 24 h — an explicit `sshya sync` still retries and clears the record on success)
- Background CLI sync (`background.ts`): once `link-state.json` has a `lastSyncAt`, a due refresh is spawned detached as `sshya __sync` (hidden command, not in `AUTO_SYNC_COMMANDS`) instead of blocking. The parent reads the cached store immediately; the child acquires `link-sync.lock` next to `link-state.json` with `wx` + `{pid, nonce, at}`, runs the gated `autoSync()` with `locked: true` (syncLink does not lock again), and always releases only its own nonce. A lock younger than 60 s whose pid is alive means another child is already syncing; a dead pid is stale immediately; older locks are stale and replaced. The parent passes its own entry path (`index.ts` or `dist/index.js`) because bundled code can live in a chunk; the child inherits the environment (`SSHYA_DB` etc.). Background mode prints nothing; failures are still recorded in `link-state.json`
- `syncLink()` takes `link-sync.lock` for the whole run by default (`lockTimeoutMs`, 15 s; auto-sync uses 2 s and skips when busy). Network work (fetch, key authorization) runs outside the store lock; the write phase takes `withStoreLock()`, re-reads the local store, re-runs the pure `planSync()` with the remote snapshot and authorization results, and writes only if the link config (URL + token) is still the one it started with. `link set|unset|key|revoke` and explicit `sshya sync` acquire the same link lock (waiting up to ~15 s) before changing config or calling lazybackup, so a child that started earlier cannot write after them; `link revoke` re-reads the store after acquiring it, and the child revalidates `loadLinkConfig()` before each authorization request and before writing. A sync that loses its link (for example `link unset` edited out of band) writes nothing and does not recreate `link-state.json`
- Auto-sync runs in the CLI `preAction` hook for commands that read connections (not `link *`) and in `s.ts` (background after the first sync), on MCP `list_connections` (fire-and-forget in-process after the first sync; awaited only when never synced), and on a 60 s unref'd timer in `runMcpServer()`. The CLI first does a cheap `linkConfigured()` check (`SSHYA_LINK_URL` trimmed, or a `link.json` next to the store exists) so an unlinked store never loads the link module graph. The pure TTL gate lives in `src/link/gate.ts`; CLI orchestration (`autoSyncForCli`, hidden `__sync`) lives in `src/link/autoSync.ts`, which dynamically imports `sync.ts`/lazybackup/device key only when a refresh is actually due. When an alias is missing and a link is configured, `resolveAliasForCommand()` (run/connect/show/print/test/copy) does one foreground `syncLink()` with a 3 s timeout and `authorize: 'off'`, then retries the lookup once; sync failures fall through to the original not-found error. MCP never spawns child processes
- `Connection.link = { source: 'lazybackup', id, name?, auth?, localKey?, deviceKey? }` (`deviceKey` is the fingerprint lazybackup installed). `updateConnection()` throws `LinkedConnectionError` (`errorKind: 'linked_connection'`) for alias/user/host/port changes; `removeConnection()` throws for linked entries. Changing `key_path` sets/clears `localKey`. CLI `remove`/`update`, `import` (skips), and MCP mutation tools surface it
- Commands: `link set [url] --token|--token-stdin --cf-client-id --cf-client-secret --ttl --[no-]authorize --no-sync` (same URL keeps token, CF secrets, key map, and `vaultKeys`), `link show`, `link key [id|name] [path] [--unset]` (lists stored keys with their servers, or maps one and syncs; always fetches `/api/ssh-keys`), `link revoke` (removes the device key from every server that has it and sets `authorizeKeys: false`), `link unset [--purge]` (default detaches linked entries into local ones), `sync`

### SSH argv (`src/helpers/ssh.ts`)
- Single source of truth for `-i`, `-p`, `-t`/`-T`, `BatchMode`, `ConnectTimeout`, keepalives, host-key policy, ControlMaster, and `cd -- <remote_path> && <command>` (the `--` keeps a path that starts with `-` from being read as a cd option)
- `buildSshArgs()` for non-interactive/agent use, `buildInteractiveSshArgs()` for a login shell
- `buildSshOptionArgs()` is shared with scp (which uses `-P` for the port)

### Connection pool (`src/helpers/control.ts`, `src/connection/pool.ts`)
- Deterministic `ControlPath` under `$XDG_RUNTIME_DIR/sshya-<uid>/pool` (falls back to the temp dir, 0700); `ensureControlDir()` only chmods after creating the directory or when its mode is not 0700, so the `run` hot path does not pay a chmod per call
- `ControlMaster=auto` + `ControlPersist` (default 300s, `SSHYA_CONTROL_PERSIST`)
- Reuse is on for `run`/`test`/`copy`, off for `connect`; disabled with `SSHYA_REUSE=0` or `--no-reuse`
- `sshya pool list|close` inspects or drops masters with `ssh -O check|exit`; aliases that share a `ControlPath` are probed once and the result is replicated, with up to 8 probes in parallel and a 2 s timeout per probe (a wedged master costs ~2 s, not 3-5 s per alias)
- `executeSshCommand()` settles on the client's `exit` after a 100 ms stdio drain. A `ControlMaster` can inherit the client's stdout/stderr and keep `close` from ever firing; when the drain expires the pipes are destroyed and the result resolves anyway. A timed-out client gets SIGTERM, then SIGKILL after 500 ms
- A timeout or cancellation (and an external SIGINT/SIGTERM/SIGHUP, forwarded to the client's process group by the CLI) kills the local `ssh` client but, without a remote TTY, does not guarantee the remote command dies. The MCP server never installs the signal handlers

### Output and errors (`src/helpers/capture.ts`, `src/helpers/errors.ts`)
- `ByteCapture` caps each stream, counts bytes/lines, preserves UTF-8 boundaries, and emits a truncation marker. Modes: `head`, `tail`, and `headtail` (first ~N/2 + last ~N/2, tail kept in a fixed-size ring buffer, cuts preferred at newline boundaries)
- Defaults: 16 KiB per stream for the CLI/JSON (`SSHYA_MAX_OUTPUT` overrides); MCP passes 8 KiB stdout + 4 KiB stderr in `headtail` mode
- Results report `stdoutTruncated`/`stderrTruncated`; `truncation` (`head`|`tail`|`headtail`) is added only when something was actually cut
- `classifySshError()` maps stderr to `errorKind` plus an actionable `hint`. Client/transport rules (host key, DNS, refused, auth, key, algorithm negotiation, connection timeout, dropped network) only run when the exit code is 255 (OpenSSH's own error code) or null/undefined (killed before it could report); any other exit code can only match remote-command rules (tty, sudo, shell, command not found, remote permissions, full/read-only filesystems) and otherwise falls back to `remote`, so a remote `curl` "Connection refused" or a tool's "Broken pipe" is not blamed on sshd. Timeouts win over other patterns (`timedOut`, CLI exit 124), and sudo failures split into `tty` (`tty: true` / `sudo -n`) and `sudo_password` (NOPASSWD / `sudo -n`). `algorithm` covers host key, KEX, cipher, and MAC negotiation failures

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
- `mcp`: Starts the stdio MCP server (`--aliases a,b`, `--read-only`, `--feedback`)
- `reports [list|show|open|export|clear]`: Review agent problem reports from `--feedback` (`src/connection/reports.ts`)
- `link set|show|unset` / `sync`: lazybackup link (see above)

### Output (`src/output.ts`)
- `jsonEnabled()` returns true for `--json` or `SSHYA_JSON=1`
- Human messages use chalk; JSON mode never mixes styling into the payload
- Errors go to stderr; machine-readable error objects are emitted in JSON mode

### Remote file tools (`src/mcp/fileTools.ts`)
- `registerFileTools(server, policy)` adds `read_remote_file`, `grep_remote`, and `stat_remote`; `replace_in_remote_file` is only registered outside read-only mode
- `read_remote_file` does one round trip: existence/directory/regular-file/binary guards, `sed -n '$='` for `totalLines`, and `sed -n 'a,bp'` piped through `dd` so the transfer is byte-capped. Lines are numbered `${line}\t${text}` by default. Directories, FIFOs, sockets, and devices are refused (`is_a_directory`/`not_a_regular_file`) so a special file cannot block until the timeout
- `replace_in_remote_file` reads the file with a checksum fingerprint plus GNU/BSD `stat` mode/uid/gid, counts non-overlapping `oldText` matches locally, and fails with `errorKind: 'match_count'` (plus actual count and matching line numbers) unless `expectedCount` matches. The fingerprint tool is the first of `cksum` → `md5sum` → `sha256sum` → `sum` that exists on the remote host (BusyBox often lacks `cksum`), selected by the same code on read and verify; none found is `errorKind: 'missing_tool'`. The file body is decoded from the raw stdout bytes (`RunOptions.captureStdoutBytes` / `RunResult.stdoutBuffer`) with a fatal UTF-8 decoder and rejected as `errorKind: 'not_utf8'` instead of writing U+FFFD back. It uploads through stdin to `.<base>.sshya-tmp.<random>` in the same directory, verifies the byte count, restores owner and then mode (chown clears setuid), then `mv`s it into place. A changed fingerprint fails with `errorKind: 'conflict'`; files over 2 MiB are refused. A symlink path is resolved to its final target and that file is edited (leaving the link intact); an unresolvable/dangling link is `errorKind: 'is_symlink'`
- `grep_remote` runs `grep -rnE`/`-rnF` without a glob; with a glob it uses `find -type f -name <glob> -exec grep -HnE/-HnF -e <pattern> {} +` because BusyBox grep has no `--include`. It returns compact `file:line:text` matches and strips a leading `./`
- `stat_remote` reports size/mode/mtime/type for up to 50 paths. It uses one `stat -c`/`stat -f` per path (three separate invocations were the dominant cost at 10+ paths), with missing paths reported as `type: "missing"`. The output does not echo the path: one row per input path in order, mapped back by index, so tabs and newlines in file names cannot desynchronize later rows
- `buildAtomicWriteCommand()` builds the temp-file-plus-`mv` script used by both `replace_in_remote_file` and `write_remote_file` with `atomic: true`; it resolves symlinks first, refuses directories and special files (`sshya-file-error:<kind>` on stderr, mapped by `write_remote_file`), derives the temp name from the resolved path at runtime so the rename stays on the same filesystem, and copies owner then mode from the existing file where the platform allows it
- Remote scripts must not rely on word splitting (`set -- $var`): the remote login shell can be zsh, which does not split unquoted expansions. Parse multi-field output with `${var%% *}` / `${var#* }`
- The binary guard reads the first 8 KiB with `od -An -v -tx1 -N 8192` (GNU, BSD, and BusyBox) instead of `dd | od`, saving a process per read

### MCP (`src/mcp/server.ts`, `src/mcp/policy.ts`, `src/mcp/fileTools.ts`)
- `createMcpServer(options?)` is reusable for tests; `runMcpServer()` starts stdio
- Tools: `list_connections`, `get_connection`, `add_connection`, `update_connection`, `remove_connection`, `test_connection`, `run_command`, `run_on_many`, `read_remote_file`, `replace_in_remote_file`, `grep_remote`, `stat_remote`, `write_remote_file`, `copy_file`, `print_ssh_command`, `import_connections`
- Resources: `sshya://connections` (JSON store) and `sshya://guide` (agent conventions, compact-response details, and the active policy)
- Responses are compact and minified: `ok()` uses `JSON.stringify` and `compactRunResult()` omits echoed input (`command`, `remoteCommand`, `target`, `cwd`), empty streams, zero counters, and false flags while always keeping `ok`, `exitCode`, and failure `errorKind`/`hint`. `run_command`/`run_on_many` accept `verbose: true` for the full shape.
- `list_connections` and `sshya://connections` return only `alias`, `target` (`user@host[:port]`), and non-empty `keyPath`/`remotePath`/`readonly`/`linked`, sorted by `lastUsed` desc. `get_connection`/`print_ssh_command` keep the full detail and ssh argv.
- `run_on_many` supports `only: 'all' | 'failures'`, `match` (regex; matching stdout lines only), and `stdin`/`tty`/`reuse` parity with `run_command`; the summary `{total, succeeded, failed}` always covers every requested host.
- Errors are actionable: unknown aliases return `errorKind: 'alias_not_found'` plus up to three `suggestions`; sudo failures classify as `tty` (`tty: true` / `sudo -n`) or `sudo_password` (NOPASSWD / `sudo -n`). Every `failResult` carries an `errorKind`.
- MCP defaults: `acceptNewHostKey=true` (TOFU), `reuse=true`, output capped at 8 KiB stdout + 4 KiB stderr (`headtail`), `cwd=true`. Keep tool descriptions to one short sentence and param descriptions to a few words; put details in `sshya://guide` so `tools/list` stays under ~1,800 tokens.
- Guardrails: `--aliases`/`SSHYA_MCP_ALLOW` allowlist (simple `*`/`?` globs) makes alias-target tools refuse with `errorKind: 'alias_not_allowed'`, filters list/resource output, and constrains add/import. An allowlist that parses to zero patterns (for example `--aliases ,`) denies every alias instead of failing open.
- Feedback (`src/mcp/feedback.ts`, `src/feedback/store.ts`): opt-in via `--feedback`/`SSHYA_MCP_FEEDBACK=1`; nothing changes when off. `instrumentToolCalls()` wraps `server.registerTool` before tools are registered and keeps the last 20 calls (tool, ms, reply bytes, `isError`/`errorKind`, `truncated`; never arguments or output). Replies at or above `SSHYA_MCP_LARGE_RESPONSE` (16 KiB) get an extra `sshya note` text item. `report_issue` appends a report to `reports.jsonl` (0600) next to the store; `sshya reports open` only builds a prefilled GitHub issue URL from `pkg.bugs.url`, so nothing leaves the machine without the user
- Guardrails: `--read-only`/`SSHYA_MCP_READ_ONLY=1` skips `add_connection`, `update_connection`, `remove_connection`, `import_connections`, `write_remote_file`, and `replace_in_remote_file`, and restricts `copy_file` to downloads. `run_command`/`run_on_many` stay because they are arbitrary remote execution, and the read-only file tools (`read_remote_file`, `grep_remote`, `stat_remote`) stay because they only read; read-only guards the sshya store against MCP mutations and the remote host against uploads, but `copy_file` downloads still write local files at the caller-chosen path
- Guardrails: `copy`/`copy_file` refuse local operands that scp would interpret as remote (`host:path`) or that start with `-` (`errorKind: 'invalid-path'`), so a read-only download cannot become an upload to another host
- Connections with `readonly: true` refuse `replace_in_remote_file`, `write_remote_file`, and `copy_file` uploads (`errorKind: 'connection_readonly'`); `run_command` is not restricted by the flag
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
- `index.ts` must not read `import.meta.main` directly: Bun's bundler rewrites it into a Bun-only `require` shim that throws under Node. It reads the property dynamically and falls back to comparing `realpathSync(argv[1])` with `fileURLToPath(import.meta.url)` (Node already realpaths the entry, so npm bin symlinks still match)
- Runtime code must stay Node-compatible (no `Bun.*`, `bun:` imports, or `import.meta.dir`); run `bun run build` before `npm pack` / `npm publish`
- Startup path: `index.ts` registers commander commands only; every action dynamically imports its command module. The eager imports are commander, the package version, `capture`/`output`, and the tiny `dbPath`/`link/configured` helpers; the store (`database.ts`) and the link graph are never in the entry module, so Bun cannot inline a second store cache. Heavy modules stay dynamic at their use site too — `src/lib/prompts` (interactive prompts), `zod` (`src/schema.ts` `loadConnectionSchema`), and the MCP SDK (`createMcpServer`). Bun's bundler hoists *static* external imports into the single `dist/index.js` even when the local module is only reached through `await import()`, so new heavy deps must be imported dynamically inside functions to stay off `--version`/`list`/`run`
- `src/lib/color.ts`, `src/lib/fuzzy.ts`, and `src/lib/prompts.ts` replace chalk, fuse.js, and inquirer with dependency-free ports. Their `*.test.ts` files compare output against the original libraries (kept in `devDependencies` for that purpose only); keep them in parity when changing behavior, and never import the originals from app code
- Usage tracking via `lastUsed` timestamps
- Interactive commands guard on `process.stdin.isTTY`; no-TTY runs fail instead of hanging
- `run`/`test` default to `BatchMode=yes`, `-T`, and a connect timeout
- Timeout values are clamped to the `setTimeout` maximum (2^31-1 ms), and `run --timeout` rejects non-numeric/negative values instead of silently disabling the default
- Timeout exit code is `124`; otherwise SSH's exit code is passed through
- Always includes `-t` for interactive sessions (required for a proper pseudo-terminal)
- Timeouts kill the whole ssh process group (including helpers) and resolve even if pipes stay open
- Output is captured through `ByteCapture`; JSON callers never get an unbounded stdout/stderr
- Import validates every entry with zod before writing; `--strategy error` refuses to write partially
- File writes are plain JSON at `~/.sshya/sshm.json` by default
- Typecheck with `bun run typecheck`, tests with `bun test`

This tool prioritizes developer experience with fast, keyboard-driven workflows while remaining predictable for automated agents and MCP clients.
