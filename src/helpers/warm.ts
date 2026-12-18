import fs from 'fs';
import net from 'net';
import path from 'path';
import { randomBytes } from 'crypto';

/**
 * Warm gate for pooled SSH connections.
 *
 * With `ControlMaster=auto` a burst of cold calls to the same host all race to
 * create the same `ControlSocket`: every client pays a full handshake, one
 * wins, and the losers print "ControlSocket ... already exists, disabling
 * multiplexing" on stderr and stay un-multiplexed. The gate lets one process
 * (the leader) connect while the others wait for the socket to appear (or for
 * the leader to fail), then attach as ordinary mux clients.
 *
 * Coordination is one `<controlPath>.warming` marker created with `wx` plus a
 * quick liveness probe on the socket path (a local Unix-socket connect): a
 * stale socket file left by a crashed master is removed and does not bypass
 * the gate.
 */

const POLL_INTERVAL_MS = 20;
const STALE_AFTER_MS = 30_000;
const PIDLESS_STALE_AFTER_MS = 2_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEADLINE_SLACK_MS = 1_000;
const SOCKET_PROBE_TIMEOUT_MS = 200;
const MARKER_MISS_RETRIES = 5;
const MARKER_READ_MAX_BYTES = 64 * 1024;

export const warmMarkerPath = (socketPath: string): string => `${socketPath}.warming`;

export type WarmSlotRole = 'disabled' | 'ready' | 'leader' | 'follower' | 'aborted' | 'timedOut';

export interface WarmSlotHandle {
  /** Stop the background cleanup and remove the marker if we still own it. */
  release(): void;
}

export interface AcquireWarmSlotOptions {
  /** When false the gate is a no-op (no filesystem work). Defaults to true. */
  reuse?: boolean;
  /** SSH ConnectTimeout in seconds' worth of ms. Wait deadline = this + slack. */
  connectTimeoutMs?: number;
  /** Overall call timeout; waiting counts against it. */
  timeoutMs?: number;
  /** Cancels the wait (the caller proceeds; the gate does not keep waiting). */
  signal?: AbortSignal;
  pollMs?: number;
  staleAfterMs?: number;
  slackMs?: number;
}

export interface WarmSlotResult {
  role: WarmSlotRole;
  /** Present only for the leader; call release() when its ssh/scp child exits. */
  handle?: WarmSlotHandle;
  waitedMs: number;
  aborted: boolean;
  timedOut: boolean;
}

interface MarkerSnapshot {
  raw: string;
  pid?: number;
  at?: number;
  mtimeMs?: number;
  nonce?: string;
}

interface FollowerWatcher {
  waiters: Set<(outcome: FollowerSignal) => void>;
  timer?: NodeJS.Timeout;
  done: boolean;
}

type FollowerSignal = 'socket' | 'marker-gone' | 'stale';
type FollowerOutcome = FollowerSignal | 'deadline' | 'timeout' | 'aborted';
type SocketProbe = 'ready' | 'absent' | 'dead';

/** In-process followers share one poll loop per control socket. */
const followerWatchers = new Map<string, FollowerWatcher>();

