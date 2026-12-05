#!/usr/bin/env bun

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { connectConnectionPrompt } from './src/connection/connect';
import { installPipeErrorHandlers, isExitPromptError } from './src/helpers/process';
import { linkConfigured } from './src/link/configured';
import { jsonEnabled } from './src/output';
import { isStoreError } from './src/storeError';

/**
 * The sibling main CLI entry (`index.ts` in dev, `dist/index.js` once built),
 * used for the detached background sync. Resolved here rather than inside the
 * link module because bundled code can land in a `dist/` chunk whose own
 * `import.meta.url` does not point at the entry.
 */
const resolveMainEntry = (): string | undefined => {
  for (const candidate of ['./index.ts', './index.js']) {
    try {
      const file = fileURLToPath(new URL(candidate, import.meta.url));
      if (existsSync(file)) {
        return file;
      }
    } catch {
      // Keep trying the other candidate; fall back to foreground sync.
    }
  }
  return undefined;
};

installPipeErrorHandlers();

const rawArgs = process.argv.slice(2);
const looksLikeBunShim = rawArgs[0] === 'bun' && rawArgs[1] === 'run';
const userArgs = looksLikeBunShim ? rawArgs.slice(3) : rawArgs;
const arg = userArgs[0];

if (arg === '-h' || arg === '--help') {
  console.log('Usage: s [alias]');
  console.log('Connect to a saved SSH connection. Omit alias to pick interactively.');
  process.exit(0);
}

// Cheap gate: an unlinked store must not load the link/sync module graph.
if (linkConfigured()) {
  const { autoSyncForCli } = await import('./src/link/autoSync');
  await autoSyncForCli(false, { entryPath: resolveMainEntry() });
}

try {
  await connectConnectionPrompt(arg);
} catch (err) {
  if (isExitPromptError(err)) {
    process.exit(130);
  }
  if (!isStoreError(err)) {
    throw err;
  }
  const { default: chalk } = await import('./src/lib/color');
  if (jsonEnabled()) {
    const { printJson } = await import('./src/output');
    printJson({ ok: false, errorKind: err.errorKind, error: err.message, ...(err.hint ? { hint: err.hint } : {}) });
  } else {
    console.error(chalk.red(`sshya: ${err.message}`));
    if (err.hint) {
      console.error(chalk.grey(err.hint));
    }
  }
  process.exitCode = 1;
}
