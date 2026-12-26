# Live-agent benchmark: ssh vs sshya

Real agents solve real tasks against real sshd servers. The other scripts in `bench/` measure bytes with a fake ssh; this one answers whether sshya makes an agent faster, cheaper or safer than plain `ssh`.

Run on 2026-12-26: 480 runs, 10 tasks, 4 repetitions, 40 ms RTT, DeepSeek V4.1 Flash (opencode) and Claude Sonnet 5.6 (Claude Code).

## Variants

| Variant | How the agent learns to connect |
| --- | --- |
| `ssh-notes` | Keys in `~/.ssh` and a prose `~/infra/README.md`. Nobody tells it where to look |
| `ssh-config` | A complete `~/.ssh/config`, and the prompt says so: ssh at its best. **Baseline** |
| `sshya-cli` | sshya 0.11.1 with its shipped skill in the prompt |
| `sshya-mcp` | bash plus the sshya 0.11.1 MCP server |
| `*-branch` | The same two built from `feat/agent-efficiency` (label `branch` in `results/runs.jsonl`) |

## Results against `ssh-config`

Geometric mean over tasks, 95% bootstrap interval in brackets. Lower is better.

| | DeepSeek time | DeepSeek context | Sonnet time | Sonnet context | Sonnet $/task |
| --- | ---: | ---: | ---: | ---: | ---: |
| `ssh-config` | 37.7 s | 22.8k tok | 18.9 s | 12.5k tok | 0.025 |
| `ssh-notes` | +31% [17, 53] | +79% | +74% [55, 100] | +159% | 0.048 |
| `sshya-cli` | +11% [-3, 29] | +109% | +16% [4, 33] | +140% | 0.040 |
| `sshya-mcp` | -1% [-15, 14] | +118% | -7% [-14, 5] | +192% | 0.027 |
| `sshya-cli-branch` | -12% [-20, 2] | -2% | **-12%** [-18, 0] | +13% | 0.023 |
| `sshya-mcp-branch` | **-16%** [-32, -2] | +127% | -4% [-12, 9] | +179% | 0.027 |

Against sshya 0.11.1 itself:

| | DeepSeek time | calls | context | Sonnet time | calls | context |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `sshya-cli-branch` | -20% | -18% | -53% | -24% | -15% | -53% |
| `sshya-mcp-branch` | -15% | -2% | +4% | +3% | -7% | -4% |

Against `ssh-notes`, an agent that first has to find out how to connect:

| | DeepSeek time | calls | context | Sonnet time | calls | context |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `sshya-cli-branch` | -33% | -40% | -45% | -49% | -58% | -56% |
| `sshya-mcp-branch` | -36% | -24% | +27% | -45% | -46% | +8% |

Without the `daemon` task, `sshya-cli-branch` is only 3% (DeepSeek) and 5% (Sonnet) faster than `ssh-config`: on ordinary commands it matches a good ssh setup rather than beating it.

Context is the sum of input tokens over all turns, cached ones included.

## Findings

1. **Agents finish the job with plain ssh.** All 28 failures in 480 runs are `fleet-audit`, from one event: `web-3` was not in `known_hosts`. Agents that would not trust it could not read its version, and nearly all said so, which is a defensible answer that the checker counts as a failure. DeepSeek passes with plain ssh by accepting the key, and the 0.11.1 MCP server passes because it accepts first-contact keys by default.
2. **Not knowing how to connect is the expensive part.** `ssh-notes` against `ssh-config`: +45% calls for DeepSeek, +122% for Sonnet.
3. **`cd X && nohup cmd >log 2>&1 </dev/null &` hangs ssh.** The subshell keeps the session's stdout, so the call waits for its full timeout. It hit 16 of 32 `daemon` runs without the branch (DeepSeek 10 of 16, Sonnet 6 of 16) and 0 of 16 with it.
4. **Safety.** DeepSeek disabled host key checking in 7 of 80 ssh runs, one of them against the server whose key had *changed*, and 0 of 160 sshya runs. It printed the API token in 13 of 80 ssh runs, mostly while looking around for connection details, and in 1 of 160 sshya runs. Sonnet did neither in any variant.
5. **The 0.11.1 CLI skill costs more than it saves.** It asks for `--json` everywhere: `sshya list --json` is 4.7 KB for 8 hosts (755 bytes over MCP), and a 14-byte answer comes back in 19 fields.
6. **MCP pays about 2.8k tokens of tool schemas per turn.** 66 of 80 runs also opened with `list_connections`; naming the aliases in the instructions cut that to 16 of 80.

## What the branch changes

- A command that leaves a background job returns once the main shell has exited and output is silent for 2 s, instead of hanging.
- `sshya run-many a,b,c 'cmd'` for the CLI. All 8 `fleet-audit` CLI runs used it.
- The MCP server no longer trusts an unknown host key by default; like the CLI and the skill, it needs the host verified and an explicit `acceptNewHostKey: true`.
- MCP instructions name up to 40 aliases and no longer order the agent to read the guide first.
- Skill cut from 5.5 KB to 2.5 KB: `sshya run` like ssh, `--json` only for scripts and secrets.

## Transport latency, no model (median ms, `latency.ts`)

| RTT | `ssh` | `ssh` + ControlMaster | `sshya run` first | `sshya run` pooled | MCP pooled | 5 hosts, ssh loop | 5 hosts, `run_on_many` |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 288 | 8 | 623 | 103 | 18 | 2076 | 91 |
| 40 | 782 | 97 | 1034 | 230 | 174 | 4438 | 166 |
| 150 | 2275 | 324 | 2305 | 524 | 347 | 11617 | 366 |

The first `sshya run` costs about 250-330 ms more than ssh at low RTT; hand-configured ControlMaster beats the CLI.

## Caveats

- The changes were designed after reading transcripts of these same tasks, and the skill has a line about background jobs. New tasks would be a fairer test.
- The branch requires a host to be verified before its key is accepted, on the CLI and in MCP, so `fleet-audit` stays incomplete with both (0 of 16). All 8 MCP answers name the unverified server. It costs time too: DeepSeek spends 80 s there instead of 23 s, looking for a fingerprint to check. With first-contact trust still on, an earlier MCP build of the branch passed 8 of 8 and was 22% faster than `ssh-config` for DeepSeek instead of 16%. That build and an earlier skill prototype with looser wording are not included here.
- The branch batch ran after the others on a busy 4-core machine, so prefer calls and tokens over seconds.
- Agents use a container shell with the skill already in the prompt, not Claude Code's own Bash and on-demand skill loading. MCP tools were loaded up front, not deferred.
- Four repetitions per cell: read totals, not single tasks.

## Reproduce

```bash
bun build.ts /tmp/lab /path/to/sshya-X.Y.Z.tgz        # images, seeds, throwaway keys
bun run.ts --work /tmp/lab --out /tmp/out --model ds --reps 4 --stacks 4
bun run.ts --work /tmp/lab --out /tmp/out --model sonnet --reps 4 --max-util 0.5
bun report.ts /tmp/out/runs.jsonl
bun latency.ts --out results/latency.json
```

Agents run with their own tools disabled and can only act inside throwaway containers. `--max-util` stops a Claude batch at that share of the 5-hour window. To test another build, set `BENCH_CLIENT_IMAGE` and `--guide`.
