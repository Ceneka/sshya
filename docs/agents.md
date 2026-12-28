# Using sshya from agents (CLI + JSON)

This guide explains how agents and scripts should call the `sshya` CLI one command at a time, what the JSON output contains, and how to handle failures, output limits, timeouts, and secrets.

## Agent Skill

`sshya skill install` teaches Claude Code, Codex, OpenCode, and other agents that read skill folders how to use this CLI. It writes `sshya/SKILL.md` to `~/.claude/skills` and/or `~/.agents/skills`, depending on which agents it finds.

- `--agent claude|agents|all` picks the folders, `--project` installs in the current project, and `--dir <path>` uses any other skills folder.
- `sshya skill` shows whether each copy is `current`, `outdated`, or `missing`. Run `install` again after an upgrade to refresh it; a replaced file with different content is kept as `SKILL.md.bak`.
- `sshya skill show` prints the skill without installing it.

## Execution model

sshya is designed for agents that call it one command at a time:

- **No interactive shell.** `sshya run` executes one command in a fresh remote login shell and returns. `cd` and exports do not persist between calls; pass `cwd` (default: the connection's `remote_path`) or include `cd ... && ...` in the command. On the CLI, `--no-cwd` skips the automatic `cd` into `remote_path`. This keeps every call reproducible and avoids a fragile long-lived shell.
- **One command per call.** `sshya run <alias> [options] <command...>` (alias: `exec`) joins the command arguments and runs them through SSH. Everything after the first word that follows the alias belongs to the remote command, so `sshya run web ls -la` works; `--` is still accepted (`sshya run web --json -- uptime`). Everything is passed to your system `ssh` binary as argv, not through a local shell string.

- **Plain output or JSON.** An agent that reads the result itself can use `sshya run web 'cmd'` like `ssh`: stdout, stderr, and the exit code pass through, and failures end with a `Hint:` on stderr. Use `--json` when a script parses the result, or to get secret redaction, bounded output, and saved truncated output.
- **Several hosts.** `sshya run-many web,db,cache 'cmd'` runs up to 8 hosts in parallel, prints one `== alias (status)` block per host in the order given, and exits 1 if any host failed. `--json` returns `{ ok, summary, results }`. MCP has `run_on_many`.
- **Background jobs.** `cd /app && nohup worker >log 2>&1 </dev/null &` makes plain `ssh` hang, because the subshell behind `&` keeps the session's output open. When a command uses `&`, sshya returns once the main shell has exited and the output has been silent for 2 s. The result keeps the real exit code and adds `backgroundJob: true` plus a hint; the job keeps running, but its later output is not captured. Use `wait` when you need it. Not covered: `--tty`, commands that start with `exec`, and scripts piped through the CLI's stdin.

## Warm connections

OpenSSH `ControlMaster`/`ControlPersist` is used transparently. The first call pays the handshake (~150 ms locally, more over WAN); later calls typically take 5-20 ms and report `"reused": true`. The master expires after 5 minutes (`SSHYA_CONTROL_PERSIST`), or immediately with `sshya pool close <alias>`.

```bash
sshya pool list
sshya pool close web
sshya pool list --json
```

Use `--no-reuse` (or `SSHYA_REUSE=0`) to force a cold connection, which is useful to verify that a host really accepts new sessions or after changing sshd configuration.

## Bounded output

In `--json` mode stdout and stderr are capped at 16 KiB per stream by default (`SSHYA_MAX_OUTPUT` or `--max-output` overrides it). The cap keeps the first half and the last half (`headtail`, cuts prefer newline boundaries); `--truncate head|tail|headtail` picks another cut, and `--tail` is a deprecated alias for `--truncate tail`.

Every JSON result reports:

- `stdout`, `stderr` — captured text (truncated if needed).
- `stdoutBytes`, `stderrBytes` — total bytes the command produced before capping.
- `stdoutLines`, `stderrLines` — total line counts.
- `stdoutTruncated`, `stderrTruncated` — booleans.
- `truncation` — only present when something was cut (`head`, `tail`, or `headtail`).

Non-JSON runs stream stdout untouched and are not truncated. The MCP tools default to 8 KiB stdout + 4 KiB stderr in `headtail` mode; see [mcp.md](./mcp.md).

When a captured stream is truncated, the full raw bytes are saved locally and the result carries `outputId` (the marker and `hint` name it; the hint lists only the streams whose spill was persisted), plus absolute `stdoutPath`/`stderrPath` for the existing spill files in CLI `--json`. Do not re-run the command to see the middle: use `read_output` over MCP or `sshya output <id>` on the CLI (`--grep`, `--context`, `--offset`/`--limit`, `--tail`, `--stream`); grep matches only the first 64 KiB of a line and CRLF line endings are displayed without the trailing `\r`. Small outputs never touch disk; runs that use secrets never spill to disk, saved outputs expire after `SSHYA_SPILL_TTL` seconds (default 24h), and live under `$XDG_RUNTIME_DIR/sshya-<uid>/out` (override with `SSHYA_SPILL_DIR`, disable with `SSHYA_SPILL=0`). `sshya output list` and `sshya output clear` inspect and remove saved outputs.

## Example JSON result

`sshya run web --json -- uptime` returns a `RunResult` object like this:

```json
{
  "ok": true,
  "alias": "web",
  "command": "uptime",
  "remoteCommand": "cd -- '/srv/app' || exit 1\nuptime",
  "target": "root@203.0.113.10:2222",
  "cwd": "/srv/app",
  "exitCode": 0,
  "signal": null,
  "stdout": " 10:42:03 up 14 days,  3:21,  0 users,  load average: 0.08, 0.05, 0.01\n",
  "stderr": "",
  "stdoutBytes": 74,
  "stderrBytes": 0,
  "stdoutLines": 1,
  "stderrLines": 0,
  "stdoutTruncated": false,
  "stderrTruncated": false,
  "timedOut": false,
  "durationMs": 11,
  "timeoutMs": 120000,
  "reused": true
}
```

Notes on the shape:

- `cwd` is present only when the command was run after a `cd` into the connection's `remote_path` (`--no-cwd` removes it).
- `timeoutMs` is the effective timeout in milliseconds, or `null` when no timeout is set (`--timeout 0`).
- `truncation` appears only when a stream was cut.
- `secretsRedacted` is `true` when secret values were replaced in captured output.
- `errorKind` and `hint` are added on failure.
- A failed remote command returns `"ok": false` with its real `exitCode`; a timeout returns `timedOut: true`.

## Actionable failures

JSON results include a stable `errorKind` (for example `auth`, `host-key`, `dns`, `refused`, `timeout`, `network`, `remote-permission`, `sudo_password`) and a `hint` with the concrete next step. Unknown aliases include up to three `suggestions`; suggestions are never executed automatically.

Common `errorKind` values:

| `errorKind` | Meaning | Typical fix |
| --- | --- | --- |
| `alias_not_found` | No stored connection matches the alias | Check `sshya list --json`; suggestions may show near matches |
| `already_exists` | `add` without `--force` for an alias that exists | Pass `--force` to replace it, or pick another alias |
| `host-key` | Host is unknown to `known_hosts` | Verify the host out of band, retry with `--accept-new-host-key`, or preload `known_hosts` with `ssh-keyscan` |
| `host-key-changed` | Server key differs from `known_hosts` | Verify the change out of band; if legitimate run `ssh-keygen -R <host>` (or `[host]:port`) |
| `auth` | Authentication failed (for example `Permission denied (publickey)`) | Check user and key path with `sshya show <alias> --json`; ensure the public key is in `~/.ssh/authorized_keys` |
| `key` | Private key missing, unreadable, or invalid | Fix `key_path` or key permissions |
| `dns` | Hostname cannot be resolved | Fix the stored host or local DNS |
| `refused` | Connection refused by the server | Check the host, port, and sshd |
| `timeout` | Connection or command timed out | Increase `--timeout` / `--connect-timeout` or narrow the command |
| `network` | Network dropped or unreachable | Retry or check connectivity |
| `algorithm` | No common host key, KEX, cipher, or MAC algorithm | Update OpenSSH or pin the old algorithm in `~/.ssh/config` for a trusted host |
| `tty` | Remote command needs a terminal (often sudo) | Retry with `--tty` or use `sudo -n` |
| `sudo_password` | sudo requires a password | Configure NOPASSWD or use `sudo -n` |
| `remote-permission` | Permission denied on the remote host | Fix remote file/directory permissions or use the right user |
| `remote-command` | Remote command failed or was not found | Check the command and remote PATH |
| `invalid_input` | Rejected input (bad secret name/value, timeout value, or `--tty` with secrets) | Read the `hint` and correct the call |
| `invalid-path` | Copy operand refused as unsafe (`host:path` or leading `-`) | Use a local path, and pass `--download` only when the remote file is the source |
| `usage` | The command line could not be parsed (unknown option, missing argument) | Run `sshya <command> --help` |
| `linked_connection` | Tried to change alias/user/host/port or remove a lazybackup-linked entry locally | Make the change in the lazybackup web UI; only `key_path`, `remote_path`, `readonly`, and usage history are local |
| `store_invalid` / `io_error` / `store_locked` | Connection store corrupt, unwritable, or locked | Follow the error path and hint; the store is never overwritten when unreadable |

Full MCP error kinds are listed in [mcp.md](./mcp.md#errors-and-suggestions).

## No hanging prompts

`BatchMode=yes`, `-T`, and a connect timeout (10 s default, `--connect-timeout <seconds>`) are on by default. Use `--allow-password` only when a human is present. Use `--tty` to allocate a remote TTY for commands that need one (it forces `-tt` so it works even with piped or ignored stdin).

Interactive prompts are still used when you omit flags in a terminal. With no TTY, a missing alias or field is an error rather than a hang.

## Timeouts

- Non-interactive `run` calls (`--json` or non-TTY stdout) default to a 120 s timeout. `--timeout <seconds>` overrides it; `--timeout 0` disables the timeout. Negative, empty, whitespace-only, or non-numeric values are rejected.
- A timed-out `run` exits with code `124`. A failing remote command passes through its SSH exit code.
- `copy` has a 300 s default timeout in non-interactive mode (`--timeout 0` disables it).
- `test` and `doctor --probe` default to a 5 s timeout.
- On timeout, sshya kills the local `ssh` client and its process group. Without a remote TTY, the remote command is not guaranteed to die; MCP results mark `remoteMayStillRun: true`. If the timeout expires while waiting for another call's pooled SSH login before ssh is spawned, the command was not started: `timedOut: true` is returned with `remoteMayStillRun: false` and a hint saying the command was not started. Cancelling the wait with an AbortSignal returns `errorKind: "cancelled"` without spawning.

## Stdin

- In `--json` and non-TTY stdout runs, a piped (non-TTY) stdin is forwarded to the remote command. `--no-stdin` (or `</dev/null`) forces it off.
- A TTY is never forwarded.
- With secrets, stdin is always a pipe: sshya writes the secret header first, then any piped stdin. `--no-stdin` sends only the header and closes stdin.

## Secrets

Pass a local secret to a remote command with `--secret-file NAME=/path` or `--secret-env NAME[=LOCALVAR]` (repeatable; MCP: `secretFiles: { NAME: "/path" }`). sshya strips one trailing newline from files, sends values over stdin before the user's stdin, and exports them as `$NAME` in the remote shell, so they never appear in local/remote argv, `ps`, or the agent transcript. Use single quotes so the remote shell expands `$NAME`.

Captured `--json`/MCP output replaces values (>= 4 bytes; multiline lines >= 8 bytes) with `[REDACTED:NAME]` and sets `secretsRedacted: true`; streamed non-JSON output is not redacted. Incompatible with `--tty`/`tty: true` (`invalid_input`). See [security.md](./security.md#secrets) for the limits and guarantees.

## Example session

```bash
# Store a connection in one call (idempotent with --force)
sshya add web root@203.0.113.10 --port 2222 --key ~/.ssh/id_ed25519 --json

# Discover / inspect
sshya list --json
sshya show web --json

# Non-interactive execution (JSON includes exit code, truncation, hint)
sshya run web --json -- uptime
sshya run web --json -- 'journalctl -u nginx | tail -n 50'
sshya run web --timeout 30 --max-output 256k --json -- 'du -sh /var/*'

# Pass a local secret without putting its value in argv or the transcript
sshya run web --json --secret-file TOKEN=/path/to/token -- 'curl -H "Authorization: Bearer $TOKEN" https://api'

# First contact, after verifying the host: accept its key once
sshya run web --accept-new-host-key --json -- hostname

# Reuse is automatic; inspect or drop pooled masters
sshya pool list
sshya pool close web

# Self-diagnosis (optionally probes every alias in parallel)
sshya doctor --json
sshya doctor --probe

# Connectivity check: exits 1 and reports stderr/hint when it fails
sshya test web --json

# Bulk provisioning from stdin
cat connections.json | sshya import - --strategy overwrite --json
```

## Notes for scripting

- A `run` or `copy` timeout exits `124`; a failing remote command passes through its SSH exit code. `run --json` sets `"ok": false` and fills `errorKind`/`hint`; a timeout also sets `timedOut: true` and `remoteMayStillRun: true` when the command had started (a wait timeout at the warm gate reports `remoteMayStillRun: false` and that the command was not started). With `--json`, every failure of every command carries `errorKind` and `hint`.
- `--no-reuse` forces a cold connection (useful to verify that a host really accepts new sessions, or after changing sshd configuration).
- Host keys are checked by OpenSSH by default. An unknown server is refused until someone verifies it; then opt in once with `--accept-new-host-key` (CLI) or `acceptNewHostKey: true` (MCP), and `--strict-host-key` forces an already-known key.
- Set `SSHYA_DB=/path/to/sshm.json` to use an isolated store (useful for tests and per-agent workspaces). `SSHYA_JSON=1` forces JSON output.
- Interactive prompts are still used when you omit flags in a terminal. With no TTY, a missing alias or field is an error rather than a hang.
- Secrets are limited to 16 values of 64 KiB each (no NUL bytes); names match `^[A-Za-z_][A-Za-z0-9_]*$`, cannot start with `__sshya`, and cannot repeat. `--secret-env` errors if the local variable is unset; secret file errors name the path, never the content. Piped stdin (`< file`) is still forwarded after the secret header in `--json` and non-TTY stdout runs; `--no-stdin` drops it. `--tty` is rejected with `invalid_input` when secrets are present.

## See also

- [mcp.md](./mcp.md) — the MCP server, tool reference, and agent feedback.
- [security.md](./security.md) — MCP restrictions, host keys, secrets, and read-only caveats.
- [configuration.md](./configuration.md) — environment variables and stored connection fields.
