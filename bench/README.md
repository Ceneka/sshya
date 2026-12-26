# sshya context-cost bench

Reproducible measurements of what `sshya` costs an LLM agent in context and
tool calls. This directory is research only: it does not change product code.

The narrative report with numbers and recommendations is
[`REPORT.md`](./REPORT.md).

[`agents/`](./agents/README.md) is a separate benchmark with real LLM agents and real
sshd servers (Docker): plain ssh vs the sshya CLI and MCP.

## Run

```bash
cd bench
bun install        # gpt-tokenizer, used for real BPE counts
./run-all.sh
```

Requires Bun >= 1.2. `run-all.sh` writes `bench/results/*.json` and prints the
same tables that appear in the report.

## What is measured

| Script | Measures |
| --- | --- |
| `01-fixed-cost.ts` | `initialize.instructions`, `tools/list` (per tool: description + schema), `resources/list`, and `sshya://guide` |
| `02-call-cost.ts` | Response size for `run_command` (tiny, 64 KiB log at several caps), `run_on_many` (10/50 hosts, all/failures/match), `test_connection`, `list_connections` (5/50), failures (auth, host key, timeout), `get_connection`, `write_remote_file` (whole-file and atomic), and the four structured file tools |
| `03-latency.ts` | Process-spawn floor vs `executeSshCommand` vs MCP round trip; 10-host fan-out; 64 KiB capture at the 8 KiB head+tail default |
| `04-ergonomics.ts` | Realistic agent tasks with the final tool mix (structured file tools included), compared against the original 0.6.0 totals from `REPORT.md` §4 |
| `05-stdin-epipe.ts` | Child-process reproduction of unhandled EPIPE when ssh exits without draining stdin |
| `06-hot-path.ts` | Per-call wall time for `sshya run` and each MCP tool against a real local sshd with a warm ControlMaster, plus the deterministic number of `execve` calls per call (client and remote processes) |
| `07-parallel.ts` | Parallel agent bursts against a real local sshd: MCP `run_command` serial vs `Promise.all`, mixed read-only tools, cold bursts (sshd auth count and "disabling multiplexing" stderr), `run_on_many` vs parallel calls, and ~1 MiB log truncation recovery (baseline vs `read_output` when the feature exists) |

## Method

- **Real server.** Every MCP measurement calls the actual `createMcpServer()`
  through the SDK's `InMemoryTransport` + `Client`. Numbers are not simulated
  from source text.
- **Fake ssh only.** `SSHYA_SSH_BIN` points at `bench/lib/harness.ts`'s shell
  script. It emits fixture stdout/stderr and exit codes keyed by the host in the
  `user@host` argument. It never opens a socket. The structured file tools need
  real `sed`/`awk`/`grep`/`stat`/`cksum`, so those scenarios set
  `FAKE_SSH_EXEC=1`: the fake executes the remote command locally through
  `sh -c` against files under the bench temp dir. Still no socket and no
  network; the e2e suite covers the same tools against a real local sshd.
- **Isolated state.** `SSHYA_DB`, `SSHYA_CONTROL_DIR`, and `FAKE_SSH_DIR` live
  under a fresh `/tmp/opencode/sshya-bench-*` directory. `~/.sshya` and `~/.ssh`
  are never touched.
- **Tokens.** `gpt-tokenizer` 3.4.0 with the `o200k_base` encoding (GPT-4o
  family), plus `cl100k_base` where useful. `chars/4` is reported for comparison;
  for JSON and logs the real count differs materially, so the report uses the
  tokenizer numbers. The reported `tokens` are payload tokens only (the
  `content[0].text` an agent receives), not JSON-RPC envelope bytes.
- **Compact/lean projections.** `compact` results and slimmer tool lists are
  transformations of the *measured* JSON in memory, never product edits. They
  show what a different response shape would cost; they are labeled as
  projections in the report.
- **No sshd on 127.0.0.1:22** in this environment, so real SSH handshake and
  ControlMaster reuse latency were not measured by scripts 01–05. `03-latency.ts`
  measures the local overhead on top of the fake ssh and says so explicitly.
- **Real local sshd for the hot path.** `06-hot-path.ts` and `07-parallel.ts`
  start the same throwaway sshd fixture as the e2e suite (`/usr/sbin/sshd` on
  127.0.0.1 with temporary keys, HOME, store, and control-socket directory), so
  they measure real ControlMaster attach and parallel handshake behavior without
  touching a remote host or `~/.sshya`/`~/.ssh`. They need a prior
  `bun run build` (07 builds `dist/` when missing). 06's second table uses the
  fake exec ssh under `strace`, which makes the per-call process count
  deterministic. 07 auto-detects `read_output`/`outputId` so the same script
  measures baseline and later feature branches; it writes a skipped
  `results/parallel.json` when no local sshd is available.
