import { loadLinkConfig, readLinkState, type LinkConfig, type LinkState } from './config';

/**
 * The pure auto-sync gate.
 *
 * It lives outside `sync.ts` so CLI startup can decide whether a refresh is
 * needed without loading the sync/lazybackup/device-key graph. Only an
 * actually due refresh imports that graph (see `autoSync.ts`).
 */

/** After a failed attempt, wait this long before auto-sync tries again. */
const FAILURE_BACKOFF_MS = 60_000;

const disabledValue = (value: string | undefined): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off';
};

/** `SSHYA_LINK_AUTO=0` turns off every automatic refresh (manual sync still works). */
export const autoSyncDisabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  disabledValue(env.SSHYA_LINK_AUTO);

export type AutoSyncGateReason = 'due' | 'disabled' | 'unconfigured' | 'fresh' | 'backoff';

export interface AutoSyncGate {
  due: boolean;
  reason: AutoSyncGateReason;
  config?: LinkConfig;
  state: LinkState;
}

export interface AutoSyncGateOptions {
  config?: LinkConfig;
  state?: LinkState;
  now?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * The detached `__sync` child ignores the "a spawn was just attempted"
   * backoff: it *is* that attempt. Every other caller respects it so a broken
   * entry path is not spawned on every command.
   */
  ignoreRecentAttempt?: boolean;
}

/**
 * Pure decision behind `autoSync`, also used by callers that only need to know
 * whether a refresh is due (the CLI background spawner). A link without a TTL
 * is treated as disabled, matching `autoSync`.
 */
export const autoSyncDue = (options: AutoSyncGateOptions = {}): AutoSyncGate => {
  const state = options.state ?? readLinkState();
  if (autoSyncDisabled(options.env ?? process.env)) {
    return { due: false, reason: 'disabled', state };
  }
  const config = options.config ?? loadLinkConfig();
  if (!config || !config.ttlSeconds) {
    return { due: false, reason: 'unconfigured', state };
  }
  const now = options.now ?? Date.now();
  if (state.lastSyncAt && now - state.lastSyncAt < config.ttlSeconds * 1000) {
    return { due: false, reason: 'fresh', config, state };
  }
  if (
    !options.ignoreRecentAttempt
    && state.lastError
    && state.lastAttemptAt
    && now - state.lastAttemptAt < FAILURE_BACKOFF_MS
  ) {
    return { due: false, reason: 'backoff', config, state };
  }
  // A spawn/refresh was started after the last successful sync but has not
  // finished yet (or its child never ran): do not start another one for a
  // minute. The background child itself passes `ignoreRecentAttempt`: the
  // parent already checked the gate and may have just refreshed `lastAttemptAt`.
  if (
    !options.ignoreRecentAttempt
    && state.lastAttemptAt
    && state.lastAttemptAt > (state.lastSyncAt ?? 0)
    && now - state.lastAttemptAt < FAILURE_BACKOFF_MS
  ) {
    return { due: false, reason: 'backoff', config, state };
  }
  return { due: true, reason: 'due', config, state };
};
