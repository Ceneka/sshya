import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { OutputReadError, readOutput } from './outputReader';

let tempDir: string;
let counter = 0;
let previousDir: string | undefined;
let previousTtl: string | undefined;

const writeOutput = (
  id: string,
  lines: string[],
  options: { alias?: string; stream?: 'stdout' | 'stderr'; raw?: string } = {},
): void => {
  const dir = process.env.SSHYA_SPILL_DIR!;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stream = options.stream ?? 'stdout';
  const content = options.raw ?? (lines.length > 0 ? `${lines.join('\n')}\n` : '');
  fs.writeFileSync(path.join(dir, `${id}.${stream}`), content);
  const meta = {
    id,
    alias: options.alias ?? 'web',
    createdAt: Date.now(),
    exitCode: 0,
    stdoutBytes: stream === 'stdout' ? Buffer.byteLength(content) : 0,
    stderrBytes: stream === 'stderr' ? Buffer.byteLength(content) : 0,
    stdoutLines: stream === 'stdout' ? lines.length : 0,
    stderrLines: stream === 'stderr' ? lines.length : 0,
    spillTruncated: false,
  };
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(meta));
};

const numbered = (lines: string[]): string[] =>
  lines.map((text, index) => `${index + 1}\t${text}`);

const expectReadError = async (fn: () => Promise<unknown>): Promise<OutputReadError> => {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(OutputReadError);
    return error as OutputReadError;
  }
  throw new Error('Expected OutputReadError');
};

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-output-reader-test-'));
  previousDir = process.env.SSHYA_SPILL_DIR;
  previousTtl = process.env.SSHYA_SPILL_TTL;
});

beforeEach(() => {
  counter += 1;
  process.env.SSHYA_SPILL_DIR = path.join(tempDir, `spill-${counter}`);
  delete process.env.SSHYA_SPILL_TTL;
});

afterEach(() => {
  if (previousDir === undefined) {
    delete process.env.SSHYA_SPILL_DIR;
  } else {
    process.env.SSHYA_SPILL_DIR = previousDir;
  }
  if (previousTtl === undefined) {
    delete process.env.SSHYA_SPILL_TTL;
  } else {
    process.env.SSHYA_SPILL_TTL = previousTtl;
  }
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('readOutput line ranges', () => {
  const lines = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);

  test('returns a numbered forward range with pagination metadata', async () => {
    writeOutput('orange00001', lines);

    const result = await readOutput('orange00001', { offset: 3, limit: 4 });

    expect(result.ok).toBe(true);
    expect(result.id).toBe('orange00001');
    expect(result.stream).toBe('stdout');
    expect(result.totalLines).toBe(10);
    expect(result.startLine).toBe(3);
    expect(result.endLine).toBe(6);
    expect(result.hasMore).toBe(true);
    expect(result.nextOffset).toBe(7);
    expect(result.truncated).toBeUndefined();
    expect(result.content).toBe(
      lines.slice(2, 6).map((text, index) => `${index + 3}\t${text}`).join('\n'),
    );
  });

  test('defaults to the first 200 lines and reports no more', async () => {
    writeOutput('orange00002', lines);

    const result = await readOutput('orange00002');

    expect(result.startLine).toBe(1);
    expect(result.endLine).toBe(10);
    expect(result.hasMore).toBe(false);
    expect(result.nextOffset).toBeUndefined();
    expect(result.content).toBe(numbered(lines).join('\n'));
  });

  test('reports an offset past the end', async () => {
    writeOutput('orange00003', lines);

    const result = await readOutput('orange00003', { offset: 20 });

    expect(result.totalLines).toBe(10);
    expect(result.content).toBe('');
    expect(result.startLine).toBe(20);
    expect(result.endLine).toBe(19);
    expect(result.hasMore).toBe(false);
    expect(result.hint).toContain('past the end');
  });

  test('caps the content by maxBytes and reports the next line', async () => {
    writeOutput('orange00004', Array.from({ length: 20 }, () => '0123456789'));

    const result = await readOutput('orange00004', { maxBytes: 30 });

    expect(result.totalLines).toBe(20);
    expect(result.startLine).toBe(1);
    expect(result.endLine).toBe(2);
    expect(result.hasMore).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.nextOffset).toBe(3);
    expect(result.content).toBe('1\t0123456789\n2\t0123456789');
  });

  test('returns a partialLine for a single line longer than maxBytes without breaking UTF-8', async () => {
    writeOutput('orange00005', ['€'.repeat(20)]);

    const result = await readOutput('orange00005', { maxBytes: 8 });

    expect(result.truncated).toBe(true);
    expect(result.partialLine).toBe(true);
    expect(result.nextOffset).toBeUndefined();
    expect(result.hasMore).toBe(false);
    expect(result.hint).toContain('maxBytes');
    expect(result.content).toBe('1\t€€');
    expect(result.content).not.toContain('\uFFFD');
  });
});

