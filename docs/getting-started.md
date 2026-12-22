# Getting started with sshya

This guide covers installing sshya, saving your first SSH connections, connecting interactively, copying files, and maintaining the connection store.

## Installation

The published package is plain ESM JavaScript with a `#!/usr/bin/env node` shebang, so it runs on **Node.js >= 20** without Bun.

```bash
npm install -g sshya       # installs the `sshya` and `s` commands
```

Bun users can install the same package with `bun add -g sshya`.

A global install is the recommended setup, for the terminal and for [MCP clients](./mcp.md#client-setup): commands start right away and `sshya upgrade --yes` updates it. To try sshya without installing it, run `npx -y sshya --help` or `bunx sshya --help`; `npx` adds up to about a second to every start.

Installing exposes two commands: `sshya` for management, and `s` as a shortcut to connect. No shell rc changes are required.

### Native binary (experimental)

With Bun 1.5 or newer you can compile the installed package into a native executable that starts in about 10 ms and needs neither Node.js nor Bun to run. It takes about 70 MB:

```bash
bun add -g sshya
bun compile --trim ~/.bun/install/global/node_modules/sshya/dist/index.js --outfile ~/.local/bin/sshya
```

Bun's ahead-of-time compiler is still experimental, and `sshya upgrade` does not update the binary: after each update, run both commands again. The `s` shortcut keeps running the JavaScript package. Make sure `~/.local/bin` comes before `~/.bun/bin` in your `PATH`.

## Add your first connection

Run `sshya add` with no arguments in a terminal to walk through an interactive prompt for the alias, user, host, port, key path, and remote working directory:

```bash
sshya add
```

Interactive prompts require a TTY. In scripts and agents, pass the fields on the command line:

```bash
sshya add web root@203.0.113.10 --port 2222 --key ~/.ssh/id_ed25519 --json
```

Options for `add` (aliases: `create`, `new`):

| Option | Purpose |
| --- | --- |
| `-u, --user <user>` | SSH username (alternative to `user@` in the target) |
| `-H, --host <host>` | Hostname or IP address (alternative to `user@host` target) |
| `-p, --port <port>` | SSH port |
| `-k, --key <path>` | Path to the private key |
| `-r, --remote-path <path>` | Default remote working directory |
| `-f, --force` | Replace a connection with the same alias (idempotent add) |
| `--test` | Test connectivity after saving |
| `--json` | Machine-readable JSON output |

An empty port (left blank in the prompt, or `--port ''`) is normalized to "no port". With no TTY, a missing alias or field is an error rather than a hang.

## Connect

```bash
s                      # interactive picker (type to filter)
s my-server            # connect by alias
sshya connect          # same picker
sshya connect my-server
```

`connect` also has the aliases `ssh` and `go`. `s` and `sshya connect` use the built-in fuzzy picker. If you prefer fzf:

```bash
sshya fzf
```

That requires `fzf` on your PATH. After you pick an entry, it runs the same in-process `connect` flow and spawns your system `ssh` with inherited stdio.

Exact alias matches always win. Fuzzy matching (the same search as the interactive picker) only applies for interactive TTYs outside JSON mode.

## Copy files

Use stored connections for `scp` uploads and downloads:

```bash
sshya copy my-server ./local.txt /tmp/remote.txt
sshya copy ./local.txt /tmp/remote.txt              # interactive connection picker
sshya copy --download my-server /tmp/remote.txt ./
sshya copy --recursive my-server ./dist /var/www
```

The `copy` command also works as `sshya sc` or `sshya scp`.

Options for `copy`:

- `-d, --download` — copy from the remote host to a local destination.
- `-r, --recursive` — copy directories recursively.
- `-p, --preserve` — preserve modification times, access times, and modes.
- `--timeout <seconds>` — abort the transfer after this many seconds (`0` disables the 300 s default for non-interactive copies).
- `--no-reuse` — open a fresh connection instead of reusing the pooled one.
- `--accept-new-host-key` / `--strict-host-key` — host key policy.
- `--json` — machine-readable JSON output.

Relative remote paths are resolved from the connection's saved remote working directory (`remote_path`) when one is configured. Copies use the SFTP protocol where available, so remote paths are treated literally. Local operands that look like another remote host (`host:path`) or start with `-` are refused so a download cannot be reinterpreted as an upload.

## Manage connections

### List and show

```bash
sshya list                 # list connections (alias: ps)
sshya list --oneline       # each connection as ssh args on one line
sshya list --json
sshya show web             # ready-to-run SSH commands (aliases: inspect, get)
sshya show web --json
```

`list --names` includes the alias as the first tab-separated column with `--oneline`.

### Update and remove

```bash
sshya update web --port 2200 --remote-path /srv/app
sshya update web --new-alias prod
sshya update web --port ''         # clear a stored port
sshya remove web                    # alias: delete
```

`update` accepts the same connection fields as `add` (`--user`, `--host`, `--port`, `--key`, `--remote-path`), plus `--new-alias` and `--test`.

### Print

`sshya print` outputs a complete, shell-quoted `ssh` command, safe to copy or `eval`:

```bash
sshya print my-server
# ssh -p 2222 -t -i ~/.ssh/key ... user@host 'cd -- /srv/app && exec "$SHELL" -l'
eval "$(sshya print my-server)"
```

The `cd` part only appears when the connection has a remote path.

Use `--json` for structured output.

### Import and export

Connections are stored as a plain JSON array, so backup and bulk provisioning are straightforward:

```bash
sshya export backup.json
sshya export -                       # JSON to stdout
sshya import backup.json --strategy overwrite
cat connections.json | sshya import - --strategy overwrite --json
```

`import` validates every entry before writing. `--strategy` accepts `ask` (default), `skip`, `overwrite`, or `error`. With `error`, any invalid entry, duplicate, or conflict aborts before anything is written. Linked lazybackup connections are skipped locally (`linked_connection`). See [configuration.md](./configuration.md) for the connection JSON format.

### Test a connection

```bash
sshya test web
sshya test web --json
```

`test` exits non-zero on failure and reports stderr plus a hint. Options: `--timeout <seconds>` (default 5), `--no-reuse`, `--accept-new-host-key`, `--strict-host-key`, `--json`.

### Diagnose your setup

```bash
sshya doctor
sshya doctor --json
sshya doctor --probe --accept-new-host-key
```

`doctor` checks the local SSH setup (`ssh`/`scp` binaries), stored keys, ssh agent, connection store, and pool. With `--probe` it runs `true` on every stored connection in parallel to check reachability. Also available: `--timeout <seconds>` (probe timeout, default 5), `--accept-new-host-key`, and `--json` for a single diagnostic document. Every JSON error includes an `errorKind` and `hint`.

## See also

- [agents.md](./agents.md) — running commands non-interactively from agents and scripts.
- [troubleshooting.md](./troubleshooting.md) — common failures and fixes.
- [configuration.md](./configuration.md) — environment variables and file locations.
