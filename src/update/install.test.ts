import { describe, expect, test } from 'bun:test';
import {
  detectInstallMethod,
  formatCliUpdateLine,
  formatMcpUpdateNote,
  resolveRealEntryPath,
} from './install';

describe('install method detection', () => {
  test('npx cache (_npx) suggests the MCP invocation', () => {
    const info = detectInstallMethod('/home/u/.npm/_npx/9833c18b2d85bc59/node_modules/sshya/dist/index.js');
    expect(info.method).toBe('npx');
    expect(info.command).toBe('npx -y sshya@latest mcp');
    expect(info.autoUpdateArgv).toBeUndefined();
    expect(info.advice).toContain('npx -y sshya@latest mcp');
  });

  test('bunx cache (bunx- temp dir)', () => {
    const info = detectInstallMethod('/tmp/bunx-1000-sshya@0.10.0/node_modules/sshya/dist/index.js');
    expect(info.method).toBe('bunx');
    expect(info.command).toBe('bunx sshya@latest');
    expect(info.autoUpdateArgv).toBeUndefined();
  });

  test('bun global install', () => {
    const info = detectInstallMethod('/home/u/.bun/install/global/node_modules/sshya/dist/index.js');
    expect(info.method).toBe('bun');
    expect(info.command).toBe('bun add -g sshya@latest');
    expect(info.autoUpdateArgv).toEqual(['bun', 'add', '-g', 'sshya@latest']);
  });

  test('pnpm global layouts and virtual store', () => {
    for (const entry of [
      '/home/u/.local/share/pnpm/global/5/node_modules/sshya/dist/index.js',
      '/usr/local/pnpm/global/5/node_modules/sshya/dist/index.js',
      '/home/u/node_modules/.pnpm/sshya@0.10.0/node_modules/sshya/dist/index.js',
    ]) {
      const info = detectInstallMethod(entry);
      expect(info.method).toBe('pnpm');
      expect(info.command).toBe('pnpm add -g sshya@latest');
      expect(info.autoUpdateArgv).toEqual(['pnpm', 'add', '-g', 'sshya@latest']);
    }
  });

  test('yarn global layouts', () => {
    for (const entry of [
      '/home/u/.config/yarn/global/node_modules/sshya/dist/index.js',
      '/usr/local/share/yarn/global/node_modules/sshya/dist/index.js',
    ]) {
      const info = detectInstallMethod(entry);
      expect(info.method).toBe('yarn');
      expect(info.command).toBe('yarn global add sshya@latest');
      expect(info.autoUpdateArgv).toEqual(['yarn', 'global', 'add', 'sshya@latest']);
    }
  });

  test('npm global or local node_modules install', () => {
    for (const entry of [
      '/usr/lib/node_modules/sshya/dist/index.js',
      '/home/u/project/node_modules/sshya/dist/index.js',
    ]) {
      const info = detectInstallMethod(entry);
      expect(info.method).toBe('npm');
      expect(info.command).toBe('npm i -g sshya@latest');
      expect(info.autoUpdateArgv).toEqual(['npm', 'i', '-g', 'sshya@latest']);
    }
  });

  test('compiled bun binary and unknown paths fall back to the generic npm command', () => {
    for (const entry of ['/$bunfs/root/sshya', '/opt/custom/sshya', '']) {
      const info = detectInstallMethod(entry);
      expect(info.method).toBe('unknown');
      expect(info.command).toBe('npm i -g sshya@latest');
      expect(info.autoUpdateArgv).toBeUndefined();
    }
  });

  test('normalizes Windows path separators', () => {
    expect(detectInstallMethod('C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\sshya\\dist\\index.js').method).toBe('npm');
    expect(detectInstallMethod('C:\\Users\\u\\.bun\\install\\global\\node_modules\\sshya\\dist\\index.js').method).toBe('bun');
    expect(detectInstallMethod('C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\sshya\\dist\\index.js').method).toBe('npx');
  });

  test('resolveRealEntryPath falls back to the raw path when realpath fails', () => {
    expect(resolveRealEntryPath('/does/not/exist/sshya/dist/index.js')).toBe('/does/not/exist/sshya/dist/index.js');
    expect(resolveRealEntryPath('/fake/path', () => '/real/path')).toBe('/real/path');
    expect(resolveRealEntryPath(null)).toBe('');
  });
});

describe('update message formatting', () => {
  const npm = detectInstallMethod('/usr/lib/node_modules/sshya/dist/index.js');
  const npx = detectInstallMethod('/home/u/.npm/_npx/hash/node_modules/sshya/dist/index.js');
  const bunx = detectInstallMethod('/tmp/bunx-1000-sshya@0.10.0/node_modules/sshya/dist/index.js');

  test('CLI line names both versions and the install-specific command', () => {
    expect(formatCliUpdateLine('0.10.0', '0.11.0', npm)).toBe(
      'sshya 0.11.0 available (you have 0.10.0) · npm i -g sshya@latest',
    );
  });

  test('MCP note is one line with method-specific advice', () => {
    expect(formatMcpUpdateNote('0.10.0', '0.11.0', npm)).toBe(
      'sshya note: sshya 0.11.0 is available (running 0.10.0). Update: npm i -g sshya@latest, then restart the MCP server.',
    );
    expect(formatMcpUpdateNote('0.10.0', '0.11.0', npx)).toContain('npx -y sshya@latest mcp');
    expect(formatMcpUpdateNote('0.10.0', '0.11.0', npx)).toContain('restart the MCP server');
    expect(formatMcpUpdateNote('0.10.0', '0.11.0', bunx)).toContain('bunx sshya@latest mcp');
  });
});
