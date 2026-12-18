# sshya documentation

Short index of the documentation in this folder. The project overview lives in the top-level [README](../README.md).

- [getting-started.md](./getting-started.md) — install, add connections, connect, copy files, manage/import/export/test connections, and run `doctor`.
- [agents.md](./agents.md) — calling `sshya run` from agents and scripts: execution model, pooling, bounded JSON output, error kinds, timeouts, stdin, and secrets.
- [mcp.md](./mcp.md) — MCP server setup for Claude Code, Desktop/Cursor, and Codex, the tool reference, responses, remote file tools, and agent feedback.
- [security.md](./security.md) — restricting the MCP server, read-only connections, host keys, secrets, copy guardrails, and the limits of read-only mode.
- [configuration.md](./configuration.md) — environment variables, file locations, and the connection JSON format.
- [lazybackup.md](./lazybackup.md) — linking sshya to a lazybackup server, auto-sync, and how remote servers map to local connections.
- [troubleshooting.md](./troubleshooting.md) — common fixes and the `sshya doctor` diagnostic.
- [development.md](./development.md) — technology stack, architecture, implementation notes, and the Bun development workflow.

## See also

- [getting-started.md](./getting-started.md) — start here if you are new to sshya.
- [agents.md](./agents.md) — start here if you are wiring sshya into an agent.