describe('readOutput tail', () => {
  const lines = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);

  test('returns the last N lines', async () => {
    writeOutput('otail000001', lines);

    const result = await readOutput('otail000001', { tail: 3 });

    expect(result.content).toBe(
      lines.slice(-3).map((text, index) => `${index + 8}\t${text}`).join('\n'),
    );
    expect(result.startLine).toBe(8);
    expect(result.endLine).toBe(10);
    expect(result.hasMore).toBe(false);
    expect(result.truncated).toBeUndefined();
  });

  test('tail larger than the file returns everything', async () => {
    writeOutput('otail000002', lines);

    const result = await readOutput('otail000002', { tail: 50 });

    expect(result.totalLines).toBe(10);
    expect(result.startLine).toBe(1);
    expect(result.endLine).toBe(10);
    expect(result.content).toBe(numbered(lines).join('\n'));
  });

  test('keeps the newest lines within maxBytes and marks truncation', async () => {
    writeOutput('otail000003', lines);

    const result = await readOutput('otail000003', { tail: 5, maxBytes: 12 });

    expect(result.truncated).toBe(true);
    expect(result.content).toBe('10\tline 10');
    expect(result.startLine).toBe(10);
    expect(result.endLine).toBe(10);
  });
});

describe('readOutput grep', () => {
  const lines = [
    'alpha',
    'beta',
    'gamma',
    'delta',
    'alpha two',
    'epsilon',
    'zeta',
    'alpha three',
    'theta',
    'iota',
  ];

  test('returns matches with context, numbered, grouped by --', async () => {
    writeOutput('ogrep000001', lines);

    const result = await readOutput('ogrep000001', { grep: 'alpha', context: 1 });

    expect(result.ok).toBe(true);
    expect(result.matches).toBe(3);
    expect(result.totalLines).toBe(10);
    expect(result.content).toBe([
      '1\talpha',
      '2\tbeta',
      '--',
      '4\tdelta',
      '5\talpha two',
      '6\tepsilon',
      '7\tzeta',
      '8\talpha three',
      '9\ttheta',
    ].join('\n'));
    expect(result.startLine).toBe(1);
    expect(result.endLine).toBe(9);
    expect(result.truncated).toBeUndefined();
  });

  test('without context only matching lines are returned', async () => {
    writeOutput('ogrep000002', lines);

    const result = await readOutput('ogrep000002', { grep: 'alpha' });

    expect(result.content).toBe('1\talpha\n--\n5\talpha two\n--\n8\talpha three');
  });

  test('reports zero matches with totalLines', async () => {
    writeOutput('ogrep000003', lines);

    const result = await readOutput('ogrep000003', { grep: 'missing' });

    expect(result.matches).toBe(0);
    expect(result.totalLines).toBe(10);
    expect(result.content).toBe('');
    expect(result.truncated).toBeUndefined();
  });

  test('caps grep output by maxBytes while keeping the total match count', async () => {
    writeOutput('ogrep000004', lines);

    const result = await readOutput('ogrep000004', { grep: 'alpha', maxBytes: 10 });

    expect(result.matches).toBe(3);
    expect(result.truncated).toBe(true);
    expect(result.content).toBe('1\talpha');
  });

  test('rejects an invalid regex with invalid_pattern', async () => {
    writeOutput('ogrep000005', lines);

    const error = await expectReadError(() => readOutput('ogrep000005', { grep: '(' }));
    expect(error.errorKind).toBe('invalid_pattern');
    expect(error.hint).toContain('regular expression');
  });

  test('rejects grep combined with offset or tail, and context without grep', async () => {
    writeOutput('ogrep000006', lines);

    const withOffset = await expectReadError(() => readOutput('ogrep000006', { grep: 'a', offset: 1 }));
    expect(withOffset.errorKind).toBe('invalid_input');
    const withTail = await expectReadError(() => readOutput('ogrep000006', { grep: 'a', tail: 1 }));
    expect(withTail.errorKind).toBe('invalid_input');
    const lonelyContext = await expectReadError(() => readOutput('ogrep000006', { context: 2 }));
    expect(lonelyContext.errorKind).toBe('invalid_input');
  });
});

