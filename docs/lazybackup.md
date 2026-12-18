# Manage servers from lazybackup

This guide covers linking sshya to a [lazybackup](https://github.com/Ceneka/lazybackup) instance so its web UI becomes the source of truth for your servers, and explains how remote data maps to local connections.

If you run lazybackup, its web UI can be the single place where servers are managed. sshya pulls them over the API and keeps a local cache, so `s`, `run`, and MCP keep working offline.

## Setup

Create a token in lazybackup under **Settings → API / MCP**. The token needs read access and "Allow authorizing SSH keys" so sshya can reach every server.

```bash
sshya link set https://backup.example.com --token lb_xxx

# behind Cloudflare Access: add a service token
sshya link set https://backup.example.com --token lb_xxx \
  --cf-client-id <id>.access --cf-client-secret <secret>

# or pipe the token so it stays out of shell history
pass lazybackup/token | sshya link set https://backup.example.com --token-stdin

sshya sync          # pull now (after the first sync, auto-sync also refreshes in the background)
sshya link show     # URL, masked secrets, sshya key, last sync / last error
sshya link revoke   # remove this machine's sshya key from every server, stop authorizing
sshya link unset    # stop syncing; linked entries become local (--purge deletes them)
```

`sshya link set` options:

- `--token <token>` or `--token-stdin` — API token. An empty `--token-stdin` fails and keeps the stored token.
- `--cf-client-id <id>` / `--cf-client-secret <secret>` — Cloudflare Access service token.
- `--ttl <seconds>` — auto-sync freshness window (`0` disables; default 300).
- `--authorize` / `--no-authorize` — let lazybackup install this machine's sshya key where no local key exists (default on).
- `--no-sync` — save the link without syncing immediately.

Re-running `link set` with the same URL keeps the stored token, Cloudflare secrets, key map, and vault key mappings; pointing at another URL clears `link-state.json`.

Related commands:

- `sshya link key [id|name] [path]` — list lazybackup stored keys with their servers, or map a stored key to a local private key file (`--unset` clears a mapping). Mapping a key still fetches `/api/ssh-keys`.
- `sshya link revoke` — removes the device key from every server that has it and sets `authorizeKeys: false`.
- `sshya link unset [--purge]` — detaches the link; linked connections remain as local entries unless `--purge` is passed.
- `sshya sync [--json]` — pull from lazybackup now.

## Auto-sync

Auto-sync is TTL-gated (`SSHYA_LINK_TTL`, 300 seconds by default).

- The first sync before a command has a 3-second budget for fetching the server list so it is not empty; key authorization then has its own budget (up to 10 seconds), so the very first refresh can take ~13 seconds.
- After that, a due refresh runs in a detached child and commands read the cached store immediately (`SSHYA_LINK_BACKGROUND=0` restores the blocking behavior).
- If an alias is missing while a link is configured and the cached store is older than the TTL, sshya makes one extra foreground refresh (3-second deadline, no key authorization) and retries the lookup; `SSHYA_LINK_TTL=0` disables this too, and a 30-second backoff keeps repeated typos local.
- Auto-sync runs before CLI commands that read connections (not `link *`), on MCP `list_connections` and a 60-second MCP timer.
- `SSHYA_LINK_AUTO=0` disables auto-sync; manual `sshya sync` still works.
- Permanent key-authorization failures (`link_forbidden`, `link_unsupported`, `link_authorize_failed`) are recorded per server and skipped by auto-sync for 24 hours; an explicit `sshya sync` retries them and clears the record on success. Transient network errors and timeouts are retried on the next sync.
- `link revoke` stops automatic key authorization, and servers whose recorded `deviceKey` is not the current fingerprint are reported as `unrevoked`.

The token and Cloudflare Access settings can also come from environment variables (`SSHYA_LINK_URL`, `SSHYA_LINK_TOKEN`, `SSHYA_CF_ACCESS_CLIENT_ID`, `SSHYA_CF_ACCESS_CLIENT_SECRET`, `SSHYA_LINK_TTL`, `SSHYA_LINK_AUTO`, `SSHYA_LINK_BACKGROUND`, `SSHYA_LINK_AUTHORIZE`). See [configuration.md](./configuration.md).

## How it maps

- **Aliases.** The alias is the lazybackup server name, slugified (`Web Prod` → `web-prod`). Duplicate names get numeric suffixes (`-2`, `-3`, ordered by server id).
- **Keys.** lazybackup's `systemKeyPath` (or a stored key's path) is translated from the container mount `/root/.ssh` to `~/.ssh`, falling back to `~/.ssh/<basename>`. Keys stored or generated inside lazybackup are never exported.
- **Automatic key install.** When a server's key is not on this machine, sshya creates its own key at `~/.sshya/keys/id_ed25519` and asks lazybackup to add the public half to that server's `~/.ssh/authorized_keys` with the credentials lazybackup already holds. This needs a token with `authorize_keys` (it combines with `read_only`) and happens once per server, also for servers added later in the web UI. Opt out with `sshya link set --no-authorize` (or `SSHYA_LINK_AUTHORIZE=0`).
- **Manual key mapping.** You can map a stored key once per machine with `sshya link key <id|name> <path>`, and every server using it picks it up. `sshya update <alias> --key <path>` still overrides a single connection (`link.localKey` marks the local override so sync stops touching it).
- **Local fields.** Linked connections are read-only for alias/user/host/port and cannot be removed locally (`errorKind: linked_connection`). `key_path`, `remote_path`, `readonly`, and usage history stay local.
- **Adoption and conflicts.** Local connections with the same alias and target are adopted; a different target with the same alias is reported as a conflict and left untouched.
- **Deletion.** Servers deleted in lazybackup are removed locally on the next sync. Purely local connections are never touched.
- **Storage.** Config lives next to the store in `link.json`, and sync history in `link-state.json` (both written atomically, mode 0600).
- **Offline use.** The local cache is the working copy: `s`, `run`, and MCP keep working without network access until a sync refreshes or removes entries.

## See also

- [configuration.md](./configuration.md) — link environment variables and file locations.
- [security.md](./security.md) — host keys, secrets, and readonly connections.
- [getting-started.md](./getting-started.md) — using linked connections with `s`, `copy`, and `run`.
