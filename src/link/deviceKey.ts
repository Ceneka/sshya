import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getDbPath } from '../database';

/**
 * This machine's own SSH key for linked servers. lazybackup never exports the
 * private keys it stores, so instead it installs this public key in each
 * server's authorized_keys (`POST /api/servers/:id/authorize-key`).
 */
export interface DeviceKey {
  path: string;
  publicKey: string;
  fingerprint: string;
}

export const getDeviceKeyPath = (): string => path.join(path.dirname(getDbPath()), 'keys', 'id_ed25519');

/** `SHA256:…` as `ssh-keygen -lf` prints it. */
export const publicKeyFingerprint = (publicKey: string): string | undefined => {
  const [type, blob] = publicKey.trim().split(/\s+/);
  // Reject arbitrary text (for example a corrupt .pub): OpenSSH key types all
  // start like this, and the base64 blob must decode.
  if (!type || !/^(ssh-|ecdsa-|sk-)/.test(type) || !blob) {
    return undefined;
  }
  const decoded = Buffer.from(blob, 'base64');
  if (decoded.length < 4) {
    return undefined;
  }
  // OpenSSH wire format: uint32 length + key type, then the key material.
  const typeLength = decoded.readUInt32BE(0);
  if (typeLength < 1 || decoded.length < 4 + typeLength) {
    return undefined;
  }
  if (decoded.subarray(4, 4 + typeLength).toString('ascii') !== type) {
    return undefined;
  }
  const digest = createHash('sha256').update(decoded).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
};

/** lazybackup only accepts `[A-Za-z0-9@._:+-]` in key comments. */
const keyComment = (): string => {
  const host = os.hostname().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return host ? `sshya@${host}` : 'sshya';
};

const tempPath = (file: string): string =>
  path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);

const writeFileAtomic = (file: string, content: string, mode: number): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = tempPath(file);
  try {
    fs.writeFileSync(temp, content, { mode });
    fs.chmodSync(temp, mode);
    fs.renameSync(temp, file);
  } catch (err) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Best effort.
    }
    throw err;
  }
};

/**
 * Rebuild a missing/corrupt `.pub` from an existing private key. The private
 * key is never touched: deleting it would rotate this machine's identity and
 * strand the old public key in every server lazybackup installed it on.
 */
const rebuildPublicKey = (keyPath: string): string => {
  let output: string;
  try {
    output = execFileSync('ssh-keygen', ['-y', '-f', keyPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    const stderr = (err as { stderr?: Buffer | string }).stderr?.toString().trim();
    throw new Error(`ssh-keygen could not read ${keyPath}${stderr ? `: ${stderr}` : ''}`);
  }
  if (!publicKeyFingerprint(output)) {
    throw new Error(`ssh-keygen -y produced no usable public key for ${keyPath}`);
  }
  writeFileAtomic(`${keyPath}.pub`, `${output}\n`, 0o600);
  return output;
};

const readPublicKey = (keyPath: string): string => {
  const publicKeyPath = `${keyPath}.pub`;
  try {
    const publicKey = fs.readFileSync(publicKeyPath, 'utf8').trim();
    if (publicKeyFingerprint(publicKey)) {
      return publicKey;
    }
  } catch {
    // Missing or unreadable: recover it from the private key below.
  }
  return rebuildPublicKey(keyPath);
};

/**
 * Read the device key. When the private key exists but its `.pub` is missing,
 * unreadable, or corrupt, the public half is rebuilt with `ssh-keygen -y` and
 * written back atomically.
 */
export const readDeviceKey = (keyPath: string = getDeviceKeyPath()): DeviceKey | undefined => {
  try {
    if (!fs.existsSync(keyPath)) {
      return undefined;
    }
    const publicKey = readPublicKey(keyPath);
    const fingerprint = publicKeyFingerprint(publicKey);
    return fingerprint ? { path: keyPath, publicKey, fingerprint } : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Place `from` at `to` without overwriting. Hard links are atomic on one
 * filesystem; COPYFILE_EXCL is a fallback for filesystems without them.
 */
const placeExclusive = (from: string, to: string): boolean => {
  try {
    fs.linkSync(from, to);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    try {
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      return true;
    } catch (copyErr) {
      if ((copyErr as NodeJS.ErrnoException).code === 'EEXIST') {
        return false;
      }
      throw copyErr;
    }
  }
};

/**
 * Read the device key, generating an ed25519 pair (no passphrase) on first use.
 *
 * Generation is safe under concurrency: ssh-keygen writes to a temporary path
 * in the same directory, the private key is published with an exclusive hard
 * link, and a process that loses the race reads and uses the winner's key.
 */
export const ensureDeviceKey = (keyPath: string = getDeviceKeyPath()): DeviceKey => {
  const existing = readDeviceKey(keyPath);
  if (existing) {
    return existing;
  }
  if (fs.existsSync(keyPath)) {
    // The private key is there but readDeviceKey could not rebuild the public
    // half (bad permissions, a passphrase, or a damaged file). Never replace it.
    throw new Error(
      `Found ${keyPath} but could not read or rebuild ${keyPath}.pub. ` +
        'Refusing to replace an existing private key; fix its permissions (chmod 600) or move it away.',
    );
  }

  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  const tempKey = tempPath(keyPath);
  const tempPub = `${tempKey}.pub`;
  try {
    try {
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', keyComment(), '-f', tempKey], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (err) {
      const stderr = (err as { stderr?: Buffer }).stderr?.toString().trim();
      throw new Error(`Could not generate ${keyPath} with ssh-keygen${stderr ? `: ${stderr}` : ''}`);
    }
    if (!fs.existsSync(tempPub)) {
      throw new Error(`ssh-keygen did not produce ${tempKey}.pub`);
    }

    // Publish the private key first, exclusively. The winner then owns both
    // halves; losers read the winner's key instead of overwriting it.
    if (!placeExclusive(tempKey, keyPath)) {
      const winner = readDeviceKey(keyPath);
      if (!winner) {
        throw new Error(`Another process created ${keyPath} but it could not be read.`);
      }
      return winner;
    }
    fs.chmodSync(keyPath, 0o600);
    // Our private key is canonical now; publish the matching public half.
    fs.renameSync(tempPub, `${keyPath}.pub`);
    fs.chmodSync(`${keyPath}.pub`, 0o600);

    const created = readDeviceKey(keyPath);
    if (!created) {
      throw new Error(`ssh-keygen did not produce a usable ${keyPath}.pub`);
    }
    return created;
  } finally {
    for (const file of [tempKey, tempPub]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // Best effort: temp files are ignored by every reader.
      }
    }
  }
};
