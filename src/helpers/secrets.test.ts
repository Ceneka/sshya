import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MAX_SECRET_BYTES,
  MAX_SECRETS,
  SecretError,
  buildSecretsPreamble,
  encodeSecretsHeader,
  loadCliSecrets,
  loadSecretFiles,
  parseSecretEnvArg,
  parseSecretFileArg,
  readSecretFile,
  redactSecrets,
  secretTtyError,
  stripOneTrailingNewline,
  validateSecrets,
} from './secrets';

let tempDir: string;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-secrets-test-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const expectSecretError = (fn: () => unknown, contains?: string): SecretError => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SecretError);
    const secretError = error as SecretError;
    expect(secretError.errorKind).toBe('invalid_input');
    if (contains !== undefined) {
      expect(secretError.message).toContain(contains);
    }
    return secretError;
  }
  throw new Error('Expected a SecretError');
};

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

describe('secret validation and encoding', () => {
  test('accepts valid names and rejects reserved or malformed names', () => {
    expect(() => validateSecrets([
      { name: 'TOKEN', value: 'x' },
      { name: '_lower_1', value: 'y' },
    ])).not.toThrow();

    for (const name of ['1TOKEN', 'TO KEN', '', 'TOKEN-X', '__sshya', '__sshya_n', '__sshyax']) {
      const error = expectSecretError(() => validateSecrets([{ name, value: 'x' }]));
      expect(error.message).toContain('secret name');
    }
  });

  test('rejects duplicate names and more than 16 secrets', () => {
    expectSecretError(
      () => validateSecrets([{ name: 'TOKEN', value: 'a' }, { name: 'TOKEN', value: 'b' }]),
      'Duplicate secret name',
    );

    const sixteen = Array.from({ length: MAX_SECRETS }, (_, index) => ({
      name: `S${index}`,
      value: 'v',
    }));
    expect(() => validateSecrets(sixteen)).not.toThrow();

    const tooMany = [...sixteen, { name: 'EXTRA', value: 'v' }];
    expectSecretError(() => validateSecrets(tooMany), `at most ${MAX_SECRETS}`);
  });

  test('rejects NUL bytes and values over 64 KiB', () => {
    expectSecretError(() => validateSecrets([{ name: 'TOKEN', value: 'abc\0def' }]), 'NUL byte');
    expect(() => validateSecrets([{ name: 'TOKEN', value: 'a'.repeat(MAX_SECRET_BYTES) }])).not.toThrow();
    expectSecretError(
      () => validateSecrets([{ name: 'TOKEN', value: 'a'.repeat(MAX_SECRET_BYTES + 1) }]),
      '64 KiB',
    );
  });

  test('encodes length-prefixed UTF-8 headers in order without extra newlines', () => {
    const secrets = [
      { name: 'TOKEN', value: 'abc' },
      { name: 'UNICODE', value: 'ñ€' },
    ];
    const header = encodeSecretsHeader(secrets);
    const expected = Buffer.concat([
      Buffer.from('3\n', 'ascii'),
      Buffer.from('abc', 'utf8'),
      Buffer.from(`${Buffer.byteLength('ñ€', 'utf8')}\n`, 'ascii'),
      Buffer.from('ñ€', 'utf8'),
    ]);

    expect(header.equals(expected)).toBe(true);
    expect(header.toString('utf8')).toBe('3\nabc5\nñ€');
    expect(encodeSecretsHeader([]).length).toBe(0);
  });

  test('builds a preamble that reads each name in order and unsets the length var', () => {
    const preamble = buildSecretsPreamble([{ name: 'TOKEN' }, { name: 'OTHER' }]);
    expect(preamble).toBe([
      `IFS= read -r __sshya_n || exit 97; TOKEN=$(dd bs=1 count="$__sshya_n" 2>/dev/null; printf x); TOKEN=\${TOKEN%x}; export TOKEN`,
      `IFS= read -r __sshya_n || exit 97; OTHER=$(dd bs=1 count="$__sshya_n" 2>/dev/null; printf x); OTHER=\${OTHER%x}; export OTHER`,
      'unset __sshya_n',
    ].join('\n'));
    expect(buildSecretsPreamble([])).toBe('');
    expectSecretError(() => buildSecretsPreamble([{ name: 'BAD-NAME' }]), 'secret name');
  });

  test('the tty error is invalid_input with a hint naming tty', () => {
    const error = secretTtyError();
    expect(error.errorKind).toBe('invalid_input');
    expect(error.message).toContain('TTY');
    expect(error.hint).toContain('tty');
  });
});

