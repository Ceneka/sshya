---
name: sshya
description: Use when you need to run commands, read/edit files, or check health on remote servers over SSH via the sshya CLI (or its MCP server). Use for remote troubleshooting, logs, disk and service checks, deploys, fleet-wide commands, and copying files to or from hosts stored as sshya connections.
---

# sshya for agents

sshya is `ssh` with the user's servers already configured: the alias supplies host, user, port, and key. Connections are pooled, so repeated calls are fast. Use it like ssh:

```bash
sshya list                                 # aliases; skip it when you already know the alias
sshya run web 'df -h / && free -m'         # stdout, stderr, and the exit code pass through
sshya run web 'bash -s' < script.sh        # piped stdin or a quoted heredoc needs no escaping
sshya run-many web,db,cache 'uptime'       # several hosts in parallel, one block per host
sshya copy web ./dist /srv/app -r          # upload; --download reverses the direction
```

- **Go straight to the command.** If you can guess the alias, run it: a wrong one fails with suggestions.
- **Each call is a fresh remote shell.** Put `cd` in the same command. Narrow long output remotely (`grep`, `tail -n`).
- **On failure, read the `Hint:` line** (stderr). It names the cause and the fix. Do not retry blindly.
- **Host keys:** `--accept-new-host-key` trusts a server on first contact. Use it only after the user or a trusted record has verified the host; otherwise report the server as reachable but unverified. Never bypass a *changed* host key: stop and tell the user.
- **Secrets** never go in the command. Pass a file, use single quotes, and add `--json`, which redacts the value from the output:
  `sshya run web --json --secret-file TOKEN=~/.token 'curl -H "Authorization: Bearer $TOKEN" https://api'`
- **Background jobs:** `'nohup cmd >>log 2>&1 </dev/null &'`, then check it in a second call.
- **Limits:** a call stops waiting after 120 s (`--timeout <seconds>`, 0 disables) and the remote command may still be running. No terminal: use `sudo -n`.
- **`--json`** is otherwise only for scripts that parse the result (`ok`, `exitCode`, `stdout`, `stderr`, `errorKind`, `hint`).

Connection problems: `sshya test web`, `sshya doctor --probe`.

If sshya's MCP server is available, prefer its tools (`run_command`, `run_on_many`, `read_remote_file`, `replace_in_remote_file`, `grep_remote`, ...); `secretFiles` replaces `--secret-file`. The same host key and secret rules apply (`acceptNewHostKey`).
