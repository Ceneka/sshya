import chalk from '../lib/color';
import {
  acquireSyncLockOwner,
  backgroundSyncEnabled,
  isSyncLockFresh,
  planCliAutoSync,
  releaseSyncLock,
  spawnBackgroundSync,
} from './background';
import { autoSyncDue } from './gate';

/**
 * CLI auto-sync orchestration.
 *
 * This module stays light: the sync/lazybackup/device-key graph is imported
 * only when a refresh is actually due. Startup with a fresh TTL (or a link that
 * just isn't due) never pays for it.
 */

export interface AutoSyncForCliOptions {
  /**
   * CLI entry to run as the detached `__sync` child. Required for background
   * sync; without it the CLI keeps the old blocking refresh.
   */
  entryPath?: string;
}

/**
 * preAction hook: refresh linked connections.
 *
 * Once the store has synced at least once, a due refresh runs in a detached
 * child so commands read the cached store immediately. A first run (no
 * `lastSyncAt` yet) still waits up to 3 s, so it is not unexpectedly empty.
 * `SSHYA_LINK_BACKGROUND=0` restores the blocking behavior.
 */
export const autoSyncForCli = async (json: boolean, options: AutoSyncForCliOptions = {}): Promise<void> => {
  const gate = autoSyncDue();
  const plan = planCliAutoSync({
    due: gate.due,
    hasSynced: Boolean(gate.state.lastSyncAt),
    backgroundEnabled: backgroundSyncEnabled(),
    lockFresh: gate.due && isSyncLockFresh(),
  });
  if (plan.action === 'skip') {
    return;
  }
  let spawned = false;
  if (plan.action === 'background' && options.entryPath) {
    spawned = spawnBackgroundSync(options.entryPath);
    if (spawned) {
      return;
    }
  }
  const { autoSync } = await import('./sync');
  await autoSync({
    // A failed spawn already recorded `lastAttemptAt`; without ignoring it the
    // foreground fallback would be skipped by the 60 s backoff and the command
    // would keep using a stale store until the next invocation.
    ...(spawned === false && plan.action === 'background' ? { ignoreRecentAttempt: true } : {}),
    onError: err => {
      if (!json && process.stderr.isTTY) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(chalk.grey(`sshya: lazybackup sync skipped (${message}); using cached connections.`));
      }
    },
  });
};

/**
 * Hidden `__sync` command run by the detached CLI child: one gated refresh,
 * serialized by `link-sync.lock`. `autoSync()` never throws, and the lock is
 * always released so a failed run cannot block the next one.
 */
export const backgroundSyncCommand = async (): Promise<void> => {
  // Hold the link lock so `link revoke/unset/set/key` can wait for this child
  // instead of racing it; syncLink then runs without trying to lock again.
  const owner = acquireSyncLockOwner();
  if (!owner) {
    return;
  }
  try {
    const { autoSync } = await import('./sync');
    // `locked`: the child already owns `link-sync.lock`, so syncLink does not
    // lock again. `ignoreRecentAttempt`: the parent recorded `lastAttemptAt`
    // right before spawning this child; that marker is for other commands, not
    // for the child itself.
    await autoSync({ locked: true, ignoreRecentAttempt: true });
  } catch {
    // autoSync already swallows errors; never print from the background child.
  } finally {
    releaseSyncLock({ pid: owner.pid, nonce: owner.nonce });
  }
};
