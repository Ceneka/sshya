# Security & guardrails

This guide explains how to scope down the MCP server, how read-only connections work, how host keys and secrets are handled, and what the guardrails deliberately do not protect against.

## Restricting the MCP server

Scope the server down before handing it to an LLM:

```json
{
  "mcpServers": {
    "sshya": {
      "command": "sshya",
      "args": ["mcp", "--aliases", "web,stg-*", "--read-only"]
    }
  }
}
```

The equivalent environment variables:

```sh
SSHYA_MCP_ALLOW='web,stg-*' SSHYA_MCP_READ_ONLY=1 sshya mcp
```

### `--aliases` / `SSHYA_MCP_ALLOW`

- Limits which aliases are exposed. Values are comma-separated and support simple `*` and `?` globs.
- Tools that target another alias fail with `errorKind: "alias_not_allowed"`.
- `list_connections` and `sshya://connections` only return allowed aliases.
- `add_connection` and `import_connections` can only create allowed aliases.
- Presence matters: an empty value (`--aliases ""`, `SSHYA_MCP_ALLOW=""`) denies every alias instead of exposing them all.
- This is an alias allowlist, not a host allowlist: without `--lock-store`, an allowed alias can be repointed to another host.

### `--read-only` / `SSHYA_MCP_READ_ONLY=1`

- Does not register `add_connection`, `update_connection`, `remove_connection`, `import_connections`, `write_remote_file`, or `replace_in_remote_file`.
- Restricts `copy_file` to `direction: "download"`.
- Refuses `secretFiles` on `run_command`/`run_on_many` (`errorKind: "read_only"`).
- `read_remote_file`, `list_remote_dir`, `grep_remote`, and `stat_remote` remain available.

### `--lock-store` / `SSHYA_MCP_LOCK_STORE=1`

- Only removes `add_connection`, `update_connection`, `remove_connection`, and `import_connections`.
- Remote execution and all file writes stay available, so an agent can still deploy while the connection store stays fixed.

### Comparison of the three MCP modes

| Capability | Default | `--lock-store` | `--read-only` |
| --- | --- | --- | --- |
| Connection list/inspect/test (`list_connections`, `get_connection`, `test_connection`, `print_ssh_command`) | yes | yes | yes |
| `add_connection`, `update_connection`, `remove_connection`, `import_connections` | yes | removed | removed |
| `run_command`, `run_on_many` | yes | yes | yes |
| `run_command`/`run_on_many` `secretFiles` | yes | yes | refused (`read_only`) |
| `read_remote_file`, `list_remote_dir`, `grep_remote`, `stat_remote` | yes | yes | yes |
| `write_remote_file`, `replace_in_remote_file` | yes | yes | removed |
| `copy_file` | uploads and downloads | uploads and downloads | downloads only |
| `report_issue` | only with `--feedback` | only with `--feedback` | only with `--feedback` |

`--aliases` composes with any of these modes and filters every tool and listing by alias.

## Read-only connections

A connection can be marked `readonly: true` to refuse `replace_in_remote_file`, `write_remote_file`, and `copy_file` uploads for that alias (`errorKind: "connection_readonly"`).

- `add_connection`, `update_connection`, and `import_connections` accept the flag.
- From MCP the flag is sticky: clearing it, overwriting it with `false`, or removing the connection is refused. Use the CLI (`sshya update` / `sshya remove`).
- The flag does not restrict `run_command` or `run_on_many`; it is not an SSH-level restriction.

## Host key policy

- Host keys are checked by OpenSSH by default, on the CLI and in MCP: non-interactive calls refuse a server that is not in `known_hosts` (`errorKind: "host-key"`). Verify the server first, then accept its key once. The CLI opts in to first-contact trust with `--accept-new-host-key`, and `--strict-host-key` forces an already-known key (`StrictHostKeyChecking=yes`).
- MCP tools use a tri-state `acceptNewHostKey`:
  - `true` — accepts new host keys on first contact (TOFU).
  - `false` — forces `StrictHostKeyChecking=yes`.
  - omitted — honors `SSHYA_HOST_KEY_CHECKING`, falling back to the OpenSSH default. Up to 0.11.1 it fell back to `accept-new`; set `SSHYA_HOST_KEY_CHECKING=accept-new` in the MCP server's environment to keep that.
- `SSHYA_HOST_KEY_CHECKING` accepts `strict`, `accept-new`, or `ask` (otherwise the OpenSSH default applies).
- A changed host key is reported as `host-key-changed`; verify out of band and, if legitimate, remove the old entry with `ssh-keygen -R <host>` (or `ssh-keygen -R [host]:port`). Do not disable host key checking blindly.

## Secrets

Pass secrets with `--secret-file NAME=/path` or `--secret-env NAME[=LOCALVAR]` on the CLI, or `secretFiles: { NAME: "/path" }` over MCP.

- Files are read locally, one trailing newline is stripped, and values are sent over SSH stdin in a length-prefixed preamble before the user's stdin. They are exported as `$NAME` in the remote shell and never appear in local or remote argv or `ps`.
- Use single quotes in the remote command (for example `'curl -H "Authorization: Bearer $TOKEN" https://api'`) so the remote shell expands `$NAME`.
- Captured `--json`/MCP output replaces secret values with `[REDACTED:NAME]` (values >= 4 bytes; multiline secrets also replace non-empty lines >= 8 bytes) and sets `secretsRedacted: true`. Streamed non-JSON output is not redacted.
- Limits: at most 16 secrets of 64 KiB each (no NUL bytes); names must match `^[A-Za-z_][A-Za-z0-9_]*$`, cannot start with `__sshya`, and cannot repeat.
- `--secret-env` errors if the local variable is unset. Secret file errors name the path, never the content.
- Piped stdin (`< file`) is still forwarded after the secret header in `--json` and non-TTY stdout runs; `--no-stdin` sends only the header and closes stdin.
- `--tty`/`tty: true` is incompatible with secrets and rejected with `errorKind: "invalid_input"` (a pty would echo the secret).
- Read-only MCP mode refuses `secretFiles` with `errorKind: "read_only"`.

## Copy guardrails

`copy`/`copy_file` refuse a local path that scp would reinterpret as a remote target (`host:path`) or that starts with `-`, returning `errorKind: "invalid-path"`. This means a read-only download cannot be turned into an upload to another host or tricked into an option injection.

## What read-only does NOT do

Read-only mode guards the sshya store against MCP mutations and the remote host against uploads (including `run_command`/`run_on_many` `secretFiles`). It does **not** sandbox anything:

- `run_command` and `run_on_many` still execute arbitrary commands with the SSH user's permissions, and can change anything that user can.
- `copy_file` downloads still write local files at the caller-chosen path.
- `--aliases` filters aliases, not hosts: without `--lock-store`, an allowed alias can be added or repointed to another host.
- `readonly: true` on a connection does not restrict `run_command`/`run_on_many`.

Treat `--read-only` as protection for the sshya store and remote filesystem writes, not as a security boundary around the remote command channel or local disk.

## Store integrity

The connection store is written atomically (temp file in the same directory, `fsync`, then rename) under `<db>.lock` with stale-lock recovery, so a crash or concurrent invocation cannot leave a truncated store; unparsable stores are never overwritten.

## See also

- [mcp.md](./mcp.md) — MCP setup, tools, and agent feedback.
- [agents.md](./agents.md) — CLI/JSON behavior, errors, and secrets flags.
- [configuration.md](./configuration.md) — environment variables and file locations.
