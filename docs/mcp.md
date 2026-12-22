# sshya MCP server

This guide covers connecting MCP-capable agents to `sshya mcp`, the tools and resources it exposes, how responses are bounded and compacted, and the opt-in agent feedback workflow.

`sshya mcp` starts a stdio MCP server that exposes the same connection store and operations as the CLI to MCP-capable agents. The published package is plain Node.js, so it works on machines without Bun.

## Client setup

Install sshya once, then point your client at the `sshya` command:

```bash
npm install -g sshya     # or: bun add -g sshya
```

This is the recommended setup: it skips the work `npx` does on every launch (up to about a second), and you choose when to update with `sshya upgrade --yes`. To avoid a global install, see [Without installing](#without-installing).

### Claude Code

```bash
claude mcp add sshya -- sshya mcp
```

### Claude Desktop / Cursor

Use an `mcpServers` configuration:

```json
{
  "mcpServers": {
    "sshya": {
      "command": "sshya",
      "args": ["mcp"]
    }
  }
}
```

### Codex CLI

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.sshya]
command = "sshya"
args = ["mcp"]
```

### Without installing

Replace the command with `npx` (or `bunx`) in any of the examples above:

| Runner | `command` | `args` |
| --- | --- | --- |
| Node.js | `npx` | `["-y", "sshya", "mcp"]` |
| Bun | `bunx` | `["sshya", "mcp"]` |

### If the client cannot find `sshya`

Desktop apps often start with a shorter `PATH` than your terminal, which is common when Node.js comes from nvm, fnm, or Volta. Run `which sshya` (`where sshya` on Windows) and use that full path as `command`. If the server then fails because `node` is not found, set `command` to the full path of `node` and point `args` at the installed script, which lives under the folder printed by `npm root -g`: `["<npm root -g>/sshya/dist/index.js", "mcp"]`.

With a version manager, global packages belong to one Node.js version: reinstall sshya and update the path after switching.

### Isolated workspace with `SSHYA_DB`

Add an `env` block with `SSHYA_DB` to keep an agent on its own connection store:

```json
{
  "mcpServers": {
    "sshya": {
      "command": "sshya",
      "args": ["mcp"],
      "env": { "SSHYA_DB": "/home/me/.sshya/agent-sshm.json" }
    }
  }
}
```

## Tools

The default server exposes 18 tools. Mutating tools are absent in read-only mode; see [security.md](./security.md) for all guardrails.

| Tool | What it does | Read-only mode |
| --- | --- | --- |
| `list_connections` | Lists stored connections as compact summaries, most recently used first. | available |
| `get_connection` | Returns one connection with its full detail and SSH arguments. | available |
| `add_connection` | Adds a connection; returns `already_exists` on a duplicate unless `overwrite` is set. | removed |
| `update_connection` | Updates fields of an existing connection (including `newAlias`). | removed |
| `remove_connection` | Deletes a connection by alias. | removed |
| `test_connection` | Runs a cheap `true` probe over SSH and reports success, duration, and pool reuse. | available |
| `run_command` | Runs one non-interactive command on one connection with bounded output. | available (but `secretFiles` is refused) |
| `run_on_many` | Fans one command out to up to 50 unique aliases with bounded concurrency. | available (but `secretFiles` is refused) |
| `read_output` | Pages or greps saved full output from a truncated run without re-running it. | available |
| `read_remote_file` | Reads numbered line ranges of a remote text file with byte caps. | available |
| `list_remote_dir` | Lists one remote directory level with type/size/mtime/mode and symlink targets. | available |
| `replace_in_remote_file` | Replaces exact text in a remote file atomically after verifying occurrence counts. | removed |
| `grep_remote` | Searches remote files and returns compact `file:line:text` matches. | available |
| `stat_remote` | Reports size, mode, mtime, and type for up to 50 remote paths. | available |
| `write_remote_file` | Writes bytes to a remote file (with optional `encoding: "base64"`, `append`, `mode`, `atomic`). | removed |
| `copy_file` | Copies files over scp (`direction: "upload"` or `"download"`). | downloads only |
| `print_ssh_command` | Returns the copy-pasteable SSH command and argv for a connection. | available |
| `import_connections` | Validates and imports a list of connections with a conflict strategy. | removed |

With `--feedback` (or `SSHYA_MCP_FEEDBACK=1`), an extra `report_issue` tool is registered.

## Resources

- `sshya://connections` — the connection store as JSON, filtered by the active policy (allowed aliases only), sorted by most recently used. Each entry has `alias`, `target` (`user@host[:port]`), and non-empty `keyPath`/`remotePath`/`readonly`/`linked`.
- `sshya://guide` — agent conventions, recipes, a "Secrets" section, compact-response details, and the active policy. Tool descriptions stay short; read `sshya://guide` before the first command for output caps, pooling, truncation advice, and error handling.

