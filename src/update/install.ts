import fs from 'fs';

/**
 * Detect how the running sshya was installed from the real path of the entry
 * script, and choose the right update command / advice.
 *
 * Pure over the path string (`\` is normalized to `/` first) so every install
 * shape is unit-testable without touching the filesystem.
 */

export type InstallMethod = 'npx' | 'bunx' | 'bun' | 'pnpm' | 'yarn' | 'npm' | 'unknown';

export interface InstallInfo {
  method: InstallMethod;
  /** Suggested command for a human (MCP invocation for npx/bunx). */
  command: string;
  /** Shell-free argv for `sshya upgrade --yes`; absent when sshya cannot update itself. */
  autoUpdateArgv?: string[];
  /** One-line advice for human output. */
  advice: string;
}

const NPX_COMMAND = 'npx -y sshya@latest mcp';
const BUNX_COMMAND = 'bunx sshya@latest';
const NPM_COMMAND = 'npm i -g sshya@latest';

const npxInfo = (): InstallInfo => ({
  method: 'npx',
  command: NPX_COMMAND,
  advice:
    'Point your MCP config at `npx -y sshya@latest mcp` and restart the MCP server ' +
    '(npx may otherwise keep using its cached copy).',
});

const bunxInfo = (): InstallInfo => ({
  method: 'bunx',
  command: BUNX_COMMAND,
  advice:
    'Run `bunx sshya@latest`, or point your MCP config at `bunx sshya@latest mcp`, ' +
    'and restart the MCP server.',
});

const unknownInfo = (): InstallInfo => ({
  method: 'unknown',
  command: NPM_COMMAND,
  advice: 'Could not detect how sshya was installed. Update it with your package manager, or run `npx -y sshya@latest mcp`.',
});

/**
 * Pure detection over the running entry path. Path separators are normalized
 * first so Windows installs match the same patterns.
 */
export const detectInstallMethod = (entryPath: string): InstallInfo => {
  const normalized = String(entryPath ?? '').replace(/\\/g, '/');
  const lower = normalized.toLowerCase();
  const segments = lower.split('/');

  // npm exec cache: ~/.npm/_npx/<hash>/node_modules/sshya/...
  if (lower.includes('/_npx/')) {
    return npxInfo();
  }
  // bunx cache: /tmp/bunx-<uid>-sshya@<version>/...
  if (segments.some(segment => segment.startsWith('bunx-'))) {
    return bunxInfo();
  }
  // Bun global install: ~/.bun/install/global/node_modules/sshya/...
  if (lower.includes('/.bun/install/global/')) {
    return {
      method: 'bun',
      command: 'bun add -g sshya@latest',
      autoUpdateArgv: ['bun', 'add', '-g', 'sshya@latest'],
      advice: 'Then restart any running sshya MCP servers.',
    };
  }
  // pnpm global (pnpm home or global bin layout; also the pnpm virtual store).
  if (
    lower.includes('/pnpm/global/')
    || lower.includes('/pnpm-global/')
    || lower.includes('/.pnpm/')
  ) {
    return {
      method: 'pnpm',
      command: 'pnpm add -g sshya@latest',
      autoUpdateArgv: ['pnpm', 'add', '-g', 'sshya@latest'],
      advice: 'Then restart any running sshya MCP servers.',
    };
  }
  // Yarn global: ~/.config/yarn/global or .../yarn/global/...
  if (lower.includes('/yarn/global/')) {
    return {
      method: 'yarn',
      command: 'yarn global add sshya@latest',
      autoUpdateArgv: ['yarn', 'global', 'add', 'sshya@latest'],
      advice: 'Then restart any running sshya MCP servers.',
    };
  }
  // npm global or local install: .../node_modules/sshya/...
  if (lower.includes('/node_modules/sshya/')) {
    return {
      method: 'npm',
      command: NPM_COMMAND,
      autoUpdateArgv: ['npm', 'i', '-g', 'sshya@latest'],
      advice: 'Then restart any running sshya MCP servers.',
    };
  }
  // Compiled Bun binary (`/$bunfs/...`) or any other layout.
  return unknownInfo();
};

/** Resolve `process.argv[1]` (or an injected path) through realpath, best effort. */
export const resolveRealEntryPath = (
  entryPath?: string | null,
  realpath: (file: string) => string = fs.realpathSync,
): string => {
  const raw = entryPath === undefined ? (process.argv[1] ?? '') : (entryPath ?? '');
  if (!raw) {
    return '';
  }
  try {
    return realpath(raw);
  } catch {
    return raw;
  }
};

/** Detect from the real path of the running entry. */
export const detectRunningInstall = (entryPath?: string | null): InstallInfo =>
  detectInstallMethod(resolveRealEntryPath(entryPath));

/** One-line MCP note appended once to a tool reply. */
export const formatMcpUpdateNote = (current: string, latest: string, install: InstallInfo): string => {
  const head = `sshya note: sshya ${latest} is available (running ${current}).`;
  if (install.method === 'npx') {
    return `${head} Update: point your MCP config at \`npx -y sshya@latest mcp\` and restart the MCP server (npx may otherwise keep using its cached copy).`;
  }
  if (install.method === 'bunx') {
    return `${head} Update: point your MCP config at \`bunx sshya@latest mcp\` and restart the MCP server.`;
  }
  return `${head} Update: ${install.command}, then restart the MCP server.`;
};

/** One dim CLI line printed to stderr after a command. */
export const formatCliUpdateLine = (current: string, latest: string, install: InstallInfo): string =>
  `sshya ${latest} available (you have ${current}) · ${install.command}`;
