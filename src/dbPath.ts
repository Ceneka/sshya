import os from 'os';
import path from 'path';

/**
 * Store paths and home expansion without the store logic.
 *
 * The CLI entry and the startup gate only need to know where the store lives.
 * Keeping this in a tiny module stops `index.ts` from pulling (and Bun from
 * inlining) all of `database.ts` just to compute a path.
 */

const DEFAULT_DB_FILE = path.join(os.homedir(), '.sshya', 'sshm.json');

/**
 * Resolve the database file path.
 *
 * `SSHYA_DB` lets agents and tests point at an isolated store without touching
 * the user's real `~/.sshya/sshm.json`.
 */
export const getDbPath = (): string => {
  const override = process.env.SSHYA_DB?.trim();
  return override ? path.resolve(override) : DEFAULT_DB_FILE;
};

export const getDbDir = (): string => path.dirname(getDbPath());

// Cache home directory for performance
let homeDirCache: string | null = null;

export const expandHomePath = (input?: string): string | undefined => {
  if (!input) {
    return undefined;
  }

  // Cache home directory
  if (!homeDirCache) {
    homeDirCache = os.homedir();
  }

  if (input === '~') {
    return homeDirCache;
  }
  if (input.startsWith('~/')) {
    return path.join(homeDirCache, input.slice(2));
  }
  return input;
};