describe('readOutput line handling and perf', () => {
  test('strips one trailing CR from CRLF lines for display, tail, and grep', async () => {
    writeOutput('ocrlf000001', [], { raw: 'alpha\r\nbeta\r\n' });

    const range = await readOutput('ocrlf000001');
    expect(range.totalLines).toBe(2);
    expect(range.content).toBe('1\talpha\n2\tbeta');

    const tail = await readOutput('ocrlf000001', { tail: 1 });
    expect(tail.content).toBe('2\tbeta');

    const grep = await readOutput('ocrlf000001', { grep: '^beta$' });
    expect(grep.matches).toBe(1);
    expect(grep.content).toBe('2\tbeta');
  });

  test('reads an 8 MiB single line quickly and returns at most maxBytes', async () => {
    const huge = 'a'.repeat(8 * 1024 * 1024);
    writeOutput('ohuge000001', [], { raw: huge });

    const started = Date.now();
    const result = await readOutput('ohuge000001', { maxBytes: 512 });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1000);
    expect(result.totalLines).toBe(1);
    expect(result.partialLine).toBe(true);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(512);
    expect(result.content.startsWith('1\t')).toBe(true);
  });

  test('grep matches only the first 64 KiB of a long line', async () => {
    const line = `early ${'x'.repeat(70 * 1024)} late-needle`;
    writeOutput('ogrep000105', [], { raw: `${line}\n` });

    const early = await readOutput('ogrep000105', { grep: 'early' });
    expect(early.matches).toBe(1);
    const late = await readOutput('ogrep000105', { grep: 'late-needle' });
    expect(late.matches).toBe(0);
  });
});

describe('readOutput validation and errors', () => {
  test('reads stderr when requested and reports a missing stream', async () => {
    writeOutput('oerr0000001', ['err one', 'err two'], { stream: 'stderr' });

    const result = await readOutput('oerr0000001', { stream: 'stderr' });
    expect(result.stream).toBe('stderr');
    expect(result.content).toBe('1\terr one\n2\terr two');

    const missingStdout = await expectReadError(() => readOutput('oerr0000001', { stream: 'stdout' }));
    expect(missingStdout.errorKind).toBe('output_not_found');
    expect(missingStdout.message).toContain('stdout');
  });

  test('unknown ids return output_not_found with the TTL hint', async () => {
    process.env.SSHYA_SPILL_TTL = '120';
    const error = await expectReadError(() => readOutput('omissing0001'));

    expect(error.errorKind).toBe('output_not_found');
    expect(error.hint).toContain('SSHYA_SPILL_TTL');
    expect(error.hint).toContain('120');
  });

  test('bad ids are rejected before touching the filesystem', async () => {
    for (const id of ['../etc/passwd', 'oBAD', 'oabc', 'xabc123456', 'orange/00001']) {
      const error = await expectReadError(() => readOutput(id));
      expect({ id, errorKind: error.errorKind }).toEqual({ id, errorKind: 'invalid_input' });
    }
  });

  test('validates option combinations and bounds', async () => {
    writeOutput('ovalid00001', ['one']);

    const both = await expectReadError(() => readOutput('ovalid00001', { offset: 1, tail: 1 }));
    expect(both.errorKind).toBe('invalid_input');
    const tooLarge = await expectReadError(() => readOutput('ovalid00001', { maxBytes: 256 * 1024 + 1 }));
    expect(tooLarge.errorKind).toBe('invalid_input');
    const limit = await expectReadError(() => readOutput('ovalid00001', { limit: 2001 }));
    expect(limit.errorKind).toBe('invalid_input');
    const context = await expectReadError(() => readOutput('ovalid00001', { grep: 'o', context: 21 }));
    expect(context.errorKind).toBe('invalid_input');
  });
});
