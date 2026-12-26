import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createExitMark, ExitMarkFilter, startsBackgroundJob, withExitMark } from './exitMark';

describe('startsBackgroundJob', () => {
  test.each([
    'cd /app && nohup ./worker >log 2>&1 </dev/null &',
    'sleep 5 & echo started',
    '(a; b)& wait',
    'job &\nother',
  ])('detects %j', command => expect(startsBackgroundJob(command)).toBe(true));

  test.each([
    'make && make install',
    'cmd >out 2>&1',
    'cmd &>out',
    'a |& b',
    'exec >/tmp/log; job &',
    'uptime',
  ])('ignores %j', command => expect(startsBackgroundJob(command)).toBe(false));
});

describe('ExitMarkFilter', () => {
  test('removes the mark at every possible chunk split', () => {
    const mark = createExitMark();
    const data = Buffer.from(`día __sshya\n${mark} 42\ntail`);
    for (let split = 0; split <= data.length; split += 1) {
      const filter = new ExitMarkFilter(mark);
      const out = Buffer.concat([filter.push(data.subarray(0, split)), filter.push(data.subarray(split)), filter.flush()]);
      expect(out.toString()).toBe('día __sshya\ntail');
      expect(filter.exitCode).toBe(42);
    }
  });

  test('returns held bytes when the stream ends without a mark', () => {
    const filter = new ExitMarkFilter('__sshya_exit_ab');
    expect(filter.push(Buffer.from('x __sshya_')).toString()).toBe('x ');
    expect(filter.flush().toString()).toBe('__sshya_');
    expect(filter.exitCode).toBeUndefined();
  });
});

describe('withExitMark', () => {
  const shells = ['sh', 'bash', 'dash', 'zsh'].filter(shell => spawnSync(shell, ['-c', 'true']).status === 0);
  test.each(shells)('%s announces the status on both streams and keeps it', shell => {
    for (const [command, status] of [['echo hi; false', 1], ['echo hi; exit 7', 7], ['echo hi', 0]] as const) {
      const result = spawnSync(shell, ['-c', withExitMark(command, 'MARK')], { encoding: 'utf8' });
      expect(result.status).toBe(status);
      expect(result.stdout).toBe(`hi\nMARK ${status}\n`);
      expect(result.stderr).toBe(`MARK ${status}\n`);
    }
  });
});