const makeNonce = (): string =>
  `${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;

const connectUnixSocket = (socketPath: string): Promise<'ready' | 'not-ready'> =>
  new Promise((resolve) => {
    let settled = false;
    let socket: net.Socket | undefined;
    let timer: NodeJS.Timeout | undefined;
    const finish = (outcome: 'ready' | 'not-ready'): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (socket) {
        socket.removeAllListeners();
        socket.on('error', () => {});
        socket.destroy();
      }
      resolve(outcome);
    };
    try {
      socket = net.connect({ path: socketPath });
    } catch {
      finish('not-ready');
      return;
    }
    timer = setTimeout(() => finish('not-ready'), SOCKET_PROBE_TIMEOUT_MS);
    timer.unref?.();
    socket.once('connect', () => finish('ready'));
    socket.once('error', () => finish('not-ready'));
  });

/**
 * Check whether a pooled socket is live. A healthy listening socket is ready
 * immediately; anything else (ECONNREFUSED/ENOENT/timeout for a stale file) is
 * dead and removed only if the path still points at the same inode we probed.
 */
const probeAndReapSocket = async (socketPath: string): Promise<SocketProbe> => {
  let before: fs.Stats;
  try {
    before = fs.lstatSync(socketPath);
  } catch {
    return 'absent';
  }
  if ((await connectUnixSocket(socketPath)) === 'ready') {
    return 'ready';
  }
  try {
    const after = fs.lstatSync(socketPath);
    if (after.ino === before.ino && after.dev === before.dev) {
      fs.unlinkSync(socketPath);
    }
  } catch {
    // The path changed or was already removed; leave it alone.
  }
  return 'dead';
};

const readMarker = (markerPath: string): MarkerSnapshot | undefined => {
  let fd: number;
  try {
    fd = fs.openSync(markerPath, 'r');
  } catch {
    return undefined;
  }
  try {
    const stat = fs.fstatSync(fd);
    const size = Math.min(Math.max(0, stat.size), MARKER_READ_MAX_BYTES);
    const buffer = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const read = fs.readSync(fd, buffer, offset, size - offset, offset);
      if (read <= 0) {
        break;
      }
      offset += read;
    }
    const raw = buffer.subarray(0, offset).toString('utf8');
    const mtimeMs = stat.mtimeMs;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }

    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      return {
        raw,
        mtimeMs,
        pid: typeof record.pid === 'number' && Number.isInteger(record.pid) ? record.pid : undefined,
        at: typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : undefined,
        nonce: typeof record.nonce === 'string' ? record.nonce : undefined,
      };
    }

    return { raw, mtimeMs };
  } catch {
    return undefined;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Already closed.
    }
  }
};

const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

const isMarkerStale = (marker: MarkerSnapshot, now: number, staleAfterMs: number): boolean => {
  if (marker.pid === undefined) {
    // A marker written by a leader killed between open and write (empty or
    // malformed) has no readable pid; reclaim it quickly.
    const reference = marker.at ?? marker.mtimeMs;
    if (reference !== undefined && now - reference > PIDLESS_STALE_AFTER_MS) {
      return true;
    }
    if (marker.mtimeMs !== undefined && now - marker.mtimeMs > PIDLESS_STALE_AFTER_MS) {
      return true;
    }
    return false;
  }
  if (!isProcessAlive(marker.pid)) {
    return true;
  }
  const reference = marker.at ?? marker.mtimeMs;
  if (reference !== undefined && now - reference > staleAfterMs) {
    return true;
  }
  if (marker.mtimeMs !== undefined && now - marker.mtimeMs > staleAfterMs) {
    return true;
  }
  return false;
};

/** Open the marker exclusively; EEXIST means another caller is the leader. */
const tryCreateMarker = (
  markerPath: string,
  content: string,
): 'created' | 'exists' | 'failed' => {
  const open = (): number | 'exists' | 'failed' => {
    try {
      return fs.openSync(markerPath, 'wx', 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return 'exists';
      }
      return 'failed';
    }
  };

  let fd = open();
  if (fd === 'failed') {
    // The control directory may not exist yet if the caller skipped
    // ensureControlDir(); create it once and retry.
    try {
      fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
    } catch {
      return 'failed';
    }
    fd = open();
  }
  if (fd === 'exists' || fd === 'failed') {
    return fd;
  }

  try {
    fs.writeFileSync(fd, content);
    fs.closeSync(fd);
    return 'created';
  } catch {
    try {
      fs.closeSync(fd);
    } catch {
      // Already closed or invalid.
    }
    try {
      fs.unlinkSync(markerPath);
    } catch {
      // Best effort; the marker is ignored once the pid is gone or it ages.
    }
    return 'failed';
  }
};

/**
 * Remove a marker only if its content still matches, using rename-then-verify
 * so a fresh marker created concurrently is never deleted. On mismatch the
 * moved marker is renamed back (best effort).
 */
const removeMarkerIf = (
  markerPath: string,
  matches: (marker: MarkerSnapshot) => boolean,
): boolean => {
  const temp = `${markerPath}.${process.pid}.${randomBytes(4).toString('hex')}.del`;
  try {
    fs.renameSync(markerPath, temp);
  } catch {
    return false;
  }
  const moved = readMarker(temp);
  if (moved && matches(moved)) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // Best effort.
    }
    return true;
  }
  try {
    fs.renameSync(temp, markerPath);
  } catch {
    // Best effort; nothing else to restore if the path was recreated.
  }
  return false;
};

const unlinkOwnedMarker = (markerPath: string, nonce: string): void => {
  removeMarkerIf(markerPath, marker => marker.nonce === nonce);
};

const unlinkStaleMarker = (markerPath: string, raw: string): void => {
  removeMarkerIf(markerPath, marker => marker.raw === raw);
};

const startLeaderCleanup = (
  socketPath: string,
  markerPath: string,
  nonce: string,
  pollMs: number,
): WarmSlotHandle => {
  let released = false;
  let timer: NodeJS.Timeout | undefined;

  const release = (): void => {
    if (released) {
      return;
    }
    released = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    unlinkOwnedMarker(markerPath, nonce);
  };

  const check = async (): Promise<void> => {
    if (released) {
      return;
    }
    const state = await probeAndReapSocket(socketPath);
    if (released) {
      return;
    }
    if (state === 'ready') {
      release();
      return;
    }
    timer = setTimeout(() => {
      void check();
    }, pollMs);
    // The ssh child is the foreground work; this cleanup must never keep a CLI
    // process alive after its child has exited.
    timer.unref?.();
  };

  timer = setTimeout(() => {
    void check();
  }, pollMs);
  timer.unref?.();
  return { release };
};

const registerFollowerWaiter = (
  socketPath: string,
  markerPath: string,
  staleAfterMs: number,
  pollMs: number,
  notify: (outcome: FollowerSignal) => void,
): (() => void) => {
  let watcher = followerWatchers.get(socketPath);
  if (!watcher) {
    const current: FollowerWatcher = { waiters: new Set(), done: false };
    watcher = current;
    followerWatchers.set(socketPath, current);

    const finish = (outcome: FollowerSignal): void => {
      if (current.done) {
        return;
      }
      current.done = true;
      if (current.timer) {
        clearTimeout(current.timer);
        current.timer = undefined;
      }
      if (followerWatchers.get(socketPath) === current) {
        followerWatchers.delete(socketPath);
      }
      const waiters = [...current.waiters];
      current.waiters.clear();
      for (const waiter of waiters) {
        waiter(outcome);
      }
    };

    const tick = async (): Promise<void> => {
      if (current.done) {
        return;
      }
      const state = await probeAndReapSocket(socketPath);
      if (current.done) {
        return;
      }
      if (state === 'ready') {
        finish('socket');
        return;
      }
      const marker = readMarker(markerPath);
      if (!marker) {
        finish('marker-gone');
        return;
      }
      if (isMarkerStale(marker, Date.now(), staleAfterMs)) {
        finish('stale');
        return;
      }
      current.timer = setTimeout(() => {
        void tick();
      }, pollMs);
    };

    current.timer = setTimeout(() => {
      void tick();
    }, pollMs);
  }

  const thisWatcher = watcher;
  thisWatcher.waiters.add(notify);
  return () => {
    thisWatcher.waiters.delete(notify);
    if (thisWatcher.waiters.size === 0 && !thisWatcher.done) {
      thisWatcher.done = true;
      if (thisWatcher.timer) {
        clearTimeout(thisWatcher.timer);
        thisWatcher.timer = undefined;
      }
      if (followerWatchers.get(socketPath) === thisWatcher) {
        followerWatchers.delete(socketPath);
      }
    }
  };
};

const waitForFollowerSignal = (
  socketPath: string,
  markerPath: string,
  params: {
    pollMs: number;
    staleAfterMs: number;
    connectDeadlineAt: number;
    callDeadlineAt?: number;
    signal?: AbortSignal;
  },
): Promise<FollowerOutcome> =>
  new Promise<FollowerOutcome>((resolve) => {
    if (params.signal?.aborted) {
      resolve('aborted');
      return;
    }

    const timeoutBound = params.callDeadlineAt !== undefined
      && params.callDeadlineAt <= params.connectDeadlineAt;
    const deadlineAt = timeoutBound ? params.callDeadlineAt! : params.connectDeadlineAt;
    if (Date.now() >= deadlineAt) {
      resolve(timeoutBound ? 'timeout' : 'deadline');
      return;
    }

    let settled = false;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let unregister: (() => void) | undefined;

    const finish = (outcome: FollowerOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      params.signal?.removeEventListener('abort', onAbort);
      unregister?.();
      resolve(outcome);
    };

    const onAbort = (): void => finish('aborted');
    params.signal?.addEventListener('abort', onAbort, { once: true });

    deadlineTimer = setTimeout(
      () => finish(timeoutBound ? 'timeout' : 'deadline'),
      Math.max(0, deadlineAt - Date.now()),
    );

    unregister = registerFollowerWaiter(
      socketPath,
      markerPath,
      params.staleAfterMs,
      params.pollMs,
      finish,
    );
  });

/**
 * Wait until the control socket is warm (or we become the process that warms
 * it). Never throws and never blocks the event loop.
 */
export const acquireWarmSlot = async (
  socketPath: string,
  options: AcquireWarmSlotOptions = {},
): Promise<WarmSlotResult> => {
  const startedAt = Date.now();
  if (options.reuse === false) {
    return { role: 'disabled', waitedMs: 0, aborted: false, timedOut: false };
  }

  const elapsed = (): number => Date.now() - startedAt;
  const ready = (role: WarmSlotRole): WarmSlotResult => ({
    role,
    waitedMs: elapsed(),
    aborted: false,
    timedOut: false,
  });
  const abortedResult = (): WarmSlotResult => ({
    role: 'aborted',
    waitedMs: elapsed(),
    aborted: true,
    timedOut: false,
  });
  const timedOutResult = (): WarmSlotResult => ({
    role: 'timedOut',
    waitedMs: elapsed(),
    aborted: false,
    timedOut: true,
  });

  const markerPath = warmMarkerPath(socketPath);
  const pollMs = options.pollMs ?? POLL_INTERVAL_MS;
  const staleAfterMs = options.staleAfterMs ?? STALE_AFTER_MS;
  const slackMs = options.slackMs ?? DEADLINE_SLACK_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const connectDeadlineAt = startedAt + Math.max(0, connectTimeoutMs) + slackMs;
  const callDeadlineAt = options.timeoutMs !== undefined && options.timeoutMs > 0
    ? startedAt + options.timeoutMs
    : undefined;
  const timeoutBound = callDeadlineAt !== undefined && callDeadlineAt <= connectDeadlineAt;
  const deadlineAt = timeoutBound ? callDeadlineAt! : connectDeadlineAt;

  let reclaimedStale = false;
  let markerMissRetries = 0;

  for (;;) {
    const socketState = await probeAndReapSocket(socketPath);
    if (socketState === 'ready') {
      return ready('ready');
    }
    if (options.signal?.aborted) {
      return abortedResult();
    }

    const nonce = makeNonce();
    const created = tryCreateMarker(
      markerPath,
      JSON.stringify({ pid: process.pid, at: Date.now(), nonce }),
    );
    if (created === 'created') {
      return {
        role: 'leader',
        handle: startLeaderCleanup(socketPath, markerPath, nonce, pollMs),
        waitedMs: elapsed(),
        aborted: false,
        timedOut: false,
      };
    }
    if (created === 'failed') {
      // Unwritable control dir: sshya falls back to an uncoordinated connection
      // rather than failing the command.
      return ready('ready');
    }

    // Marker exists. Reclaim it once if its owner is gone or it is too old.
    const marker = readMarker(markerPath);
    if (!marker) {
      // The leader removed it between our create attempt and read. Loop back
      // to election (bounded) so one caller leads instead of everyone racing.
      if (markerMissRetries < MARKER_MISS_RETRIES) {
        markerMissRetries += 1;
        continue;
      }
      return ready('follower');
    }
    markerMissRetries = 0;
    if (isMarkerStale(marker, Date.now(), staleAfterMs)) {
      if (reclaimedStale) {
        return ready('follower');
      }
      reclaimedStale = true;
      unlinkStaleMarker(markerPath, marker.raw);
      continue;
    }

    const outcome = await waitForFollowerSignal(socketPath, markerPath, {
      pollMs,
      staleAfterMs,
      connectDeadlineAt,
      callDeadlineAt,
      signal: options.signal,
    });

    switch (outcome) {
      case 'socket':
        return ready('follower');
      case 'deadline':
        return ready('follower');
      case 'timeout':
        return timedOutResult();
      case 'aborted':
        return abortedResult();
      case 'marker-gone': {
        // The leader failed without creating a socket. Re-enter election so
        // exactly one waiter becomes the new leader and the rest follow it;
        // the same deadline bounds the retry.
        if (Date.now() >= deadlineAt) {
          return timeoutBound ? timedOutResult() : ready('follower');
        }
        continue;
      }
      case 'stale': {
        if (reclaimedStale) {
          return ready('follower');
        }
        reclaimedStale = true;
        const stale = readMarker(markerPath);
        if (stale && isMarkerStale(stale, Date.now(), staleAfterMs)) {
          unlinkStaleMarker(markerPath, stale.raw);
        }
        if (Date.now() >= deadlineAt) {
          return timeoutBound ? timedOutResult() : ready('follower');
        }
        continue;
      }
    }
  }
};
