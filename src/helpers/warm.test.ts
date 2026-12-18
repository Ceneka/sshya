import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { acquireWarmSlot, warmMarkerPath, type WarmSlotHandle } from './warm';

let tempDir: string;
const handles: WarmSlotHandle[] = [];
const servers: net.Server[] = [];

const listenUnix = async (socketPath: string): Promise<net.Server> => {
  const server = net.createServer((socket) => {
    socket.destroy();
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  return server;
};

/** Bind a Unix socket in a child and SIGKILL it, leaving a dead socket file. */
const createDeadSocketFile = async (socketPath: string): Promise<void> => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      "const net = require('net'); const s = net.createServer(); s.listen(process.argv[1], () => process.stdout.write('ready')); setInterval(() => {}, 1000);",
      socketPath,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  await new Promise<void>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('child did not bind the socket')), 5000);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      output += chunk;
      if (output.includes('ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('error', reject);
  });
  child.kill('SIGKILL');
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
};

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

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    handle.release();
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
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

    await listenUnix(socketPath);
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

  test('a follower re-elects when the marker disappears without a socket', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);

    const leader = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 5000,
    });
    expect(leader.role).toBe('leader');
    handles.push(leader.handle!);
    const oldNonce = (JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { nonce: string }).nonce;

    const started = Date.now();
    const followerPromise = acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 5000,
    });
    await sleep(30);
    leader.handle!.release();

    const follower = await followerPromise;
    expect(follower.role).toBe('leader');
    expect(follower.handle).toBeDefined();
    handles.push(follower.handle!);
    expect(follower.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { pid: number; nonce: string };
    expect(marker.pid).toBe(process.pid);
    expect(marker.nonce).not.toBe(oldNonce);
  });

  test('after a leader fails, one waiter leads and the others keep following', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);

    const leader = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 5000,
    });
    expect(leader.role).toBe('leader');
    handles.push(leader.handle!);

    const results: Array<Awaited<ReturnType<typeof acquireWarmSlot>> | undefined> = [undefined, undefined];
    const followers = [0, 1].map(index => acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 5000,
    }).then((result) => {
      results[index] = result;
      return result;
    }));
    await sleep(30);
    leader.handle!.release();

    await waitFor(() => results.some(result => result?.role === 'leader'), 1000);
    const winner = results.findIndex(result => result?.role === 'leader');
    const loser = 1 - winner;
    expect(winner).toBeGreaterThanOrEqual(0);
    expect(results[loser]).toBeUndefined();
    handles.push(results[winner]!.handle!);

    await listenUnix(socketPath);
    await waitFor(() => results[loser] !== undefined, 1000);
    expect(['follower', 'ready']).toContain(results[loser]!.role);
    expect(results[loser]!.handle).toBeUndefined();
    await Promise.all(followers);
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

  test('a live listening socket is the ready hot path', async () => {
    const socketPath = path.join(tempDir, 'control');
    await listenUnix(socketPath);
    const markerPath = warmMarkerPath(socketPath);

    const result = await acquireWarmSlot(socketPath, {
      reuse: true,
      connectTimeoutMs: 5000,
    });

    expect(result.role).toBe('ready');
    expect(result.waitedMs).toBeLessThan(100);
    expect(result.handle).toBeUndefined();
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  test('reaps a dead socket file and falls through to leader election', async () => {
    const socketPath = path.join(tempDir, 'control');
    await createDeadSocketFile(socketPath);
    expect(fs.existsSync(socketPath)).toBe(true);
    expect(fs.lstatSync(socketPath).isSocket()).toBe(true);

    const result = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 500,
    });

    expect(result.role).toBe('leader');
    expect(result.handle).toBeDefined();
    handles.push(result.handle!);
    expect(fs.existsSync(socketPath)).toBe(false);
    expect(fs.existsSync(warmMarkerPath(socketPath))).toBe(true);
  });

  test('reclaims an empty or pid-less marker only after 2 seconds', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);
    fs.writeFileSync(markerPath, '');

    // Fresh empty marker: not stale yet, so a follower waits until the deadline.
    const fresh = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 60,
      slackMs: 10,
    });
    expect(fresh.role).toBe('follower');
    expect(fresh.handle).toBeUndefined();

    const old = new Date(Date.now() - 5000);
    fs.utimesSync(markerPath, old, old);
    const reclaimed = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 5,
      connectTimeoutMs: 500,
    });
    expect(reclaimed.role).toBe('leader');
    expect(reclaimed.handle).toBeDefined();
    handles.push(reclaimed.handle!);
  });

  test('releasing a leader never removes a marker another caller replaced', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);

    const leader = await acquireWarmSlot(socketPath, {
      reuse: true,
      pollMs: 20,
      connectTimeoutMs: 500,
    });
    expect(leader.role).toBe('leader');
    const replacement = JSON.stringify({ pid: process.pid, at: Date.now(), nonce: 'replaced' });
    fs.writeFileSync(markerPath, replacement);

    leader.handle!.release();
    expect(fs.readFileSync(markerPath, 'utf8')).toBe(replacement);
    expect(fs.readdirSync(tempDir).filter(name => name.endsWith('.del'))).toEqual([]);
  });

  test('reads marker metadata and content through one fd', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);
    fs.writeFileSync(
      markerPath,
      JSON.stringify({ pid: 2_147_483_647, at: Date.now(), nonce: 'dead' }),
    );
    const originalReadFileSync = fs.readFileSync;
    (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = (() => {
      throw new Error('readFileSync must not be used for markers');
    }) as typeof fs.readFileSync;
    try {
      const result = await acquireWarmSlot(socketPath, {
        reuse: true,
        pollMs: 5,
        connectTimeoutMs: 500,
      });
      expect(result.role).toBe('leader');
      expect(result.handle).toBeDefined();
      handles.push(result.handle!);
    } finally {
      (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = originalReadFileSync;
    }
  });

  test('loops back to election when a marker disappears between EEXIST and read', async () => {
    const socketPath = path.join(tempDir, 'control');
    const markerPath = warmMarkerPath(socketPath);
    fs.writeFileSync(
      markerPath,
      JSON.stringify({ pid: process.pid, at: Date.now(), nonce: 'race' }),
    );
    const originalOpenSync = fs.openSync;
    let firstWx = true;
    (fs as unknown as { openSync: (...args: unknown[]) => unknown }).openSync = (
      filePath: unknown,
      flags?: unknown,
      mode?: unknown,
    ) => {
      if (filePath === markerPath && flags === 'wx' && firstWx) {
        firstWx = false;
        fs.unlinkSync(markerPath);
        const error = new Error('EEXIST') as NodeJS.ErrnoException;
        error.code = 'EEXIST';
        throw error;
      }
      return (originalOpenSync as (...args: unknown[]) => unknown).call(fs, filePath, flags, mode);
    };
    try {
      const result = await acquireWarmSlot(socketPath, {
        reuse: true,
        pollMs: 5,
        connectTimeoutMs: 500,
      });
      expect(result.role).toBe('leader');
      expect(result.handle).toBeDefined();
      handles.push(result.handle!);
    } finally {
      (fs as unknown as { openSync: typeof fs.openSync }).openSync = originalOpenSync;
    }
  });
});
