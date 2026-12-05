#!/usr/bin/env bun

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { connectConnectionPrompt } from './src/connection/connect';
import { enableEscapeExit } from './src/helpers/escExit';
import { installPipeErrorHandlers, isExitPromptError } from './src/helpers/process';
import { linkConfigured } from './src/link/configured';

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

if (process.stdin.isTTY && process.stdout.isTTY) {
  enableEscapeExit();
}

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
} catch (error) {
  if (isExitPromptError(error)) {
    process.exit(130);
  }
  throw error;
}
