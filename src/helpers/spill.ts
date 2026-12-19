import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { parseByteSize, type CaptureSpill } from './capture';
import { getRuntimeBaseDir } from './control';

/**
 * Lazy spill storage for truncated captured output.
 *
 * `ByteCapture` keeps only the head/tail window in memory so agents never pay
 * for megabytes of log in their context. When a stream first exceeds the cap,
 * the exact raw bytes (the whole stream so far plus every later chunk) are
 * written to a private per-user directory and the truncation marker points at
 * an `outputId` the agent can page or grep without re-running the command.
 *
 * Small outputs never touch disk. Files are created 0600 in a 0700 directory;
 * the metadata file never contains the command text or secret values.
 */

export const DEFAULT_SPILL_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_SPILL_TTL_SECONDS = 24 * 60 * 60;
export const DEFAULT_SPILL_TOTAL_BYTES = 512 * 1024 * 1024;

export type SpillStreamKind = 'stdout' | 'stderr';

export const OUTPUT_ID_RE = /^o[a-z0-9]{6,32}$/;

const STREAM_FILE_RE = /^(o[a-z0-9]{6,32})\.(stdout|stderr|json)$/;

export interface OutputMeta {
  id: string;
  alias: string;
  createdAt: number;
  exitCode: number | null;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutLines: number;
  stderrLines: number;
  spillTruncated: boolean;
}

export interface OutputListEntry extends OutputMeta {
  ageSeconds: number;
}

/** Spill storage is disabled with `SSHYA_SPILL=0` (or false/no/off). */
export const spillEnabled = (): boolean => {
  const raw = process.env.SSHYA_SPILL?.trim().toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'no' || raw === 'off');
};

export const getSpillDir = (): string => {
  const override = process.env.SSHYA_SPILL_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(getRuntimeBaseDir(), 'out');
};

export const getSpillMaxBytes = (): number => {
  const raw = process.env.SSHYA_SPILL_MAX?.trim();
  if (!raw) {
    return DEFAULT_SPILL_MAX_BYTES;
  }
  return parseByteSize(raw) ?? DEFAULT_SPILL_MAX_BYTES;
};

export const getSpillTtlSeconds = (): number => {
  const raw = process.env.SSHYA_SPILL_TTL?.trim();
  if (!raw) {
    return DEFAULT_SPILL_TTL_SECONDS;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    return DEFAULT_SPILL_TTL_SECONDS;
  }
  // 0 disables age-based cleanup; size pressure still trims oldest first.
  return Math.floor(value);
};

export const isValidOutputId = (id: string): boolean => OUTPUT_ID_RE.test(id);

/** 12 uniform base36 characters (2^64 / 36^12 ≈ 3.9, so rejection accepts ~25%). */
const RANDOM_SUFFIX_LENGTH = 12;
const RANDOM_SUFFIX_SPACE = 36n ** BigInt(RANDOM_SUFFIX_LENGTH);

const randomBase36 = (): string => {
  for (;;) {
    const bytes = randomBytes(8);
    const value = BigInt(`0x${bytes.toString('hex')}`);
    if (value < RANDOM_SUFFIX_SPACE) {
      return value.toString(36).padStart(RANDOM_SUFFIX_LENGTH, '0');
    }
  }
};

export const generateOutputId = (): string =>
  `o${Date.now().toString(36)}${randomBase36()}`;

export const spillPaths = (id: string): { meta: string; stdout: string; stderr: string } => {
  const dir = getSpillDir();
  return {
    meta: path.join(dir, `${id}.json`),
    stdout: path.join(dir, `${id}.stdout`),
    stderr: path.join(dir, `${id}.stderr`),
  };
};

const currentUid = (): number | undefined =>
  typeof process.getuid === 'function' ? process.getuid() : undefined;

const assertOwnedRealDir = (dir: string, label: string): void => {
  const stat = fs.lstatSync(dir);
  const uid = currentUid();
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
    throw new Error(`Refusing ${label} ${dir}: not a directory owned by the current user`);
  }
};