describe('secret loading', () => {
  test('strips exactly one trailing newline (LF or CRLF)', () => {
    expect(stripOneTrailingNewline('tok\n')).toBe('tok');
    expect(stripOneTrailingNewline('tok\r\n')).toBe('tok');
    expect(stripOneTrailingNewline('tok\n\n')).toBe('tok\n');
    expect(stripOneTrailingNewline('tok\r')).toBe('tok\r');
    expect(stripOneTrailingNewline('tok')).toBe('tok');
  });

  test('parses NAME=PATH and NAME[=LOCALVAR] specs', () => {
    expect(parseSecretFileArg('TOKEN=/tmp/a=b')).toEqual({ name: 'TOKEN', filePath: '/tmp/a=b' });
    for (const bad of ['TOKEN', '=PATH', 'TOKEN=']) {
      expectSecretError(() => parseSecretFileArg(bad), '--secret-file');
    }
    expectSecretError(() => parseSecretFileArg('1BAD=/x'), 'secret name');

    expect(parseSecretEnvArg('TOKEN')).toEqual({ name: 'TOKEN', localVar: 'TOKEN' });
    expect(parseSecretEnvArg('TOKEN=LOCAL_TOKEN')).toEqual({ name: 'TOKEN', localVar: 'LOCAL_TOKEN' });
    for (const bad of ['TOKEN=', '=LOCAL']) {
      expectSecretError(() => parseSecretEnvArg(bad), '--secret-env');
    }
    expectSecretError(() => parseSecretEnvArg('1BAD'), 'secret name');
  });

  test('reads files, strips one newline, and reports the path without content', () => {
    const lf = path.join(tempDir, 'lf.txt');
    const crlf = path.join(tempDir, 'crlf.txt');
    fs.writeFileSync(lf, 'secret-value\n');
    fs.writeFileSync(crlf, 'line1\r\nline2\r\n');

    expect(readSecretFile('TOKEN', lf)).toEqual({ name: 'TOKEN', value: 'secret-value' });
    expect(readSecretFile('TOKEN', crlf)).toEqual({ name: 'TOKEN', value: 'line1\r\nline2' });

    const missing = path.join(tempDir, 'missing-secret.txt');
    const missingError = expectSecretError(() => readSecretFile('TOKEN', missing), missing);
    expect(missingError.message).not.toContain('secret-value');

    const directoryError = expectSecretError(() => readSecretFile('TOKEN', tempDir), tempDir);
    expect(directoryError.message).toContain('TOKEN');
  });

  test('loads MCP secretFiles in order and rejects invalid names / values', () => {
    const first = path.join(tempDir, 'first.txt');
    const second = path.join(tempDir, 'second.txt');
    fs.writeFileSync(first, 'one\n');
    fs.writeFileSync(second, 'two');

    expect(loadSecretFiles({ FIRST: first, SECOND: second })).toEqual([
      { name: 'FIRST', value: 'one' },
      { name: 'SECOND', value: 'two' },
    ]);
    expectSecretError(() => loadSecretFiles({ '1BAD': first }), 'secret name');
    expectSecretError(() => loadSecretFiles({ __sshya_x: first }), 'reserved');

    const nulFile = path.join(tempDir, 'nul.txt');
    fs.writeFileSync(nulFile, 'top\0secret');
    const nulError = expectSecretError(() => loadSecretFiles({ TOKEN: nulFile }), 'NUL byte');
    expect(nulError.message).not.toContain('top');
  });

  test('loads CLI files then env vars and rejects duplicates or missing vars', () => {
    const file = path.join(tempDir, 'cli-secret.txt');
    fs.writeFileSync(file, 'from-file\n');

    const loaded = loadCliSecrets(
      { secretFiles: [`FILE_TOKEN=${file}`], secretEnvs: ['ENV_TOKEN', 'ALIAS=LOCAL_VALUE'] },
      { LOCAL_VALUE: 'from-env', ENV_TOKEN: 'env-token' } as NodeJS.ProcessEnv,
    );
    expect(loaded).toEqual([
      { name: 'FILE_TOKEN', value: 'from-file' },
      { name: 'ENV_TOKEN', value: 'env-token' },
      { name: 'ALIAS', value: 'from-env' },
    ]);

    expectSecretError(
      () => loadCliSecrets(
        { secretFiles: [`TOKEN=${file}`], secretEnvs: ['TOKEN'] },
        { TOKEN: 'other' } as NodeJS.ProcessEnv,
      ),
      'Duplicate secret name',
    );

    const missing = expectSecretError(
      () => loadCliSecrets({ secretEnvs: ['TOKEN=MISSING_LOCAL'] }, {} as NodeJS.ProcessEnv),
      'MISSING_LOCAL',
    );
    expect(missing.message).toContain('TOKEN=MISSING_LOCAL');
    expect(missing.message).not.toContain('undefined');
  });
});

