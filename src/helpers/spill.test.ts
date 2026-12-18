import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Connection } from '../database';
import { ByteCapture } from './capture';
import { executeSshCommand } from '../connection/run';
import { redactSecrets } from './secrets';
import {
  OUTPUT_ID_RE,
  cleanupSpills,
  clearOutputs,
  createOutputSpill,
  getSpillDir,
  getSpillMaxBytes,
  getSpillTtlSeconds,
  isValidOutputId,
  listOutputs,
  readOutputMeta,
  spillEnabled,
} from './spill';

const ENV_KEYS = [
  'SSHYA_SPILL',
  'SSHYA_SPILL_DIR',
  'SSHYA_SPILL_MAX',
  'SSHYA_SPILL_TTL',
  'SSHYA_SSH_BIN',
  'XDG_RUNTIME_DIR',
];

let tempDir: string;
let counter = 0;
let savedEnv: Record<string, string | undefined>;

const writeScript = (name: string, body: string): string => {
  const file = path.join(tempDir, `${counter}-${name}`);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};

const writeExecSsh = (name: string): string =>
  writeScript(name, 'for last; do :; done\nexec sh -c "$last"');

const connection: Connection = {
  id: 1,
  alias: 'web',
  user: 'tester',
  host: '127.0.0.1',
  port: '22',
};

const finishMeta = (capture: ByteCapture | undefined, stderr?: ByteCapture) => ({
  exitCode: 0,
  stdoutBytes: capture?.totalBytes ?? 0,
  stderrBytes: stderr?.totalBytes ?? 0,
  stdoutLines: capture?.lineCount ?? 0,
  stderrLines: stderr?.lineCount ?? 0,
});

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-spill-test-'));
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
});