const ensureSpillDir = (dir: string): void => {
  // The default location sits under the shared runtime temp dir, whose
  // `sshya-<uid>` parent must not be a symlink or owned by someone else.
  const override = process.env.SSHYA_SPILL_DIR?.trim();
  const parent = path.dirname(dir);
  if (!override) {
    try {
      assertOwnedRealDir(parent, 'spill parent directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
  const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Spills can hold sensitive output and may live under a shared temp dir:
  // refuse a symlink or a directory owned by someone else instead of writing.
  assertOwnedRealDir(dir, 'spill directory');
  if (!override) {
    assertOwnedRealDir(parent, 'spill parent directory');
  }
  const stat = fs.lstatSync(dir);
  if (created !== undefined || (stat.mode & 0o777) !== 0o700) {
    fs.chmodSync(dir, 0o700);
  }
};

const parseOutputMetaValue = (value: unknown): OutputMeta | undefined => {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== 'string'
    || !isValidOutputId(record.id)
    || typeof record.alias !== 'string'
    || typeof record.createdAt !== 'number'
    || !Number.isFinite(record.createdAt)
  ) {
    return undefined;
  }
  const numberOrZero = (input: unknown): number =>
    typeof input === 'number' && Number.isFinite(input) ? input : 0;
  const exitCode = record.exitCode;
  return {
    id: record.id,
    alias: record.alias,
    createdAt: record.createdAt,
    exitCode: typeof exitCode === 'number' && Number.isFinite(exitCode) ? exitCode : null,
    stdoutBytes: numberOrZero(record.stdoutBytes),
    stderrBytes: numberOrZero(record.stderrBytes),
    stdoutLines: numberOrZero(record.stdoutLines),
    stderrLines: numberOrZero(record.stderrLines),
    spillTruncated: record.spillTruncated === true,
  };
};

/** Read `<id>.json`, returning undefined when missing, invalid, or corrupt. */
export const readOutputMeta = (id: string): OutputMeta | undefined => {
  if (!isValidOutputId(id)) {
    return undefined;
  }
  try {
    const file = spillPaths(id).meta;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    const meta = parseOutputMetaValue(parsed);
    return meta && meta.id === id ? meta : undefined;
  } catch {
    return undefined;
  }
};

export const listOutputs = (): OutputListEntry[] => {
  const dir = getSpillDir();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const now = Date.now();
  const entries: OutputListEntry[] = [];
  for (const name of names) {
    const match = /^(o[a-z0-9]{6,32})\.json$/.exec(name);
    if (!match?.[1]) {
      continue;
    }
    const meta = readOutputMeta(match[1]);
    if (!meta) {
      continue;
    }
    entries.push({
      ...meta,
      ageSeconds: Math.max(0, Math.floor((now - meta.createdAt) / 1000)),
    });
  }
  entries.sort((left, right) => right.createdAt - left.createdAt);
  return entries;
};

/** Remove every stored output; returns the number of output ids removed. */
export const clearOutputs = (): number => {
  const dir = getSpillDir();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const ids = new Set<string>();
  for (const name of names) {
    const match = STREAM_FILE_RE.exec(name);
    if (!match?.[1]) {
      continue;
    }
    try {
      fs.unlinkSync(path.join(dir, name));
      ids.add(match[1]);
    } catch {
      // Best effort.
    }
  }
  return ids.size;
};

/**
 * Cheap opportunistic cleanup: one readdir, TTL first, then oldest ids until
 * the directory is back under the total-size cap. Never deletes `keepId`.
 */
export const cleanupSpills = (
  dir: string,
  ttlSeconds: number,
  maxTotalBytes: number,
  keepId?: string,
): void => {
  try {
    const names = fs.readdirSync(dir);
    const groups = new Map<string, { mtimeMs: number; size: number; files: string[]; hasMeta: boolean }>();
    for (const name of names) {
      const match = STREAM_FILE_RE.exec(name);
      if (!match?.[1]) {
        continue;
      }
      const id = match[1];
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(path.join(dir, name));
      } catch {
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }
      const group = groups.get(id) ?? { mtimeMs: 0, size: 0, files: [], hasMeta: false };
      group.mtimeMs = Math.max(group.mtimeMs, stat.mtimeMs);
      group.size += stat.size;
      group.files.push(name);
      if (match[2] === 'json') {
        group.hasMeta = true;
      }
      groups.set(id, group);
    }

    const removeGroup = (id: string, group: { files: string[] }): void => {
      for (const name of group.files) {
        try {
          fs.unlinkSync(path.join(dir, name));
        } catch {
          // Best effort.
        }
      }
      groups.delete(id);
    };

    const now = Date.now();
    // A group without `<id>.json` is still being written (or its writer
    // crashed). Only reclaim no-meta groups after a full hour; younger ones
    // may belong to another process's in-flight spill.
    const ORPHAN_NO_META_MS = 60 * 60 * 1000;
    for (const [id, group] of [...groups]) {
      if (id === keepId) {
        continue;
      }
      if (!group.hasMeta) {
        if (now - group.mtimeMs > ORPHAN_NO_META_MS) {
          removeGroup(id, group);
        }
        continue;
      }
      if (ttlSeconds > 0 && now - group.mtimeMs > ttlSeconds * 1000) {
        removeGroup(id, group);
      }
    }

    let total = 0;
    for (const group of groups.values()) {
      total += group.size;
    }
    if (total <= maxTotalBytes) {
      return;
    }
    const oldestFirst = [...groups.entries()]
      .filter(([id, group]) => id !== keepId && group.hasMeta)
      .sort((left, right) => left[1].mtimeMs - right[1].mtimeMs);
    for (const [id, group] of oldestFirst) {
      if (total <= maxTotalBytes) {
        break;
      }
      total -= group.size;
      removeGroup(id, group);
    }
  } catch {
    // Cleanup must never fail a command.
  }
};

const writeAtomically = (file: string, data: string | Buffer): void => {
  const dir = path.dirname(file);
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // The temp file may not have been created.
    }
    throw error;
  }
};

