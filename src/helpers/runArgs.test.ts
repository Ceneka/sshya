import { describe, expect, test } from 'bun:test';
import { Command } from 'commander';
import { insertRunCommandSeparator, optionSpecsFor, type CliOptionSpec } from './runArgs';

const runOptions: CliOptionSpec[] = [
  { names: ['--tty'] },
  { names: ['--allow-password'] },
  { names: ['--connect-timeout'], required: true },
  { names: ['--timeout'], required: true },
  { names: ['--no-cwd'] },
  { names: ['--no-reuse'] },
  { names: ['--no-stdin'] },
  { names: ['--secret-file'], required: true },
  { names: ['--secret-env'], required: true },
  { names: ['--max-output'], required: true },
  { names: ['--truncate'], required: true },
  { names: ['--tail'] },
  { names: ['--accept-new-host-key'] },
  { names: ['--strict-host-key'] },
  { names: ['--json'] },
  { names: ['-h', '--help'] },
];

const rootOptions: CliOptionSpec[] = [
  { names: ['-V', '--version'] },
  { names: ['-h', '--help'] },
];

const preprocess = (argv: string[]): string[] =>
  insertRunCommandSeparator(argv, runOptions, ['run', 'exec'], rootOptions);

describe('insertRunCommandSeparator', () => {
  test('inserts -- before a remote command with flags', () => {
    expect(preprocess(['run', 'web', 'ls', '-la'])).toEqual([
      'run', 'web', '--', 'ls', '-la',
    ]);
  });

  test('leaves the documented -- form untouched', () => {
    const argv = ['run', 'web', '--json', '--', 'uptime'];
    expect(preprocess(argv)).toEqual(argv);
  });

  test('keeps sshya options between alias and command', () => {
    expect(preprocess(['run', 'web', '--json', 'ls', '-la'])).toEqual([
      'run', 'web', '--json', '--', 'ls', '-la',
    ]);
    expect(preprocess(['run', 'web', '--timeout', '30', 'tail', '-n', '50', '/var/log/syslog'])).toEqual([
      'run', 'web', '--timeout', '30', '--', 'tail', '-n', '50', '/var/log/syslog',
    ]);
  });

  test('keeps options before the alias', () => {
    expect(preprocess(['run', '--json', 'web', 'ls', '-t'])).toEqual([
      'run', '--json', 'web', '--', 'ls', '-t',
    ]);
    expect(preprocess(['run', '--timeout', '30', 'web', 'tail', '-n', '50'])).toEqual([
      'run', '--timeout', '30', 'web', '--', 'tail', '-n', '50',
    ]);
  });

  test('supports --opt=value, --no-*, and repeated value options', () => {
    expect(preprocess(['run', 'web', '--max-output=64k', 'ls'])).toEqual([
      'run', 'web', '--max-output=64k', '--', 'ls',
    ]);
    expect(preprocess(['run', 'web', '--no-reuse', '--no-cwd', 'uptime'])).toEqual([
      'run', 'web', '--no-reuse', '--no-cwd', '--', 'uptime',
    ]);
    expect(preprocess([
      'run', 'web', '--secret-file', 'A=/x', '--secret-file', 'B=/y', '--', 'cmd',
    ])).toEqual([
      'run', 'web', '--secret-file', 'A=/x', '--secret-file', 'B=/y', '--', 'cmd',
    ]);
    expect(preprocess(['run', 'web', '--secret-file', 'A=/x', '--no-reuse', 'ls', '-la'])).toEqual([
      'run', 'web', '--secret-file', 'A=/x', '--no-reuse', '--', 'ls', '-la',
    ]);
  });

  test('treats flags after the command as part of the remote command', () => {
    expect(preprocess(['run', 'web', 'ls', '--json'])).toEqual([
      'run', 'web', '--', 'ls', '--json',
    ]);
    expect(preprocess(['run', 'web', '--json', 'ls', '--tty'])).toEqual([
      'run', 'web', '--json', '--', 'ls', '--tty',
    ]);
  });

  test('handles the exec alias and global options before run', () => {
    expect(preprocess(['exec', 'web', 'ls', '-la'])).toEqual([
      'exec', 'web', '--', 'ls', '-la',
    ]);
    expect(preprocess(['--version', 'run', 'web', 'ls', '-la'])).toEqual([
      '--version', 'run', 'web', '--', 'ls', '-la',
    ]);
  });

  test('does nothing without a remote command or for other commands', () => {
    expect(preprocess(['run', 'web', '--json'])).toEqual(['run', 'web', '--json']);
    expect(preprocess(['run', '--json'])).toEqual(['run', '--json']);
    expect(preprocess(['run', 'web', '--timeout'])).toEqual(['run', 'web', '--timeout']);
    expect(preprocess(['list', '--oneline'])).toEqual(['list', '--oneline']);
    expect(preprocess(['run', 'web', '--', 'ls', '-la'])).toEqual(['run', 'web', '--', 'ls', '-la']);
    expect(preprocess(['run', '--', 'web', 'ls', '-la'])).toEqual(['run', '--', 'web', 'ls', '-la']);
  });
});

describe('optionSpecsFor', () => {
  test('maps Commander option names and value arity, including --no-* flags', () => {
    const command = new Command()
      .option('--json', 'json')
      .option('--timeout <seconds>', 'timeout')
      .option('--maybe [value]', 'optional')
      .option('-p, --port <port>', 'port')
      .option('--no-reuse', 'no reuse');

    expect(optionSpecsFor(command)).toEqual([
      { names: ['--json'], required: false, optional: false },
      { names: ['--timeout'], required: true, optional: false },
      { names: ['--maybe'], required: false, optional: true },
      { names: ['-p', '--port'], required: true, optional: false },
      { names: ['--no-reuse'], required: false, optional: false },
    ]);
  });
});
