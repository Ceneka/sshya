# Development

This guide describes sshya's technology stack, module layout, implementation details, and the Bun-based development workflow.

## Technology stack

- **Runtime:** Node.js >= 20 for the published CLI (`dist/`); Bun >= 1.2 for development, tests, and building.
- **Language:** TypeScript
- **Build:** `bun build --target node` via `scripts/build.ts`; local modules and runtime dependencies are bundled and minified into content-hashed ESM chunks, so the published package has no runtime `dependencies`.
- **Dependencies** (bundled into `dist` at build time, listed in `devDependencies`):
  - `commander` — command-line argument parsing.
  - `zod` — validating user input and imported data.
  - `@modelcontextprotocol/sdk` — the `sshya mcp` stdio server.
- **In-house replacements** (`src/lib/`, no third-party code):
  - `color.ts` — chalk 5 subset with byte-identical output.
  - `fuzzy.ts` — Fuse.js 7 Bitap scoring for alias search.
  - `prompts.ts` — inquirer `input`/`confirm`/`select`/`search`.

  `chalk`, `fuse.js`, and `inquirer` remain dev-only, as references for the parity tests next to each module.

## Implementation details

The main application logic is in `index.ts`. SSH arguments are built in-process and passed directly to your system `ssh` binary, avoiding fragile shell string parsing. `src/helpers/ssh.ts` is the single place that assembles key, port, TTY, batch-mode, keepalive, host-key, pooling, and remote-command arguments, so the CLI, JSON output, and MCP tools stay consistent.

Agent-facing behavior lives in three small helpers:

- `src/helpers/control.ts` — ControlMaster socket paths and lifecycle.
- `src/helpers/capture.ts` — bounded, UTF-8-safe stream capture with head/tail/head+tail truncation metadata.
- `src/helpers/errors.ts` — stable error classes plus actionable hints, including mapping OpenSSH/remote stderr to `errorKind` and `hint`.

`src/connection/run.ts` is the one-shot executor used by both `sshya run` and the MCP `run_command`/`run_on_many` tools. The MCP server lives in `src/mcp/server.ts`; it reuses the same database and command helpers as the CLI, writes protocol messages to stdout only, and keeps diagnostics off the protocol channel. The connection store can be redirected with `SSHYA_DB`. Remote file tools (`read_remote_file`, `list_remote_dir`, `replace_in_remote_file`, `grep_remote`, `stat_remote`, `write_remote_file`) and the atomic write helper live in `src/mcp/fileTools.ts` and share the same SSH executor and policy checks.

The connection store (`src/database.ts`) writes atomically (temp file in the same directory, `fsync`, rename) under a lock file with stale-lock recovery; reads cache on path + inode + size + mtime + ctime so external edits are seen. Remote scripts avoid word splitting (the remote login shell may be zsh) and parse multi-field output with shell parameter expansion.

## Module map

- `index.ts` / `s.ts` — CLI entrypoints; `s` always runs `connect`. Commands are registered up front and each action dynamically imports its command module.
- `src/connection/` — connection commands (`add`, `update`, `remove`, `list`, `show`, `connect`, `copy`, `run`, `test`, `doctor`, `import`/`importStore`, `export`, `pool`, `reports`).
- `src/helpers/` — SSH argv builder (`ssh.ts`), pooling (`control.ts`), output capture (`capture.ts`), errors (`errors.ts`), secrets (`secrets.ts`), alias resolution (`selectAlias.ts`), fzf (`fzf.ts`), signals/timers/process helpers.
- `src/database.ts`, `src/dbPath.ts`, `src/storeError.ts` — connection store, path resolution, and store errors.
- `src/link/` — lazybackup link: config, API client, sync planner, auto-sync, background child, device key, and link commands.
- `src/mcp/` — MCP server, policy, remote file tools, alias error helper, feedback instrumentation.
- `src/feedback/store.ts` — local problem report storage for opt-in feedback.
- `src/lib/` — dependency-free color, fuzzy matching, and prompt implementations with parity tests.
- `src/output.ts`, `src/schema.ts` — output/JSON helpers and connection input validation.
- `scripts/build.ts` — the production build script.

## Development workflow

A source checkout uses Bun for the developer workflow; the build output targets Node:

```bash
bun install
bun run typecheck
bun test
bun run build              # writes dist/index.js and dist/s.js for Node
```

`bun run build` bundles local modules and runtime dependencies with `bun build --target node`, minifies them, splits dynamic imports (`sshya mcp`) into a separate chunk, and rewrites the two shebangs to `#!/usr/bin/env node`. The package ships `dist/` only and has no runtime `dependencies`. `npm publish` runs typecheck, tests, and the build via `prepublishOnly`.

For startup work, `bun run bench:startup` measures `--version`, `--help`, `list --json`, and a pooled `run` against a throwaway local sshd (10 runs per case, median). It uses an isolated `SSHYA_DB` and never touches `~/.sshya` or `~/.ssh`.

Notes for contributors:

- Runtime code must stay Node-compatible: no `Bun.*`, no `bun:` imports, and no `import.meta.dir`. Run `bun run build` before `npm pack` / `npm publish`.
- `index.ts` must not read `import.meta.main` directly because Bun's bundler rewrites it into a Bun-only shim; it compares `realpathSync(argv[1])` with `fileURLToPath(import.meta.url)` instead.
- Startup is part of the product. Keep heavy dependencies behind dynamic `import()` at their use site (the store, prompts, `zod`, the MCP SDK, and the lazybackup link graph are loaded lazily so `--version`/`list`/`run` stay fast). Keep configuration-only code out of the eager module graph.
- Keep the in-house `src/lib/` modules in parity with the original libraries; their `*.test.ts` files compare output against the dev-only originals.
- Typecheck with `bun run typecheck`; run tests with `bun test`.

## Releasing

Releases are cut from GitHub. One tag publishes everywhere:

```bash
npm version patch            # or minor/major: bumps package.json + server.json, commits, tags vX.Y.Z
git push --follow-tags
```

The tag triggers [`.github/workflows/release.yml`](../.github/workflows/release.yml), which:

1. checks that the tag, `package.json`, and `server.json` agree,
2. runs typecheck, tests, and the build,
3. publishes to npm with provenance,
4. creates the GitHub release with generated notes and the packed tarball,
5. updates the MCP Registry entry (`io.github.Ceneka/sshya`) through GitHub OIDC.

One-time setup on npmjs.com: *sshya → Settings → Trusted publishing → GitHub Actions*, repository `Ceneka/sshya`, workflow `release.yml`. Until that is configured, the workflow falls back to an `NPM_TOKEN` repository secret (an automation token).

`scripts/sync-server-json.mjs` runs from the npm `version` lifecycle to keep `server.json` in step with `package.json`; `--check` only verifies (used by the release workflow). CI ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs typecheck, tests, and the build on every pull request.

## See also

- [getting-started.md](./getting-started.md) — user-facing install and commands.
- [configuration.md](./configuration.md) — store format and file locations.
- [agents.md](./agents.md) — execution model and JSON result fields.