export interface OutputSpillOptions {
  dir?: string;
  maxBytes?: number;
  ttlSeconds?: number;
  maxTotalBytes?: number;
  enabled?: boolean;
}

export interface OutputSpillFinishMeta {
  exitCode: number | null;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutLines: number;
  stderrLines: number;
}

export interface OutputSpillSummary {
  outputId?: string;
  spillTruncated?: boolean;
}

interface StreamState {
  kind: SpillStreamKind;
  path: string;
  fd?: number;
  written: number;
  started: boolean;
  failed: boolean;
  fileCreated: boolean;
}

/**
 * One command's lazy spill: both streams share an output id, which is only
 * allocated when the first stream actually overflows its capture cap.
 */
export class OutputSpill {
  private readonly alias: string;
  private readonly dir: string;
  private readonly maxBytes: number;
  private readonly ttlSeconds: number;
  private readonly maxTotalBytes: number;

  private id?: string;
  private createdAt = 0;
  private cleanupDone = false;
  private finalized = false;
  private finalId?: string;
  private truncated = false;
  private readonly streams = new Map<SpillStreamKind, StreamState>();

  constructor(alias: string, options: Required<Omit<OutputSpillOptions, 'enabled'>>) {
    this.alias = alias;
    this.dir = options.dir;
    this.maxBytes = Math.max(1, options.maxBytes);
    this.ttlSeconds = options.ttlSeconds;
    this.maxTotalBytes = Math.max(1, options.maxTotalBytes);
  }

  stream(kind: SpillStreamKind): CaptureSpill {
    const self = this;
    return {
      start(initial: Buffer): void {
        self.startStream(kind, initial);
      },
      append(chunk: Buffer): void {
        self.appendStream(kind, chunk);
      },
      get outputId(): string | undefined {
        return self.publicIdFor(kind);
      },
    };
  }

  finish(meta: OutputSpillFinishMeta): OutputSpillSummary {
    if (this.finalized) {
      return this.summary();
    }
    this.finalized = true;

    for (const state of this.streams.values()) {
      this.closeState(state);
    }

    if (!this.id || !this.anyFilesCreated()) {
      this.finalId = undefined;
      return {};
    }

    const id = this.id;
    const payload: OutputMeta = {
      id,
      alias: this.alias,
      createdAt: this.createdAt,
      exitCode: meta.exitCode,
      stdoutBytes: meta.stdoutBytes,
      stderrBytes: meta.stderrBytes,
      stdoutLines: meta.stdoutLines,
      stderrLines: meta.stderrLines,
      spillTruncated: this.truncated,
    };
    try {
      writeAtomically(path.join(this.dir, `${id}.json`), JSON.stringify(payload));
    } catch {
      this.removeAllFiles();
      this.finalId = undefined;
      return {};
    }

    this.finalId = id;
    return {
      outputId: id,
      ...(this.truncated ? { spillTruncated: true } : {}),
    };
  }

  private summary(): OutputSpillSummary {
    return this.finalId
      ? { outputId: this.finalId, ...(this.truncated ? { spillTruncated: true } : {}) }
      : {};
  }

  /** Streams whose full spill file was persisted for the finalized id. */
  persistedStreams(): SpillStreamKind[] {
    if (!this.id || (this.finalized && !this.finalId)) {
      return [];
    }
    const streams: SpillStreamKind[] = [];
    for (const kind of ['stdout', 'stderr'] as const) {
      if (this.streams.get(kind)?.fileCreated) {
        streams.push(kind);
      }
    }
    return streams;
  }

