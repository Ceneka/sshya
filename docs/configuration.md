# Configuration

This reference lists every environment variable, where sshya stores its files, and the JSON format of a stored connection.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `SSHYA_DB` | `~/.sshya/sshm.json` | Alternate connection store |
| `SSHYA_JSON` | unset | `1` makes every command emit JSON |
| `SSHYA_REUSE` | on | `0` disables ControlMaster pooling |
| `SSHYA_CONTROL_PERSIST` | `300` | Seconds a pooled master stays alive |
| `SSHYA_CONTROL_DIR` | `$XDG_RUNTIME_DIR/sshya-<uid>/pool` | Socket directory |
| `SSHYA_MAX_OUTPUT` | `16384` | Default CLI/JSON per-stream capture cap (supports `64k`); MCP caps are separate |
| `SSHYA_SPILL` | on | `0` disables saving full output from truncated captures (CLI `run --json`, MCP `run_command`/`run_on_many`, `grep_remote`; runs with secrets never spill) |
| `SSHYA_SPILL_DIR` | `$XDG_RUNTIME_DIR/sshya-<uid>/out` | Directory for saved truncated outputs (0600 in 0700) |
| `SSHYA_SPILL_MAX` | `64m` | Per-stream cap on the saved spill copy (then `spillTruncated: true`) |
| `SSHYA_SPILL_TTL` | `86400` | Seconds before saved outputs are cleaned up (`0` disables age cleanup) |
| `SSHYA_HOST_KEY_CHECKING` | ssh default | `strict`, `accept-new`, or `ask`; applies to the CLI and MCP |
| `SSHYA_SSH_BIN` / `SSHYA_SCP_BIN` | `ssh` / `scp` | Alternate binaries |
| `SSHYA_MCP_ALLOW` | unset | Alias allowlist for `sshya mcp` (comma-separated, supports `*`/`?` globs; an empty value denies every alias) |
| `SSHYA_MCP_READ_ONLY` | unset | `1` removes MCP tools that mutate the store or write files |
| `SSHYA_MCP_LOCK_STORE` | unset | `1` removes add/update/remove/import but keeps remote execution and file writes |
| `SSHYA_MCP_FEEDBACK` | unset | `1` enables the opt-in `report_issue` tool (see [Agent feedback](./mcp.md#agent-feedback-opt-in)) |
| `SSHYA_MCP_LARGE_RESPONSE` | `16384` | With feedback on, replies at least this many bytes get a size note |
| `SSHYA_LINK_URL` / `SSHYA_LINK_TOKEN` | unset | Override the lazybackup link URL/token from `link.json` |
| `SSHYA_CF_ACCESS_CLIENT_ID` / `SSHYA_CF_ACCESS_CLIENT_SECRET` | unset | Cloudflare Access service token for the link |
| `SSHYA_LINK_TTL` | `300` | Seconds before auto-sync refreshes linked connections (`0` disables) |
| `SSHYA_LINK_AUTO` | on | `0` disables auto-sync (manual `sshya sync` still works) |
| `SSHYA_LINK_BACKGROUND` | on | `0` restores the old blocking refresh before CLI commands (after the first sync, auto-sync runs detached by default) |
| `SSHYA_LINK_AUTHORIZE` | on | `0` disables having lazybackup install this machine's sshya key (same as `sshya link set --no-authorize`) |

`SSHYA_MCP_ALLOW`, `SSHYA_MCP_READ_ONLY`, `SSHYA_MCP_LOCK_STORE`, and `SSHYA_MCP_FEEDBACK` are the environment equivalents of `sshya mcp` flags; explicit flags win.

## File locations

All paths are relative to the directory of the connection store (`~/.sshya` by default; `SSHYA_DB` changes both the store path and this directory).

| Path | Contents |
| --- | --- |
| `~/.sshya/sshm.json` | Connection store: a plain JSON array of connections (see below). Also `<db>.lock` while a writer holds the lock. |
| `~/.sshya/link.json` | lazybackup link configuration (URL, token, Cloudflare Access service token, TTL, key map, authorization setting), mode 0600. |
| `~/.sshya/link-state.json` | lazybackup sync history and backoff state (`lastSyncAt`, `lastAttemptAt`, `lastError`, `lastAliasMissAt`, `authorizeFailures`), mode 0600. |
| `~/.sshya/reports.jsonl` | Opt-in agent problem reports (one JSON object per line), mode 0600; created only when feedback is enabled and used. |
| `~/.sshya/keys/id_ed25519` (+ `.pub`) | Device key sshya generates when a linked server has no usable local key; also created/used by `sshya link`. |
| `$XDG_RUNTIME_DIR/sshya-<uid>/pool` | ControlMaster sockets for warm connections (mode 0700). Overridden by `SSHYA_CONTROL_DIR`; falls back to the temp directory when `XDG_RUNTIME_DIR` is unset. |
| `$XDG_RUNTIME_DIR/sshya-<uid>/out` | Saved full streams (`o<id>.stdout`/`.stderr`) and metadata (`.json`) for truncated captures, mode 0600 in a 0700 directory (`SSHYA_SPILL_DIR` overrides). |

Both link files and the store are written atomically with restrictive permissions; a corrupt JSON file is left in place and repaired by the next successful write.

## Connection JSON format

The store (and `sshya export`) is a JSON array of connection objects:

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | number | yes (exported) | Numeric connection id. |
| `alias` | string | yes | Short name used by every command. |
| `user` | string | yes | SSH username. |
| `host` | string | yes | Hostname or IP address. |
| `key_path` | string | no | Path to the private key (`~` expanded). |
| `port` | string | no | SSH port as a string (omitted when no port). |
| `remote_path` | string | no | Default remote working directory (`cd` target for `run`; base for relative copy paths). |
| `lastUsed` | number | no | Timestamp updated by usage tracking (used for sorting/picker order). |
| `readonly` | boolean | no | When `true`, MCP refuses `replace_in_remote_file`, `write_remote_file`, and `copy_file` uploads for this alias. |
| `link` | object | no | Present for connections managed by a linked lazybackup instance. |

The optional `link` object has:

| Field | Type | Description |
| --- | --- | --- |
| `source` | `"lazybackup"` | Source of the managed entry. |
| `id` | string | lazybackup server id. |
| `name` | string | Display name in lazybackup (used to derive the slugified alias). |
| `auth` | `"key" \| "password"` | Auth type reported by lazybackup (password servers cannot run in BatchMode). |
| `localKey` | boolean | `true` once `key_path` was overridden locally; sync stops touching it. |
| `deviceKey` | string | Fingerprint (`SHA256:…`) of this machine's sshya key installed by lazybackup. |

Example for import:

```json
[
  {
    "alias": "web",
    "user": "root",
    "host": "203.0.113.10",
    "port": "2222",
    "key_path": "~/.ssh/id_ed25519",
    "remote_path": "/srv/app"
  },
  {
    "alias": "db",
    "user": "deploy",
    "host": "198.51.100.20",
    "readonly": true
  }
]
```

`id` and `lastUsed` are optional when importing; sshya assigns or preserves them. Unknown fields and invalid values are rejected during import validation.

## See also

- [getting-started.md](./getting-started.md) — importing and exporting connections.
- [lazybackup.md](./lazybackup.md) — link configuration and sync behavior.
- [security.md](./security.md) — what the MCP allowlist and read-only flags actually guard.
