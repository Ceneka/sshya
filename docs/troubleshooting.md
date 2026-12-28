# Troubleshooting

This guide lists fixes for common sshya problems and explains what `sshya doctor` checks.

## Common problems

- **`s` is not found** — reinstall or relink the package so both bins (`sshya` and `s`) are on your PATH.
- **`s` still opens an old fzf shell function** — remove the `s()` snippet from `~/.zshrc` or `~/.bashrc` so the installed binary is used.
- **`sshya fzf` fails** — install `fzf` on your PATH or use `s` / `sshya connect` instead.
- **The port or key path is ignored** — verify the connection with `sshya test <alias>`.
- **`Host key verification failed`** — verify the host out of band, then retry once with `sshya run <alias> --accept-new-host-key ...` (or `sshya test <alias> --accept-new-host-key`; `acceptNewHostKey: true` in MCP). Use `ssh-keygen -R <host>` (or `[host]:port`) if the key legitimately changed.
- **`Permission denied (publickey)`** — run `sshya show <alias> --json` and confirm the stored user/key; ensure the public key is in the remote `~/.ssh/authorized_keys`.
- **First command is slow, later ones fast** — that is the pool working. `sshya pool list --json` shows active masters; `sshya pool close <alias>` drops one.
- **A command that starts a background job** — sshya returns 2 s after the main shell ends and output stops, with `backgroundJob: true`. With `--tty` or a script piped through stdin it cannot tell, so redirect the whole group: `(cd /app && exec worker) >log 2>&1 </dev/null &`.
- **A remote command hangs or times out** — non-interactive `run` calls time out after 120 s by default and exit `124`; adjust with `--timeout <seconds>` (`0` disables). On timeout only the local SSH client is killed; the remote command may still run.
- **An agent cannot mutate the store or write files over MCP** — check whether the server was started with `--read-only`, `--lock-store`, or `--aliases`, or whether the connection has `readonly: true`. See [security.md](./security.md).
- **A linked lazybackup connection cannot be edited or removed** — alias/user/host/port changes and removal return `linked_connection`; make those changes in the lazybackup web UI. Locally you can still update `key_path`, `remote_path`, and `readonly`.
- **Secrets fail or `--tty` is rejected** — secrets cannot be combined with `--tty`/`tty: true` (`invalid_input`). Check the 16-value / 64 KiB limits, the `^[A-Za-z_][A-Za-z0-9_]*$` name rule, and that the local env var or file exists. See [security.md](./security.md#secrets).

## Doctor

Run `sshya doctor --probe --json` for a single diagnostic document covering binaries, keys, agent, pool, and reachability. Every JSON error includes an `errorKind` and `hint`.

```bash
sshya doctor
sshya doctor --json
sshya doctor --probe
sshya doctor --probe --json
```

`doctor` checks the `ssh` and `scp` binaries, stored keys, the ssh agent, the connection store, and the pool. With `--probe` it runs `true` on every stored connection in parallel to test reachability. Options:

- `--probe` — probe every stored connection.
- `--timeout <seconds>` — probe timeout (default 5).
- `--accept-new-host-key` — trust every unknown host key while probing (TOFU); only for hosts you have verified.
- `--json` — machine-readable output.

## See also

- [getting-started.md](./getting-started.md) — basic usage and connection management.
- [agents.md](./agents.md) — error kinds, timeouts, and scripting notes.
- [lazybackup.md](./lazybackup.md) — linked connection behavior.
