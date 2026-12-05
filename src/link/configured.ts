import { existsSync } from 'node:fs';
import path from 'node:path';
import { getDbPath } from '../dbPath';

/**
 * Cheap startup probe for "could a lazybackup link be configured?".
 *
 * It mirrors `loadLinkConfig()` without parsing anything: `SSHYA_LINK_URL`
 * (trimmed) wins, otherwise `link.json` next to the store must exist. A
 * corrupt or url-less file only causes the link module to load and report
 * "unconfigured"; it never hides a real link.
 */
export const linkConfigured = (): boolean =>
  Boolean(process.env.SSHYA_LINK_URL?.trim()) ||
  existsSync(path.join(path.dirname(getDbPath()), 'link.json'));
