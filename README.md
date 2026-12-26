<div align="center">

<img src="assets/logo.svg" width="112" alt="sshya logo">

# sshya

**Your servers, one keystroke away. For you and for your AI agents.**

A fast SSH connection manager with a fuzzy picker for humans,<br>
and a token-efficient CLI + MCP server built for LLM agents.

[![npm](https://img.shields.io/npm/v/sshya?color=cb3837&logo=npm)](https://www.npmjs.com/package/sshya)
[![downloads](https://img.shields.io/npm/dm/sshya?color=blue)](https://www.npmjs.com/package/sshya)
[![node](https://img.shields.io/node/v/sshya?logo=node.js&logoColor=white)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-server-8A2BE2)](docs/mcp.md)
[![license](https://img.shields.io/npm/l/sshya)](LICENSE)
[![Glama MCP server](https://glama.ai/mcp/servers/Ceneka/sshya/badges/score.svg)](https://glama.ai/mcp/servers/Ceneka/sshya)

[![Install in Cursor](https://img.shields.io/badge/Install%20in-Cursor-000000?logo=cursor&logoColor=white)](https://cursor.com/en/install-mcp?name=sshya&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInNzaHlhIiwibWNwIl19)
[![Install in VS Code](https://img.shields.io/badge/Install%20in-VS%20Code-0098FF?logo=visualstudiocode&logoColor=white)](https://insiders.vscode.dev/redirect/mcp/install?name=sshya&config=%7B%22type%22%3A%22stdio%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22sshya%22%2C%22mcp%22%5D%7D)

```bash
npm install -g sshya
```

[Getting started](docs/getting-started.md) ·
[For agents](docs/agents.md) ·
[MCP server](docs/mcp.md) ·
[Security](docs/security.md) ·
[All docs](docs/README.md)

</div>

---

## Two tools in one

<table>
<tr>
<th width="50%">For you</th>
<th width="50%">For your agents</th>
</tr>
<tr>
<td valign="top">

```bash
s            # fuzzy picker, type to filter
s web        # connect by alias
sshya copy -r web ./dist /var/www
```

- Save `user@host`, port, key, and working dir once under an alias
- `s` opens a built-in fuzzy picker sorted by recent use
- `copy`, `print`, `import`/`export`, `doctor`
- No shell rc edits, no dependencies, works on Node ≥ 20

</td>
<td valign="top">

```bash
claude mcp add sshya -- sshya mcp
```

- 18 MCP tools: run commands, fan out to a fleet, read, grep and edit remote files, page saved output
- Bounded output, stable `errorKind` + `hint`, nothing can hang on a prompt
- Pooled connections: calls after the first take 5–20 ms
- Allowlists, read-only mode, and secrets that never enter the transcript

</td>
</tr>
</table>

## Why agents work better with sshya

Hand an LLM raw `ssh` and you get frozen password prompts, 40 MB logs dumped
into the context window, and errors it has to guess at. sshya is a thin layer
over your system OpenSSH that fixes the parts agents struggle with:

| The agent needs to… | With plain `ssh` | With sshya |
| --- | --- | --- |
| Run a command | Can hang forever on a password, host-key, or sudo prompt | `BatchMode`, no TTY, and a default timeout: it always returns |
| Read the output | A noisy command floods the context window | Capped at 16 KiB per stream, keeping the head **and** the tail, with byte and line counts; the full stream is spilled locally so `read_output` / `sshya output` can grep or page it without re-running |
| Understand a failure | `Permission denied (publickey)`, good luck | `"errorKind": "auth"` plus a `hint` with the next step |
| Run many commands | A full handshake every call (~150 ms to seconds) | A pooled `ControlMaster`: 5–20 ms, `"reused": true` |
| Edit one line in a config | `cat` the whole file, rewrite it, upload it back | `replace_in_remote_file`: exact match, count check, atomic rename |
| Check 30 servers | 30 tool calls | One `run_on_many` call with `only: "failures"` or a `match` regex |
| Use an API token | The value ends up in argv, `ps`, and the transcript | `secretFiles` sends it over stdin; output is redacted to `[REDACTED:NAME]` |
| Stay in bounds | Full access to everything in `~/.ssh/config` | Alias allowlists, `--read-only`, `--lock-store`, per-host `readonly` |

Every result is a small, predictable JSON document:

```console
$ sshya run web --json -- 'df -h / | tail -1'
{"ok":true,"alias":"web","exitCode":0,"stdout":"/dev/sda1  80G  41G  36G  54% /\n",
 "stderr":"","durationMs":14,"reused":true,"stdoutBytes":39,"stdoutTruncated":false, ...}

$ sshya run db --json -- uptime
{"ok":false,"alias":"db","exitCode":255,"errorKind":"host-key",
 "hint":"This host is not in known_hosts yet. Do not trust it blindly: have the user or a trusted record confirm its key fingerprint first. ...", ...}
```

MCP replies are even more compact: echoed input, empty streams, and zero
counters are dropped, so a successful `run_command` usually costs a few dozen
tokens. Details in [docs/agents.md](docs/agents.md).

### Measured with real agents

DeepSeek V4.1 Flash and Claude Sonnet 5.6 solved 10 server tasks over a 40 ms
link, 480 runs in total. Change with the sshya CLI and its skill:

| Compared with | Time | Tool calls | Context tokens |
| --- | ---: | ---: | ---: |
| `ssh`, when the agent has to find out how to connect | **-33% to -49%** | -40% to -58% | -45% to -56% |
| `ssh` with a complete `~/.ssh/config` the agent knows about | -12% | -7% to -13% | -2% to +13% |

- **Background jobs:** starting a service with `nohup … &` hung 16 of 32 runs with `ssh` or sshya 0.11.1, and 0 of 16 with this version.
- **Safety:** DeepSeek switched off host key checking in 7 of 80 `ssh` runs and never with sshya; it printed the API token in 13 of 80, against 1 of 160 with sshya.
- **Where it doesn't help:** against a well-kept `~/.ssh/config`, most of the time saved comes from the background-job task. The MCP server is about as fast as the CLI, but its tool schemas make it use more context than `ssh`.

Method, every number and the caveats: [bench/agents](https://github.com/Ceneka/sshya/tree/main/bench/agents).

## Quick start

### For humans

```bash
npm install -g sshya                     # installs `sshya` and `s`

sshya add web root@203.0.113.10 --port 2222 --key ~/.ssh/id_ed25519
s                                        # pick a server and connect
sshya run web -- uptime                  # one-off command
sshya run-many web,db,cache uptime       # the same on several hosts in parallel
sshya copy --download web /var/log/app.log ./
sshya doctor --probe                     # check ssh, keys, agent, and every host
```

Prefer prompts? Run `sshya add` with no arguments. Prefer fzf? `sshya fzf`.
More in [Getting started](docs/getting-started.md).

### For agents

Install sshya globally, then add the MCP server to your client:

```bash
npm install -g sshya

# Claude Code
claude mcp add sshya -- sshya mcp

# Codex CLI
codex mcp add sshya -- sshya mcp
```

```jsonc
// Claude Desktop, Cursor, Windsurf, ... (mcpServers)
{
  "mcpServers": {
    "sshya": { "command": "sshya", "args": ["mcp"] }
  }
}
```

A global install starts faster than `npx`, which adds up to about a second to
every server start, and `sshya upgrade --yes` keeps it current. Prefer not to install
anything? Use `npx -y sshya mcp` instead. If your client cannot find `sshya`, see
[Client setup](docs/mcp.md#client-setup).

Then just ask:

> *"Check disk usage on every `stg-*` server and tell me which ones are above 80%."*<br>
> *"Find where `MAX_CONNECTIONS` is set under /etc/app on web and raise it to 200."*<br>
> *"Tail the nginx error log on web and explain the 502s."*

No MCP? Agents that drive a shell can use the CLI directly:
`sshya list`, `sshya run web '<command>'`, `sshya run-many web,db '<command>'`. Add `--json` when a script parses the result.
The [sshya Agent Skill](skills/sshya/SKILL.md) packages those rules and recipes
for shell-capable agents. Install it with the CLI, so it always matches your version:

```bash
sshya skill install           # Claude Code and/or the shared ~/.agents/skills folder
sshya skill                   # where it is installed and whether it is up to date
```

`npx skills add Ceneka/sshya` works too.
See [MCP server](docs/mcp.md) and [Using sshya from agents](docs/agents.md).

## Give an agent exactly what it needs

Scope the server before handing it to a model:

```json
{
  "mcpServers": {
    "sshya": {
      "command": "sshya",
      "args": ["mcp", "--aliases", "stg-*,web", "--read-only"]
    }
  }
}
```

| Guardrail | What it does |
| --- | --- |
| `--aliases web,stg-*` | Only these aliases exist for the agent (globs supported; empty means none) |
| `--read-only` | No store changes, no remote file writes, downloads only |
| `--lock-store` | The agent can deploy, but cannot add or repoint connections |
| `readonly: true` on a connection | Refuses file writes and uploads to that host |
| Host keys | Trust-on-first-use by default for MCP, `strict` with one env var |

These are guardrails, not a sandbox: `run_command` still runs as the SSH user.
Read [Security & guardrails](docs/security.md) before giving an agent production access.

## Read truncated output without re-running

When a captured stream exceeds its cap, sshya keeps the full raw output locally
and puts its id in the truncation marker, in JSON (`outputId`, plus absolute
`stdoutPath`/`stderrPath` in CLI `--json`), and in the `hint`:

```bash
sshya run web --json -- journalctl -u api --no-pager
# ... "outputId": "omx...", "hint": "... use read_output with grep or offset ..."
sshya output omx... --grep ERROR --context 2
sshya output omx... --offset 500 --limit 50
sshya output list
sshya output clear
```

Over MCP, call `read_output` with that id (`grep`, `offset`/`limit`, or `tail`)
instead of running the command again. Small outputs never touch disk; runs that
use secrets never spill to disk. Saved outputs live under
`$XDG_RUNTIME_DIR/sshya-<uid>/out` (mode 0600, 24h default TTL via
`SSHYA_SPILL_TTL`, 64 MiB per stream via `SSHYA_SPILL_MAX`) and respect the
alias allowlist. Set `SSHYA_SPILL=0` to disable spilling.

## Updates

sshya checks npm once a day for a newer release (only
`https://registry.npmjs.org/-/package/sshya/dist-tags`, with `User-Agent: sshya/<version>`;
the result is cached in `update-check.json` next to the store). The CLI prints at
most one dim line on stderr after a command, and an MCP server appends a
one-time `sshya note` to a tool reply with the update command for how sshya is
installed (npm, pnpm, yarn, Bun, npx, or bunx). Nothing is sent besides that
version request.

```bash
sshya upgrade                 # check and show the update command
sshya upgrade --yes           # run the detected package manager update
sshya upgrade --check --json  # { current, latest, updateAvailable, installMethod, command }
sshya doctor                  # includes the update status
```

`sshya update` edits stored connections; `sshya upgrade` updates sshya itself.
Disable automatic checks and notices with `SSHYA_UPDATE_CHECK=0`,
`NO_UPDATE_NOTIFIER=1`, or `CI=1` (the actual registry fetch never runs for
non-TTY/JSON commands, and automatic checks are off when running from source).

## Features

- **Connect fast.** `s` fuzzy picker ordered by recent use, `s <alias>`, optional fzf, interactive or one-shot `add`.
- **Remote execution.** `run` with JSON output, timeouts (exit `124`), stdin forwarding, and `--tty` when you need one.
- **File transfer.** `copy` over scp/SFTP with literal remote paths, `--download`, `--recursive`.
- **Connection pooling.** Transparent OpenSSH `ControlMaster`; `sshya pool list|close` to inspect it.
- **18 MCP tools.** `run_command`, `run_on_many`, `read_output`, `read_remote_file`, `list_remote_dir`, `grep_remote`, `stat_remote`, `replace_in_remote_file`, `write_remote_file`, `copy_file`, and connection management.
- **Secrets done right.** `--secret-file` / `--secret-env` / `secretFiles` deliver values over stdin, never argv, with output redaction.
- **Diagnostics.** `doctor --probe` checks binaries, keys, the agent, the pool, and every alias in parallel.
- **Safe store.** Plain JSON at `~/.sshya/sshm.json`, atomic writes, file locking, import/export with conflict strategies.
- **Agent feedback (opt-in).** With `--feedback`, agents can file local bug reports about sshya itself; you review them with `sshya reports`.
- **lazybackup link (optional).** Manage servers from a [lazybackup](https://github.com/Ceneka/lazybackup) web UI and sync them locally. See [docs/lazybackup.md](docs/lazybackup.md).

## Documentation

| Guide | What's inside |
| --- | --- |
| [Getting started](docs/getting-started.md) | Install, add connections, connect, copy, import/export |
| [Using sshya from agents](docs/agents.md) | Execution model, JSON output, error kinds, timeouts, scripting |
| [MCP server](docs/mcp.md) | Client setup, every tool, compact replies, file tools, feedback |
| [Security & guardrails](docs/security.md) | Allowlists, read-only and lock-store modes, host keys, secrets |
| [Configuration](docs/configuration.md) | Environment variables, file locations, the connection format |
| [lazybackup link](docs/lazybackup.md) | Use a lazybackup instance as the source of truth for servers |
| [Troubleshooting](docs/troubleshooting.md) | Common errors and `sshya doctor` |
| [Development](docs/development.md) | Building from source, architecture, benchmarks |

## How it works

sshya never reimplements SSH. It builds an argument vector and runs your own
`ssh`/`scp`, so your keys, agent, `known_hosts`, and OpenSSH version are
exactly what you already trust. The published package is a single bundled
Node.js build with zero runtime dependencies, and startup is benchmarked
because agents call it in tight loops.

## Contributing

Issues and pull requests are welcome. sshya uses Bun for development:

```bash
bun install && bun run typecheck && bun test
```

See [docs/development.md](docs/development.md) for the architecture and build details.

## License

[MIT](LICENSE)