beforeEach(() => {
  counter += 1;
  for (const key of ['SSHYA_SPILL', 'SSHYA_SPILL_MAX', 'SSHYA_SPILL_TTL', 'SSHYA_SSH_BIN']) {
    delete process.env[key];
  }
  process.env.SSHYA_SPILL_DIR = path.join(tempDir, `out-${counter}`);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('lazy spill', () => {
  test('does not touch disk when the stream stays within the cap', () => {
    const spill = createOutputSpill('web')!;
    const capture = new ByteCapture({
      maxBytes: 100,
      mode: 'headtail',
      spill: spill.stream('stdout'),
    });
    capture.write('hello\n');
    capture.write('world\n');

    const summary = spill.finish(finishMeta(capture));

    expect(summary).toEqual({});
    expect(capture.truncated).toBe(false);
    expect(capture.text()).toBe('hello\nworld\n');
    expect(capture.text()).not.toContain('read_output');
    expect(fs.existsSync(process.env.SSHYA_SPILL_DIR!)).toBe(false);
  });

  test('writes the exact full bytes in order for head, tail, and headtail modes', () => {
    const full = Buffer.from('alpha é € 😀\nbeta line\n'.repeat(30));

    for (const mode of ['head', 'tail', 'headtail'] as const) {
      process.env.SSHYA_SPILL_DIR = path.join(tempDir, `mode-${counter}-${mode}`);
      const spill = createOutputSpill('web')!;
      const capture = new ByteCapture({
        maxBytes: 64,
        mode,
        spill: spill.stream('stdout'),
      });
      // Deliberately split inside multibyte code points.
      for (let offset = 0; offset < full.length; offset += 7) {
        capture.write(full.subarray(offset, offset + 7));
      }

      const summary = spill.finish(finishMeta(capture));
      expect(summary.outputId).toMatch(OUTPUT_ID_RE);
      const id = summary.outputId!;
      expect(spill.finish(finishMeta(capture)).outputId).toBe(id);

      const dir = process.env.SSHYA_SPILL_DIR!;
      expect(fs.readFileSync(path.join(dir, `${id}.stdout`)).equals(full)).toBe(true);
      expect(fs.existsSync(path.join(dir, `${id}.stderr`))).toBe(false);

      const text = capture.text();
      expect(text).toContain(`read_output id=${id}`);
      expect(text).toContain(`(CLI: sshya output ${id})`);
      expect(text).not.toContain('\uFFFD');

      const meta = readOutputMeta(id);
      expect(meta).toEqual({
        id,
        alias: 'web',
        createdAt: expect.any(Number),
        exitCode: 0,
        stdoutBytes: full.length,
        stderrBytes: 0,
        stdoutLines: capture.lineCount,
        stderrLines: 0,
        spillTruncated: false,
      });
      expect(fs.statSync(path.join(dir, `${id}.stdout`)).mode & 0o777).toBe(0o600);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  test('shares one id across streams and stores only truncated streams', () => {
    const spill = createOutputSpill('web')!;
    const stdout = new ByteCapture({ maxBytes: 10, spill: spill.stream('stdout') });
    const stderr = new ByteCapture({ maxBytes: 10, spill: spill.stream('stderr') });
    stdout.write('tiny');
    stderr.write('e'.repeat(50));

    const summary = spill.finish(finishMeta(stdout, stderr));
    const id = summary.outputId!;
    const dir = process.env.SSHYA_SPILL_DIR!;
    expect(fs.existsSync(path.join(dir, `${id}.stdout`))).toBe(false);
    expect(fs.readFileSync(path.join(dir, `${id}.stderr`), 'utf8')).toBe('e'.repeat(50));
    expect(readOutputMeta(id)).toMatchObject({ stdoutBytes: 4, stderrBytes: 50 });

    // Both streams truncating share the same id.
    process.env.SSHYA_SPILL_DIR = path.join(tempDir, `both-${counter}`);
    const both = createOutputSpill('web')!;
    const out2 = new ByteCapture({ maxBytes: 8, spill: both.stream('stdout') });
    const err2 = new ByteCapture({ maxBytes: 8, spill: both.stream('stderr') });
    out2.write('o'.repeat(40));
    err2.write('e'.repeat(40));
    const bothSummary = both.finish(finishMeta(out2, err2));
    const bothId = bothSummary.outputId!;
    expect(fs.existsSync(path.join(process.env.SSHYA_SPILL_DIR!, `${bothId}.stdout`))).toBe(true);
    expect(fs.existsSync(path.join(process.env.SSHYA_SPILL_DIR!, `${bothId}.stderr`))).toBe(true);
    expect(readOutputMeta(bothId)).toMatchObject({
      stdoutBytes: 40,
      stderrBytes: 40,
      stdoutLines: 0,
      stderrLines: 0,
    });
  });

  test('honors SSHYA_SPILL_MAX and records spillTruncated', async () => {
    process.env.SSHYA_SPILL_MAX = '100';
    process.env.SSHYA_SPILL_DIR = path.join(tempDir, `max-${counter}`);
    process.env.SSHYA_SSH_BIN = writeScript(
      'spill-max.sh',
      "awk 'BEGIN { for (i = 0; i < 500; i++) printf \"x\" }'",
    );

    expect(getSpillMaxBytes()).toBe(100);
    const result = await executeSshCommand(connection, 'big', {
      reuse: false,
      maxOutputBytes: 20,
      outputMode: 'headtail',
    });

    expect(result.ok).toBe(true);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.outputId).toMatch(OUTPUT_ID_RE);
    expect(result.spillTruncated).toBe(true);
    expect(result.hint).toContain('read_output');
    expect(result.hint).toContain('SSHYA_SPILL_MAX');
    const file = path.join(process.env.SSHYA_SPILL_DIR!, `${result.outputId}.stdout`);
    expect(fs.statSync(file).size).toBe(100);
    expect(readOutputMeta(result.outputId!)?.spillTruncated).toBe(true);
  });

  test('SSHYA_SPILL=0 disables spilling entirely', async () => {
    process.env.SSHYA_SPILL = '0';
    process.env.SSHYA_SPILL_DIR = path.join(tempDir, `off-${counter}`);
    process.env.SSHYA_SSH_BIN = writeScript(
      'spill-off.sh',
      "awk 'BEGIN { for (i = 0; i < 500; i++) printf \"x\" }'",
    );

    expect(spillEnabled()).toBe(false);
    expect(createOutputSpill('web')).toBeUndefined();

    const result = await executeSshCommand(connection, 'big', {
      reuse: false,
      maxOutputBytes: 20,
      outputMode: 'headtail',
    });

    expect(result.ok).toBe(true);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.outputId).toBeUndefined();
    expect(result.hint).toBeUndefined();
    expect(result.stdout).not.toContain('read_output');
    expect(fs.existsSync(process.env.SSHYA_SPILL_DIR!)).toBe(false);
  });

  test('redacts secret values in the saved spill before exposing its id', async () => {
    process.env.SSHYA_SPILL_DIR = path.join(tempDir, `secrets-${counter}`);
    process.env.SSHYA_SSH_BIN = writeExecSsh('spill-secrets.sh');
    const secret = 'super-secret-token-9876';

    const result = await executeSshCommand(
      connection,
      'i=0; while [ $i -lt 400 ]; do printf "%s padding %04d\\n" "$TOKEN" "$i"; i=$((i+1)); done; true',
      {
        reuse: false,
        maxOutputBytes: 64,
        outputMode: 'headtail',
        secrets: [{ name: 'TOKEN', value: secret }],
      },
    );

    expect(result.ok).toBe(true);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.secretsRedacted).toBe(true);
    expect(result.outputId).toMatch(OUTPUT_ID_RE);
    expect(result.stdout).not.toContain(secret);
    expect(result.stdout).toContain('[REDACTED:TOKEN]');

    const dir = process.env.SSHYA_SPILL_DIR!;
    const spillFile = fs.readFileSync(path.join(dir, `${result.outputId}.stdout`), 'utf8');
    expect(spillFile).not.toContain(secret);
    expect(spillFile).toContain('[REDACTED:TOKEN]');
    expect(spillFile.split('\n')).toHaveLength(401);
    const metaRaw = fs.readFileSync(path.join(dir, `${result.outputId}.json`), 'utf8');
    expect(metaRaw).not.toContain(secret);
    expect(metaRaw).not.toContain('padding');
    // Sanity: redaction is the same helper used for inline captures.
    expect(redactSecrets(`x${secret}y`, [{ name: 'TOKEN', value: secret }]).text)
      .toBe('x[REDACTED:TOKEN]y');
  });

  test('cleans expired outputs on the next spill', () => {
    const dir = process.env.SSHYA_SPILL_DIR!;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const oldId = 'oold000001';
    const freshId = 'ofresh0001';
    const oldDate = new Date(Date.now() - 10_000);
    for (const [id, age] of [[oldId, oldDate], [freshId, new Date()]] as const) {
      const meta = {
        id,
        alias: 'old',
        createdAt: age.getTime(),
        exitCode: 0,
        stdoutBytes: 1,
        stderrBytes: 0,
        stdoutLines: 0,
        stderrLines: 0,
        spillTruncated: false,
      };
      for (const file of [`${id}.json`, `${id}.stdout`]) {
        const full = path.join(dir, file);
        fs.writeFileSync(full, file.endsWith('.json') ? JSON.stringify(meta) : 'x');
        fs.utimesSync(full, age, age);
      }
    }
    process.env.SSHYA_SPILL_TTL = '1';
    expect(getSpillTtlSeconds()).toBe(1);

    const spill = createOutputSpill('web')!;
    const capture = new ByteCapture({ maxBytes: 4, spill: spill.stream('stdout') });
    capture.write('0123456789');
    const summary = spill.finish(finishMeta(capture));
    const newId = summary.outputId!;

    expect(fs.existsSync(path.join(dir, `${oldId}.json`))).toBe(false);
    expect(fs.existsSync(path.join(dir, `${oldId}.stdout`))).toBe(false);
    expect(fs.existsSync(path.join(dir, `${freshId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(dir, `${freshId}.stdout`))).toBe(true);
    expect(fs.existsSync(path.join(dir, `${newId}.stdout`))).toBe(true);
  });

  test('cleanupSpills enforces the total-size cap oldest first', () => {
    const dir = path.join(tempDir, `size-${counter}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [id, ageSeconds] of [['ooldest0001', 30], ['omiddle0001', 20], ['onewest0001', 10]] as const) {
      const full = path.join(dir, `${id}.stdout`);
      fs.writeFileSync(full, 'x'.repeat(60));
      const date = new Date(Date.now() - ageSeconds * 1000);
      fs.utimesSync(full, date, date);
    }

    cleanupSpills(dir, 0, 130);

    expect(fs.existsSync(path.join(dir, 'ooldest0001.stdout'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'omiddle0001.stdout'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'onewest0001.stdout'))).toBe(true);
  });
});

describe('spill store helpers', () => {
  test('validates ids and derives the default directory from the runtime dir', () => {
    expect(isValidOutputId('oabc123456')).toBe(true);
    expect(isValidOutputId('../etc/passwd')).toBe(false);
    expect(isValidOutputId('oUPPERCASE')).toBe(false);
    expect(isValidOutputId('xabc123456')).toBe(false);

    delete process.env.SSHYA_SPILL_DIR;
    process.env.XDG_RUNTIME_DIR = path.join(tempDir, 'runtime');
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    expect(getSpillDir()).toBe(path.join(tempDir, 'runtime', `sshya-${uid}`, 'out'));

    process.env.SSHYA_SPILL_DIR = path.join(tempDir, 'custom-out');
    expect(getSpillDir()).toBe(path.join(tempDir, 'custom-out'));
  });

  test('lists outputs newest first and clears them', () => {
    const dir = process.env.SSHYA_SPILL_DIR!;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const make = (id: string, createdAt: number) => {
      const meta = {
        id,
        alias: id === 'oold000001' ? 'old' : 'new',
        createdAt,
        exitCode: 0,
        stdoutBytes: 12,
        stderrBytes: 0,
        stdoutLines: 1,
        stderrLines: 0,
        spillTruncated: false,
      };
      fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(meta));
      fs.writeFileSync(path.join(dir, `${id}.stdout`), 'content\n');
    };
    make('oold000001', 1000);
    make('onew000001', 2000);

    const listed = listOutputs();
    expect(listed.map(entry => entry.id)).toEqual(['onew000001', 'oold000001']);
    expect(listed[0]?.alias).toBe('new');
    expect(listed[0]?.ageSeconds).toBeGreaterThanOrEqual(0);

    expect(clearOutputs()).toBe(2);
    expect(listOutputs()).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