## Compact responses

MCP responses are compact and minified by default: they keep `ok`, `exitCode`, streams that have content, truncation data, `errorKind`/`hint`, and drop echoed input (`command`, `remoteCommand`, `target`, `cwd`), empty streams, zero counters, and false flags. Pass `verbose: true` to `run_command` or `run_on_many` for the full result. `run_command` still reports everything the CLI JSON path returns in verbose mode (`durationMs`, `reused`, byte and line counts, truncation flags).

Tool arguments use strict schemas: unknown keys fail with an InvalidParams error instead of being silently ignored. The deprecated `tail` key is not accepted over MCP; use `truncate: "tail"`.

## Output caps

Output defaults to 8 KiB stdout + 4 KiB stderr in `headtail` mode (first half + last half). `maxOutputBytes` raises the stdout cap (up to 1 MiB; the CLI's deprecated `--tail` alias is not exposed over MCP), and `truncate: "head" | "tail" | "headtail"` chooses which part survives. Narrow large logs with `grep`, `sed -n`, or `tail -n` instead of raising the cap.

When a stream is truncated, its full raw output is saved locally and the result carries `outputId` (the truncation marker and `hint` name it; the hint lists only the streams whose spill was persisted). Call `read_output` with that id to page (`offset`/`limit` or `tail`) or `grep` (JavaScript regex, optional `context` 0-20 lines around matches with `--` between groups) instead of re-running the command; `grep` matches only the first 64 KiB of a line, and one trailing CR is stripped from CRLF lines. `stream` defaults to `stdout`, `limit` to 200 (max 2000), and `maxBytes` to 8 KiB (max 256 KiB); replies use numbered `${line}\t${text}` lines with `totalLines`/`startLine`/`endLine`/`hasMore`/`nextOffset` (or `matches` for grep) and `truncated: true` when capped, with `partialLine: true` for an over-long line. Saved outputs live under `$XDG_RUNTIME_DIR/sshya-<uid>/out` (0600 in a 0700 directory, `SSHYA_SPILL_TTL` default 24h), follow the alias allowlist, and return `output_not_found` after expiry or cleanup. Small outputs never touch disk; runs that use secrets never spill to disk and carry no `outputId`; `SSHYA_SPILL=0` disables spilling.

`run_on_many` shares a 2 MiB aggregate stdout budget across hosts: its per-host cap is `min(maxOutputBytes, floor(2 MiB / host count))`, and each truncated host carries its own `outputId`.

## `run_on_many` (fleet)

`run_on_many` fans one command out to up to 50 unique aliases:

- Duplicate aliases are deduplicated; the summary reports `requested` and `duplicates`.
- Concurrency defaults to `min(8, hosts)`, and `ConnectTimeout` is derived from `timeoutMs` (`min(10, max(1, ceil(timeoutMs/1000)))`).
- The summary always reports `{total, succeeded, failed}`. `ok` is true only when every host exited 0 and did not time out.
- `only: "failures"` trims the reply to failed hosts.
- `match` is a regex applied to stdout lines; only matching lines are kept.
- Failed hosts are never hidden by filters.
- If stdout was truncated and nothing matched, the host is marked `matchMayHaveMissed: true`.
- `stdin`, `tty`, and `reuse` work like `run_command`.
- `secretFiles` files are read once for the whole fleet.

## Remote file tools

These tools save tokens compared with shelling out to `cat`, `ls -l`, or `sed` and re-uploading whole files:

- `read_remote_file` returns a numbered line range (`offset`/`limit`, or `tail`, byte-capped by `maxBytes`) plus the file's `totalLines`, `hasMore`, and `nextOffset` in one round trip, so agents do not have to `cat` a large file. A line cut by `maxBytes` is returned as a fragment with `partialLine: true` and no `nextOffset`.
- `list_remote_dir` lists one directory level (`maxEntries`, `all` for hidden entries) with type, size, mtime, mode, and symlink targets; use it instead of `ls -l`. It never recurses.
- `replace_in_remote_file` replaces an exact string, verifies the occurrence count (`expectedCount`), supports several ordered `edits` (up to 20) and `dryRun`, and renames a temp file into place instead of re-uploading the whole file through the model. It reports `match_count` and `conflict` instead of guessing, refuses files over 2 MiB, and resolves symlinks to the target file.
- `grep_remote` returns compact `file:line:text` matches, skips binaries, and excludes `.git`/`node_modules` by default (`exclude` overrides; `exclude: []` disables exclusions). It supports a `glob` filter and returns `invalid_pattern` for bad regexes.
- `stat_remote` reports size/mode/mtime/type for up to 50 paths, marking missing paths as `type: "missing"`.
- `write_remote_file` pipes bytes over SSH and supports `encoding: "base64"`, `append`, `mode`, and `atomic: true` (temp file plus rename).
- `copy_file` uses scp for uploads and downloads.

None of these tools allocate a TTY unless asked.

## Secrets

`run_command` and `run_on_many` accept `secretFiles: { NAME: "/local/path" }` (absolute or `~`) instead of putting secret values in `command` or `stdin`, which stay in the agent transcript.

- Files are read once per call (once for the whole fleet on `run_on_many`), one trailing newline is stripped, and the value reaches the remote shell as `$NAME` over stdin without appearing in argv or `ps`.
- Captured output replaces values with `[REDACTED:NAME]` and reports `secretsRedacted: true`; runs with secrets never create a local spill file (`outputId` is absent).
- `secretFiles` is incompatible with `tty: true` (`invalid_input`) and refused in read-only mode (`read_only`).
- The `sshya://guide` resource has a "Secrets" section with examples and advice to single-quote `$NAME` so the remote shell expands it.
- Limits: at most 16 secrets of 64 KiB each, no NUL bytes; names match `^[A-Za-z_][A-Za-z0-9_]*$` and must not start with `__sshya`.

## Errors and suggestions

- An unknown alias fails with `errorKind: "alias_not_found"` and up to three fuzzy `suggestions` (never executed automatically). Every file tool uses the same helper.
- sudo failures classify as `tty` (retry with `tty: true`, or use `sudo -n`) or `sudo_password` (configure NOPASSWD or use `sudo -n`).
- A timeout stops waiting locally only: the reply carries `timedOut: true`, `remoteMayStillRun: true`, and a hint saying the remote command may still finish and mutate the host. If the call times out while waiting for another call's pooled SSH login before spawning ssh, the command was not started: the reply has `timedOut: true` without `remoteMayStillRun` and a hint saying the command was not started.
- Connection store errors (`store_invalid`, `io_error`, `store_locked`) return structured failures; the server still starts when the store is corrupt and never overwrites an unparsable store.
- `errorKind` is stable and includes: `host-key`, `host-key-changed`, `dns`, `refused`, `timeout`, `auth`, `key`, `algorithm`, `network`, `remote-permission`, `remote-command`, `remote`, `shell`, `tty`, `sudo_password`, `invalid-path`, `unknown`, `ssh-missing`, `not_found`, `is_a_directory`, `not_a_directory`, `not_a_regular_file`, `is_symlink`, `not_utf8`, `missing_tool`, `permission_denied`, `binary_file`, `file_too_large`, `match_count`, `conflict`, `grep_failed`, `invalid_pattern`, `invalid_input`, `write_failed`, `output_not_found`, `cancelled`, plus `alias_not_found`, `invalid_arguments`, `already_exists`, `skipped`, `store_error`, `alias_not_allowed`, `read_only`, `connection_readonly`, and `linked_connection`.
- Links from a lazybackup instance are read-only remotely: changing alias/user/host/port or removing them fails with `linked_connection`; only `keyPath`, `remotePath`, and `readonly` are local.
- `test_connection` is a cheap probe. `run_on_many` checks a fleet in one call.

## Agent feedback (opt-in)

`sshya mcp --feedback` (or `SSHYA_MCP_FEEDBACK=1`) lets the agent tell you when sshya itself misbehaves: a tool error that looks like a bug, a reply far larger than the task needed (wasted tokens), a call that did something unexpected, a wrong result, or a missing capability.

- The server adds a `report_issue` tool (`category`, one-line `summary`, optional `details` and `tool`). Categories are `error`, `large_output`, `unexpected_call`, `bad_result`, `missing_feature`, and `other`. The agent is told not to include secrets or file contents.
- Each report carries the sshya version, the MCP client name, and metadata for the last 20 tool calls: tool, duration, reply size, error kind, and whether output was truncated. Arguments and output are never recorded.
- Replies of at least 16 KiB (`SSHYA_MCP_LARGE_RESPONSE`) get an extra `sshya note` with their size, so the agent can narrow the call or report it.
- Reports are only saved locally, in `reports.jsonl` next to the store (`~/.sshya/reports.jsonl`, mode 0600). Nothing is sent anywhere.

Review them with the CLI:

```sh
sshya reports                 # list
sshya reports show <id>       # full report (markdown); --json for raw
sshya reports open <id>       # prefilled GitHub issue URL; --open launches a browser
sshya reports export          # all reports as JSON
sshya reports clear [id]      # delete one or all
```

`reports open` only builds the link: you review and edit the issue in the browser before anything is submitted.

Feedback is off by default; nothing is registered or recorded when it is not enabled.

## See also

- [agents.md](./agents.md) — execution model, JSON output, and CLI agent workflows.
- [security.md](./security.md) — restricting the MCP server, host keys, secrets, and read-only caveats.
- [configuration.md](./configuration.md) — environment variables and file locations.
