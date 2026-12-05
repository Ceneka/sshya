import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { linkConfigured } from './configured';

let savedUrl: string | undefined;
let savedDb: string | undefined;
let tempDir: string;

beforeEach(() => {
  savedUrl = process.env.SSHYA_LINK_URL;
  savedDb = process.env.SSHYA_DB;
  delete process.env.SSHYA_LINK_URL;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-link-configured-test-'));
  process.env.SSHYA_DB = path.join(tempDir, 'sshm.json');
});

afterEach(() => {
  if (savedUrl === undefined) delete process.env.SSHYA_LINK_URL;
  else process.env.SSHYA_LINK_URL = savedUrl;
  if (savedDb === undefined) delete process.env.SSHYA_DB;
  else process.env.SSHYA_DB = savedDb;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('linkConfigured', () => {
  test('is false without an env URL or a link.json next to the store', () => {
    expect(linkConfigured()).toBe(false);
  });

  test('accepts a trimmed SSHYA_LINK_URL without a file', () => {
    process.env.SSHYA_LINK_URL = '  https://lb.test  ';
    expect(linkConfigured()).toBe(true);
  });

  test('ignores a whitespace-only SSHYA_LINK_URL', () => {
    process.env.SSHYA_LINK_URL = '   ';
    expect(linkConfigured()).toBe(false);
  });

  test('accepts a stored link.json next to the store', () => {
    fs.writeFileSync(path.join(tempDir, 'link.json'), '{}', 'utf8');
    expect(linkConfigured()).toBe(true);
  });
});
