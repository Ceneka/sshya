import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { executeSshCommand } from '../connection/run';
import type { Connection } from '../database';
import { controlSocketPath } from './control';
import { warmMarkerPath } from './warm';
import {
  SSH_BIN,
  SSHD_BIN,
  createIsolation,
  startSshd,
  stopSshd,
} from '../../e2e/harness';

const sshdAvailable = fs.existsSync(SSHD_BIN) && fs.existsSync(SSH_BIN);

const replaceProcessEnv = (next: NodeJS.ProcessEnv): void => {
  for (const key of Object.keys(process.env)) {
    if (!(key in next)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, next);
};

describe('parallel cold calls against a real sshd', () => {
  test.skipIf(!sshdAvailable)(
    '6 concurrent executeSshCommand calls share one master without multiplexing warnings',
    async () => {
      const sshd = await startSshd();
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-warm-e2e-'));
      const iso = createIsolation(parent, 'warm', sshd);
      const previousEnv = { ...process.env };
      let socketPath: string | undefined;

      try {
        replaceProcessEnv(iso.env());

        const connection: Connection = {
          id: 1,
          alias: 'local',
          user: sshd.user,
          host: sshd.host,
          port: String(sshd.port),
          key_path: sshd.clientKeyPath,
          remote_path: iso.remoteDir,
        };
        socketPath = controlSocketPath(connection);

        const results = await Promise.all(
          Array.from({ length: 6 }, (_, index) =>
            executeSshCommand(connection, `printf ok${index}`, { timeoutMs: 20_000 }),
          ),
        );

        for (const [index, result] of results.entries()) {
          expect(result.ok).toBe(true);
          expect(result.exitCode).toBe(0);
          expect(result.signal).toBeNull();
          expect(result.stdout).toBe(`ok${index}`);
          expect(result.stderr).not.toContain('disabling multiplexing');
        }

        expect(fs.existsSync(socketPath)).toBe(true);
        expect(fs.existsSync(warmMarkerPath(socketPath))).toBe(false);
        // The leader created the master; at least the later callers attached to
        // it instead of opening their own connections.
        expect(results.some(result => result.reused)).toBe(true);

        const log = sshd.readLog();
        const accepted = log.match(/Accepted publickey/g) ?? [];
        expect(accepted).toHaveLength(1);

        const check = spawnSync(
          iso.sshWrapper,
          ['-S', socketPath, '-O', 'check', `${sshd.user}@${sshd.host}`],
          { encoding: 'utf8', timeout: 5_000 },
        );
        expect(check.status).toBe(0);
      } finally {
        if (socketPath && fs.existsSync(socketPath)) {
          spawnSync(
            iso.sshWrapper,
            ['-S', socketPath, '-O', 'exit', `${sshd.user}@${sshd.host}`],
            { encoding: 'utf8', timeout: 5_000 },
          );
        }
        replaceProcessEnv(previousEnv);
        await stopSshd(sshd);
        fs.rmSync(sshd.root, { recursive: true, force: true });
        fs.rmSync(parent, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
