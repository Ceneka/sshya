import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { getControlDir } from './control';
import {
  buildInteractiveSshArgs,
  buildRemoteCommandLine,
  buildSshArgs,
  resolveWarmConnectTimeoutMs,
  sshConnectTimeoutSeconds,
} from './ssh';
import { buildSecretsPreamble } from './secrets';
import { parseByteSize } from './capture';
import type { Connection } from '../database';

const connection: Connection = {
  id: 1,
  alias: 'web',
  user: 'root',
  host: '203.0.113.10',
  port: '2222',
  key_path: '/home/me/.ssh/id_ed25519',
};

describe('buildSshArgs', () => {
  test('builds a non-interactive command with pooled connection options', () => {
    const args = buildSshArgs(connection, {
      tty: false,
      batchMode: true,
      connectTimeout: 10,
      reuse: true,
      hostKeyChecking: 'accept-new',
    });

    expect(args).toContain('-T');
    expect(args).toContain('BatchMode=yes');
    expect(args).toContain('ConnectTimeout=10');
    expect(args).toContain('IdentitiesOnly=yes');
    expect(args).toContain('StrictHostKeyChecking=accept-new');
    expect(args).toContain('ControlMaster=auto');
    const controlPath = args.find(arg => arg.startsWith('ControlPath='));
    expect(controlPath).toBeDefined();
    expect(controlPath!.startsWith(`ControlPath=${getControlDir()}`)).toBe(true);
    expect(args.some(arg => arg.startsWith('ControlPersist='))).toBe(true);
    expect(args.at(-1)).toBe('root@203.0.113.10');
  });

  test('omits ControlMaster when reuse is off', () => {
    const args = buildSshArgs(connection, { reuse: false });
    expect(args.some(arg => arg.startsWith('ControlMaster='))).toBe(false);
  });

  test('does not pool unless the caller asks for it', () => {
    const args = buildSshArgs(connection);
    expect(args.some(arg => arg.startsWith('ControlMaster='))).toBe(false);
  });

  test('non-interactive tty requests force a pseudo-terminal with -tt', () => {
    const args = buildSshArgs(connection, { tty: true });
    expect(args).toContain('-tt');
    expect(args).not.toContain('-t');
  });

  test('interactive sessions allocate a TTY and skip pooling', () => {
    const args = buildInteractiveSshArgs({ ...connection, remote_path: '/srv/app' });
    expect(args).toContain('-t');
    expect(args).not.toContain('-tt');
    expect(args.some(arg => arg.startsWith('ControlMaster='))).toBe(false);
    expect(args.at(-1)).toBe('cd -- /srv/app && exec "$SHELL" -l');
  });

  test('passes a remote path that starts with a dash after --', () => {
    const args = buildInteractiveSshArgs({ ...connection, remote_path: '-srv/app' });
    expect(args.at(-1)).toBe('cd -- -srv/app && exec "$SHELL" -l');
  });

  test('mirrors the ConnectTimeout rounding for fractional, omitted, and <= 0 values', () => {
    const fractional = buildSshArgs(connection, { batchMode: true, connectTimeout: 2.9 });
    expect(fractional).toContain('ConnectTimeout=2');
    expect(sshConnectTimeoutSeconds(2.9)).toBe(2);
    expect(resolveWarmConnectTimeoutMs(2.9)).toBe(2000);
    expect(resolveWarmConnectTimeoutMs(10)).toBe(10_000);
    expect(resolveWarmConnectTimeoutMs(undefined)).toBe(10_000);
    expect(resolveWarmConnectTimeoutMs(0)).toBe(10_000);
    expect(resolveWarmConnectTimeoutMs(-3)).toBe(10_000);
    const omitted = buildSshArgs(connection, { batchMode: true, connectTimeout: 0 });
    expect(omitted.some(arg => arg.startsWith('ConnectTimeout='))).toBe(false);
  });
});

describe('buildRemoteCommandLine', () => {
  test('quotes the remote path and preserves the command', () => {
    const line = buildRemoteCommandLine({ ...connection, remote_path: "/srv/it's here" }, 'ls -la');
    expect(line).toBe("cd -- '/srv/it'\\''s here' || exit 1\nls -la");
  });

  test('does not let a leading dash turn cd into an option', () => {
    expect(buildRemoteCommandLine({ ...connection, remote_path: '-srv/app' }, 'pwd'))
      .toBe('cd -- -srv/app || exit 1\npwd');
  });

  test('can skip cwd', () => {
    expect(buildRemoteCommandLine({ ...connection, remote_path: '/srv' }, 'uptime', { cwd: false }))
      .toBe('uptime');
  });

  test('expands a home-relative remote path instead of quoting the tilde', () => {
    expect(buildRemoteCommandLine({ ...connection, remote_path: '~/srv it' }, 'pwd'))
      .toBe(`cd -- "$HOME"/'srv it' || exit 1\npwd`);
  });

  test('leaves a multi-line script byte for byte after the cd guard', () => {
    const script = "cat <<'EOF'\nhello\nEOF";
    expect(buildRemoteCommandLine({ ...connection, remote_path: '/srv' }, script))
      .toBe(`cd -- /srv || exit 1\n${script}`);
    // No trailing newline: the guard must not depend on the command ending
    // with one, or a final line could be swallowed by the shell.
    expect(buildRemoteCommandLine({ ...connection, remote_path: '/srv' }, 'printf x'))
      .toBe('cd -- /srv || exit 1\nprintf x');
  });

  test('a failed cd fails the whole script instead of running it in $HOME', () => {
    const line = buildRemoteCommandLine(
      { ...connection, remote_path: '/nonexistent/sshya-ssh-test' },
      'echo first\necho second',
    );
    const result = spawnSync('sh', ['-c', line], { encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('cd');
  });

  test('places the secrets preamble before the cd guard and command', () => {
    const preamble = buildSecretsPreamble([{ name: 'TOKEN' }, { name: 'OTHER' }]);
    const line = buildRemoteCommandLine(
      { ...connection, remote_path: '/srv/app' },
      'echo "$TOKEN"',
      { secrets: [{ name: 'TOKEN' }, { name: 'OTHER' }] },
    );
    expect(line).toBe(`${preamble}\ncd -- /srv/app || exit 1\necho "$TOKEN"`);
    expect(line.indexOf('unset __sshya_n')).toBeLessThan(line.indexOf('cd --'));
  });

  test('keeps the preamble before the command when cwd is skipped', () => {
    const preamble = buildSecretsPreamble([{ name: 'TOKEN' }]);
    const line = buildRemoteCommandLine(
      { ...connection, remote_path: '/srv/app' },
      'printf %s "$TOKEN"',
      { cwd: false, secrets: [{ name: 'TOKEN' }] },
    );
    expect(line).toBe(`${preamble}\nprintf %s "$TOKEN"`);
  });
});

describe('parseByteSize', () => {
  test('understands common suffixes', () => {
    expect(parseByteSize('1024')).toBe(1024);
    expect(parseByteSize('64k')).toBe(64 * 1024);
    expect(parseByteSize('1.5m')).toBe(Math.floor(1.5 * 1024 * 1024));
    expect(parseByteSize('2GiB')).toBe(2 * 1024 * 1024 * 1024);
  });

  test('rejects junk', () => {
    expect(parseByteSize('abc')).toBeUndefined();
    expect(parseByteSize('0')).toBeUndefined();
  });
});