  private publicIdFor(kind: SpillStreamKind): string | undefined {
    if (this.finalized) {
      if (!this.finalId) {
        return undefined;
      }
      return this.streams.get(kind)?.fileCreated ? this.finalId : undefined;
    }
    if (!this.id) {
      return undefined;
    }
    return this.streams.get(kind)?.fileCreated ? this.id : undefined;
  }

  private anyFilesCreated(): boolean {
    for (const state of this.streams.values()) {
      if (state.fileCreated) {
        return true;
      }
    }
    return false;
  }

  private ensureId(): boolean {
    if (this.id) {
      return true;
    }
    try {
      ensureSpillDir(this.dir);
    } catch {
      return false;
    }
    this.id = generateOutputId();
    this.createdAt = Date.now();
    if (!this.cleanupDone) {
      this.cleanupDone = true;
      cleanupSpills(this.dir, this.ttlSeconds, this.maxTotalBytes, this.id);
    }
    return true;
  }

  private getState(kind: SpillStreamKind): StreamState {
    let state = this.streams.get(kind);
    if (!state) {
      state = {
        kind,
        path: '',
        written: 0,
        started: false,
        failed: false,
        fileCreated: false,
      };
      this.streams.set(kind, state);
    }
    return state;
  }

  private startStream(kind: SpillStreamKind, initial: Buffer): void {
    if (this.finalized) {
      return;
    }
    const state = this.getState(kind);
    if (state.started) {
      return;
    }
    state.started = true;
    if (!this.ensureId()) {
      state.failed = true;
      return;
    }
    const id = this.id!;
    state.path = path.join(this.dir, `${id}.${kind}`);
    try {
      const fd = fs.openSync(state.path, 'wx', 0o600);
      state.fd = fd;
      state.fileCreated = true;
      state.written = 0;
    } catch {
      state.failed = true;
      state.fileCreated = false;
      return;
    }
    this.writeState(state, initial);
  }

  private appendStream(kind: SpillStreamKind, chunk: Buffer): void {
    if (this.finalized) {
      return;
    }
    const state = this.streams.get(kind);
    if (!state || !state.started || state.failed || !state.fileCreated) {
      return;
    }
    this.writeState(state, chunk);
  }

  private writeState(state: StreamState, buffer: Buffer): void {
    if (buffer.length === 0 || state.fd === undefined || state.failed) {
      return;
    }
    if (state.written >= this.maxBytes) {
      this.truncated = true;
      return;
    }
    const remaining = this.maxBytes - state.written;
    const slice = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer;
    try {
      let offset = 0;
      while (offset < slice.length) {
        const written = fs.writeSync(state.fd, slice, offset, slice.length - offset);
        if (written <= 0) {
          throw new Error('short write');
        }
        offset += written;
      }
    } catch {
      this.failStream(state);
      return;
    }
    state.written += slice.length;
    if (buffer.length > remaining) {
      this.truncated = true;
    }
  }

  private closeState(state: StreamState): void {
    if (state.fd === undefined) {
      return;
    }
    const fd = state.fd;
    state.fd = undefined;
    try {
      fs.closeSync(fd);
    } catch {
      this.failStream(state);
    }
  }

  private failStream(state: StreamState): void {
    if (state.fd !== undefined) {
      try {
        fs.closeSync(state.fd);
      } catch {
        // Already closed.
      }
      state.fd = undefined;
    }
    if (state.fileCreated && state.path) {
      try {
        fs.unlinkSync(state.path);
      } catch {
        // Best effort.
      }
    }
    state.fileCreated = false;
    state.failed = true;
  }

  private removeAllFiles(): void {
    if (!this.id) {
      return;
    }
    for (const state of this.streams.values()) {
      if (state.path) {
        try {
          fs.unlinkSync(state.path);
        } catch {
          // Best effort.
        }
      }
      state.fileCreated = false;
    }
    try {
      fs.unlinkSync(path.join(this.dir, `${this.id}.json`));
    } catch {
      // Best effort.
    }
  }
}

export const createOutputSpill = (
  alias: string,
  options: OutputSpillOptions = {},
): OutputSpill | undefined => {
  if (options.enabled === false || (options.enabled === undefined && !spillEnabled())) {
    return undefined;
  }
  return new OutputSpill(alias, {
    dir: options.dir ?? getSpillDir(),
    maxBytes: options.maxBytes ?? getSpillMaxBytes(),
    ttlSeconds: options.ttlSeconds ?? getSpillTtlSeconds(),
    maxTotalBytes: options.maxTotalBytes ?? DEFAULT_SPILL_TOTAL_BYTES,
  });
};
