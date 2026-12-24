---
name: sshya
description: Use when you need to run commands, read/edit files, or check health on remote servers over SSH via the sshya CLI (or its MCP server). Use for remote troubleshooting, logs, disk and service checks, deploys, fleet-wide commands, and copying files to or from hosts stored as sshya connections.
---

# sshya for agents

sshya wraps your local OpenSSH with stored connection aliases, bounded JSON output, stable error kinds, and pooled connections. Call the CLI one command at a time, or use the MCP tools below when available.

## Golden rules

1. **Always pass `--json`**: `sshya run web --json -- <cmd>`. Parse `ok`, `exitCode`, `stdout`, `stderr`, `errorKind`, and `hint`.
2. **One command per call.** Each `sshya run` starts a fresh remote login shell; nothing persists between calls. Use `cd /path && ...` inside the command (or rely on the connection's `remote_path`, skipped with `--no-cwd`).
3. **Narrow output remotely** with `grep`, `tail -n`, `sed -n`, or `journalctl -n` before raising `--max-output`. JSON output is capped at 16 KiB per stream (`--truncate head|tail|headtail`, default `headtail`) and reports `stdoutTruncated` / `stderrTruncated`.
4. **Read `errorKind` and `hint` before retrying.** Fix the cause; never retry blindly. Unknown aliases (`alias_not_found`) may include `suggestions`; check `sshya list --json` or `sshya show <alias> --json`.
5. **Never put secrets in the command.** Use `--secret-file NAME=/local/path` or `--secret-env NAME`, then reference `$NAME` inside single quotes:
   `sshya run web --json --secret-file TOKEN=~/.token -- 'curl -H "Authorization: Bearer $TOKEN" https://api'`.
   Captured output redacts values to `[REDACTED:NAME]`. `--secret-file` cannot be combined with `--tty`.
6. **Use `--accept-new-host-key` only after verifying the host** out of band (or preload `known_hosts`). `--strict-host-key` refuses unknown keys. For `host-key-changed`, verify the change; if legitimate run `ssh-keygen -R <host>` (or `[host]:port`).
7. **Timeouts:** non-interactive `run` defaults to 120 s (`copy` to 300 s); set `--timeout <seconds>` and `--connect-timeout <seconds>` (`--timeout 0` disables). A timeout exits `124` and sets `timedOut: true`; the remote command may still be running.
8. **Connections are pooled automatically** (`reused: true`); use `--no-reuse` only to verify a cold session.

## Recipes

Discover the store:
```bash
sshya list --json
sshya show web --json
```

Diagnose connectivity and setup:
```bash
sshya test web --json
sshya doctor --probe --json
```

Logs and system checks:
```bash
sshya run web --json -- 'journalctl -u nginx -n 100 --no-pager'
sshya run web --json -- 'df -h / && free -m'
sshya run web --json -- 'cd /srv/app && git status --short'
```

Scripts and nested quoting (piped stdin reaches the remote command, so nothing needs escaping):
```bash
sshya run web --json -- 'bash -s' < ./check.sh
sshya run web --json -- 'docker exec -i app php' < ./query.php
```

Many hosts (CLI loop; MCP `run_on_many` does it in one call):
```bash
for h in web db cache; do sshya run "$h" --json -- uptime; done
```

Copy files (`--download`, `--recursive`, `--preserve`):
```bash
sshya copy web ./dist /var/www --json
sshya copy --download web /var/log/app.log ./ --json
```

First contact with a verified host:
```bash
sshya run web --accept-new-host-key --json -- hostname
```

## errorKind → what to do

| errorKind | Meaning | What to do |
| --- | --- | --- |
| `auth` | SSH authentication failed | Inspect user and key with `sshya show <alias> --json`; check the public key in `authorized_keys`. |
| `host-key` | Host is unknown to `known_hosts` | Verify the host, then retry with `--accept-new-host-key` or preload `known_hosts`. |
| `host-key-changed` | Server key differs from `known_hosts` | Verify out of band; if legitimate, run `ssh-keygen -R <host>` (or `[host]:port`). |
| `dns` | Hostname cannot be resolved | Fix the stored host (`sshya add <alias> <user>@<host> --force --json`) or local DNS. |
| `refused` | Connection refused | Check host, port, and sshd with `sshya show <alias> --json`. |
| `timeout` | Connection or command timed out | Narrow the command or raise `--timeout` / `--connect-timeout`. |
| `network` | Network dropped or unreachable | Retry or check local connectivity. |
| `tty` | Command needs a terminal (often sudo) | Retry with `--tty` (no secrets) or use `sudo -n`. |
| `sudo_password` | sudo requires a password | Configure NOPASSWD or use `sudo -n`; a password prompt cannot be answered. |
| `remote-permission` | Permission denied on the remote host | Fix remote permissions or use the right user. |
| `alias_not_found` | No stored connection matches | Check `sshya list --json` and `suggestions`; do not guess hosts. |

Other kinds: `key`, `algorithm`, `remote-command`, `remote`, `invalid_input`, `invalid-path`, `linked_connection`, and store errors (`store_invalid`, `io_error`, `store_locked`). Read the `hint`.

## If sshya's MCP server is available

Prefer its tools over shelling out: `read_remote_file`, `replace_in_remote_file`, `grep_remote`, `stat_remote`, `list_remote_dir`, `write_remote_file`, `copy_file`, `run_command`, and `run_on_many` (fleet fan-out with `only: "failures"` or `match`). Read the `sshya://guide` resource for conventions and the active policy (allowlists, read-only, lock-store). `secretFiles` replaces `--secret-file`; never put secrets in `command` or `stdin`. Use `acceptNewHostKey` only after verifying the host, and `tty: true` only when a terminal is required.