describe('secret redaction', () => {
  test('replaces values >= 4 bytes everywhere and ignores shorter ones', () => {
    const short = redactSecrets('abc abc', [{ name: 'SHORT', value: 'abc' }]);
    expect(short).toEqual({ text: 'abc abc', redacted: false });

    const long = redactSecrets('xabcdabcd', [{ name: 'TOKEN', value: 'abcd' }]);
    expect(long).toEqual({ text: 'x[REDACTED:TOKEN][REDACTED:TOKEN]', redacted: true });

    const utf8 = redactSecrets('ññ!', [{ name: 'UNICODE', value: 'ññ' }]);
    expect(utf8).toEqual({ text: '[REDACTED:UNICODE]!', redacted: true });
  });

  test('redacts multiline secrets whole and each non-empty line >= 8 bytes', () => {
    const value = 'firstlinevalue\nsmall\nsecondlinevalue';
    const secrets = [{ name: 'KEY', value }];

    const whole = redactSecrets(`prefix ${value} suffix`, secrets);
    expect(whole).toEqual({ text: 'prefix [REDACTED:KEY] suffix', redacted: true });

    const lines = redactSecrets('out firstlinevalue and secondlinevalue and small and ', secrets);
    expect(lines).toEqual({
      text: 'out [REDACTED:KEY] and [REDACTED:KEY] and small and ',
      redacted: true,
    });

    const shortLine = redactSecrets('small stays', secrets);
    expect(shortLine).toEqual({ text: 'small stays', redacted: false });
  });

  test('prefers the longest matching secret and handles empty input', () => {
    const result = redactSecrets('abcdefgh', [
      { name: 'SHORT', value: 'abcd' },
      { name: 'TOKEN', value: 'abcdefgh' },
    ]);
    expect(result).toEqual({ text: '[REDACTED:TOKEN]', redacted: true });
    expect(redactSecrets('', [{ name: 'TOKEN', value: 'abcd' }])).toEqual({ text: '', redacted: false });
  });
});

describe('remote preamble shell integration', () => {
  const shellCommands: Array<{ name: string; command: string; args: string[] }> = [];
  if (Bun.which('sh')) shellCommands.push({ name: 'sh', command: 'sh', args: ['-c'] });
  if (Bun.which('bash')) shellCommands.push({ name: 'bash', command: 'bash', args: ['-c'] });
  if (Bun.which('zsh')) shellCommands.push({ name: 'zsh', command: 'zsh', args: ['-c'] });
  if (Bun.which('busybox')) shellCommands.push({ name: 'busybox sh', command: 'busybox', args: ['sh', '-c'] });

  test('each shell reads exact values (multiline, special chars, UTF-8, empty) and leaves user stdin intact', () => {
    const secrets = [
      { name: 'TRAILING', value: 'line one\nline two\n\n' },
      { name: 'SPECIAL', value: "a'b\"c$d`e\\f €ñ\t" },
      { name: 'EMPTY', value: '' },
    ];
    const userInput = Buffer.from('user stdin payload\nsecond line\n', 'utf8');
    const stdin = Buffer.concat([encodeSecretsHeader(secrets), userInput]);
    const preamble = buildSecretsPreamble(secrets);

    expect(preamble).not.toContain('line one');
    expect(preamble).not.toContain('€ñ');
    expect(shellCommands.length).toBeGreaterThan(0);

    for (const shell of shellCommands) {
      const suffix = shell.name.replace(/\s+/g, '-');
      const trailingOut = path.join(tempDir, `${suffix}-trailing`);
      const specialOut = path.join(tempDir, `${suffix}-special`);
      const emptyOut = path.join(tempDir, `${suffix}-empty`);
      const restOut = path.join(tempDir, `${suffix}-rest`);
      const script = [
        preamble,
        `printf '%s' "$TRAILING" > ${shellQuote(trailingOut)}`,
        `printf '%s' "$SPECIAL" > ${shellQuote(specialOut)}`,
        `printf '%s' "$EMPTY" > ${shellQuote(emptyOut)}`,
        `cat > ${shellQuote(restOut)}`,
      ].join('\n');

      const result = spawnSync(shell.command, [...shell.args, script], { input: stdin });
      if (result.status !== 0 || result.error) {
        throw new Error(
          `${shell.name} failed (status ${String(result.status)}): ${result.stderr?.toString() ?? result.error?.message ?? ''}`,
        );
      }

      expect(fs.readFileSync(trailingOut).equals(Buffer.from(secrets[0]!.value, 'utf8'))).toBe(true);
      expect(fs.readFileSync(specialOut).equals(Buffer.from(secrets[1]!.value, 'utf8'))).toBe(true);
      expect(fs.readFileSync(emptyOut).length).toBe(0);
      expect(fs.readFileSync(restOut).equals(userInput)).toBe(true);
    }
  });
});
