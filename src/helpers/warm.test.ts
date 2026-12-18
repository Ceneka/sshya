import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { acquireWarmSlot, warmMarkerPath, type WarmSlotHandle } from './warm';

let tempDir: string;
const handles: WarmSlotHandle[] = [];

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const waitFor = async (predicate: () => boolean, timeoutMs: number): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await sleep(5);
  }
  throw new Error('Timed out waiting for condition');
};

const writeLiveMarker = (markerPath: string, nonce = 'other'): string => {
  const raw = JSON.stringify({ pid: process.pid, at: Date.now(), nonce });
  fs.writeFileSync(markerPath, raw);
  return raw;
};

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-warm-test-'));
});

afterEach(() => {
  for (const handle of handles.splice(0)) {
    handle.release();
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('acquireWarmSlot', () => {
  test('leader creates the marker and followers wait until the socket appears', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);

    const leader = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 200,
      slackMs: 50,
    });

    expect(leader.role).toBe('leader');
    expect(leader.handle).toBeDefined();
    handles.push(leader.handle!);
    expect(leader.waitedMs).toBeLessThan(50);
    expect(fs.existsSync(markerPath)).toBe(true);
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { pid: number; at: number; nonce: string };
    expect(marker.pid).toBe(process.pid);
    expect(typeof marker.at).toBe('number');
    expect(marker.nonce.length).toBeGreaterThan(0);

    let resolved = 0;
    const followerOptions = {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 1000,
      slackMs: 50,
    };
    const followers = Array.from({ length: 2 }, () =>
      acquireWarmSlot(socketPath, followerOptions).then((result) => {
        resolved += 1;
        return result;
      }),
    );

    await sleep(40);
    // The socket does not exist yet, so both in-process followers are waiting
    // on the leader instead of racing ssh.
    expect(resolved).toBe(0);

    fs.writeFileSync(socketPath, '');
    const results = await Promise.all(followers);
    expect(resolved).toBe(2);
    for (const result of results) {
      expect(result.role).toBe('follower');
      expect(result.handle).toBeUndefined();
      expect(result.aborted).toBe(false);
      expect(result.timedOut).toBe(false);
      expect(result.waitedMs).toBeGreaterThanOrEqual(20);
    }

    // The leader's background watcher removes the marker as soon as the
    // socket appears, without waiting for ssh to exit.
    await waitFor(() => !fs.existsSync(markerPath), 500);
    leader.handle!.release();
  });

  test('follower proceeds when the marker disappears without a socket', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);

    const leader = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 5000,
    });
    expect(leader.role).toBe('leader');
    handles.push(leader.handle!);

    const started = Date.now();
    const followerPromise = acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 5000,
    });
    await sleep(30);
    leader.handle!.release();

    const follower = await followerPromise;
    expect(follower.role).toBe('follower');
    expect(follower.handle).toBeUndefined();
    expect(follower.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  test('reclaims a stale marker whose pid is dead', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);
    const stale = JSON.stringify({ pid: 2_147_483_647, at: Date.now(), nonce: 'dead' });
    fs.writeFileSync(markerPath, stale);

    const result = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 500,
    });

    expect(result.role).toBe('leader');
    expect(result.handle).toBeDefined();
    handles.push(result.handle!);
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { pid: number; nonce: string };
    expect(marker.pid).toBe(process.pid);
    expect(marker.nonce).not.toBe('dead');
  });

  test('reclaims an old marker even when its pid is alive', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);
    fs.writeFileSync(
      markerPath,
      JSON.stringify({ pid: process.pid, at: Date.now() - 60_000, nonce: 'old' }),
    );

    const result = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 500,
    });

    expect(result.role).toBe('leader');
    expect(result.handle).toBeDefined();
    handles.push(result.handle!);
  });

  test('follower proceeds after the connect-timeout deadline even without a socket', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);
    writeLiveMarker(markerPath);

    const started = Date.now();
    const result = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 40,
      slackMs: 20,
    });
    const elapsed = Date.now() - started;

    expect(result.role).toBe('follower');
    expect(result.handle).toBeUndefined();
    expect(result.timedOut).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(1000);
  });

  test('waiting counts against the call timeout and reports timedOut', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);
    writeLiveMarker(markerPath);

    const started = Date.now();
    const result = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 5000,
      timeoutMs: 40,
    });
    const elapsed = Date.now() - started;

    expect(result.role).toBe('timedOut');
    expect(result.timedOut).toBe(true);
    expect(result.handle).toBeUndefined();
    expect(elapsed).toBeLessThan(1000);
  });

  test('an AbortSignal cancels the wait promptly', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);
    writeLiveMarker(markerPath);

    const controller = new AbortController();
    const started = Date.now();
    const pending = acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 5000,
      signal: controller.signal,
    });
    await sleep(30);
    controller.abort();
    const result = await pending;

    expect(result.role).toBe('aborted');
    expect(result.aborted).toBe(true);
    expect(result.handle).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('is a no-op when reuse is disabled', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);

    const result = await acquireWarmSlot(socketPath, {
      reuse: false,
      connectTimeoutMs: 5000,
    });

    expect(result.role).toBe('disabled');
    expect(result.waitedMs).toBe(0);
    expect(result.handle).toBeUndefined();
    expect(fs.existsSync(markerPath)).toBe(false);
    expect(fs.existsSync(socketPath)).toBe(false);
  });

  test('releasing the leader removes the marker (leader ssh exit path)', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);

    const leader = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 20,
      connectTimeoutMs: 500,
    });
    expect(leader.role).toBe('leader');
    expect(fs.existsSync(markerPath)).toBe(true);

    leader.handle!.release();
    expect(fs.existsSync(markerPath)).toBe(false);
    // Idempotent: a second release (for example finally + finish) is safe.
    leader.handle!.release();
  });

  test('an existing socket is the zero-work hot path', async () => {
    const socketPath = path.join(tempDir, 'control');
    fs.writeFileSync(socketPath, '');
    const markerPath = warmMarkerPath(socketPath);

    const result = await acquireWarmSlot(socketPath, {
      reuse: true,
      connectTimeoutMs: 5000,
    });

    expect(result.role).toBe('ready');
    expect(result.waitedMs).toBe(0);
    expect(result.handle).toBeUndefined();
    expect(fs.existsSync(markerPath)).toBe(false);
  });
});
