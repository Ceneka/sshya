import fs from 'fs';
import { StringDecoder } from 'string_decoder';
import {
  getSpillTtlSeconds,
  isValidOutputId,
  readOutputMeta,
  spillPaths,
  type OutputMeta,
  type SpillStreamKind,
} from './spill';

/**
 * Reader for spilled truncated output, shared by the MCP `read_output` tool
 * and the CLI `sshya output` command. Files are streamed line by line so a
 * 64 MiB spill never has to be parsed as one giant string.
 */

export const READ_OUTPUT_DEFAULT_LIMIT = 200;
export const READ_OUTPUT_MAX_LIMIT = 2000;
export const READ_OUTPUT_DEFAULT_MAX_BYTES = 8 * 1024;
export const READ_OUTPUT_MAX_MAX_BYTES = 256 * 1024;
export const READ_OUTPUT_MAX_CONTEXT = 20;

export class OutputReadError extends Error {
  readonly errorKind: string;
  readonly hint?: string;

  constructor(message: string, errorKind: string, hint?: string) {
    super(message);
    this.name = 'OutputReadError';
    this.errorKind = errorKind;
    this.hint = hint;
  }
}

export interface ReadOutputOptions {
  stream?: SpillStreamKind;
  offset?: number;
  limit?: number;
  tail?: number;
  grep?: string;
  context?: number;
  maxBytes?: number;
}

export interface ReadOutputResult {
  ok: true;
  id: string;
  stream: SpillStreamKind;
  totalLines: number;
  content: string;
  startLine?: number;
  endLine?: number;
  hasMore?: boolean;
  nextOffset?: number;
  matches?: number;
  truncated?: boolean;
  partialLine?: boolean;
  hint?: string;
}

interface Line {
  lineNumber: number;
  text: string;
}

const ttlHint = (): string => {
  const ttl = getSpillTtlSeconds();
  return `Saved outputs expire after ${ttl} seconds (SSHYA_SPILL_TTL); re-run the command to create a new one.`;
};

const outputNotFound = (id: string): OutputReadError =>
  new OutputReadError(
    `Output "${id}" not found or expired.`,
    'output_not_found',
    ttlHint(),
  );

export const loadOutputMeta = (id: string): OutputMeta => {
  if (!isValidOutputId(id)) {
    throw new OutputReadError(
      `Invalid output id "${id}".`,
      'invalid_input',
      'Output ids look like "o..." (lowercase letters and digits) and come from a truncated run result outputId.',
    );
  }
  const meta = readOutputMeta(id);
  if (!meta) {
    throw outputNotFound(id);
  }
  return meta;
};

/** Resolve a stored stream file, validating the id, metadata, and existence. */
export const resolveOutputFile = (
  id: string,
  stream: SpillStreamKind = 'stdout',
): { meta: OutputMeta; stream: SpillStreamKind; path: string } => {
  const meta = loadOutputMeta(id);
  if (stream !== 'stdout' && stream !== 'stderr') {
    throw new OutputReadError(
      `Invalid stream "${String(stream)}"; expected stdout or stderr.`,
      'invalid_input',
    );
  }
  const paths = spillPaths(id);
  const filePath = stream === 'stderr' ? paths.stderr : paths.stdout;
  if (!fs.existsSync(filePath)) {
    throw new OutputReadError(
      `Output "${id}" has no saved ${stream}: only streams that were truncated are stored.`,
      'output_not_found',
      'Check stdoutTruncated/stderrTruncated on the run result, or read the other stream.',
    );
  }
  return { meta, stream, path: filePath };
};

const isPositiveInt = (value: number): boolean => Number.isInteger(value) && value >= 1;

interface NormalizedReadOptions {
  stream: SpillStreamKind;
  offset?: number;
  limit: number;
  tail?: number;
  grep?: string;
  context: number;
  maxBytes: number;
  regex?: RegExp;
}

const normalizeOptions = (options: ReadOutputOptions): NormalizedReadOptions => {
  const stream = options.stream ?? 'stdout';
  if (stream !== 'stdout' && stream !== 'stderr') {
    throw new OutputReadError(
      `Invalid stream "${String(stream)}"; expected stdout or stderr.`,
      'invalid_input',
    );
  }

  const maxBytes = options.maxBytes ?? READ_OUTPUT_DEFAULT_MAX_BYTES;
  if (!isPositiveInt(maxBytes) || maxBytes > READ_OUTPUT_MAX_MAX_BYTES) {
    throw new OutputReadError(
      `maxBytes must be an integer between 1 and ${READ_OUTPUT_MAX_MAX_BYTES}.`,
      'invalid_input',
    );
  }

  const limit = options.limit ?? READ_OUTPUT_DEFAULT_LIMIT;
  if (!isPositiveInt(limit) || limit > READ_OUTPUT_MAX_LIMIT) {
    throw new OutputReadError(
      `limit must be an integer between 1 and ${READ_OUTPUT_MAX_LIMIT}.`,
      'invalid_input',
    );
  }

  const offset = options.offset;
  if (offset !== undefined && !isPositiveInt(offset)) {
    throw new OutputReadError('offset must be an integer >= 1.', 'invalid_input');
  }

  const tail = options.tail;
  if (tail !== undefined && (!isPositiveInt(tail) || tail > READ_OUTPUT_MAX_LIMIT)) {
    throw new OutputReadError(
      `tail must be an integer between 1 and ${READ_OUTPUT_MAX_LIMIT}.`,
      'invalid_input',
    );
  }

  const context = options.context ?? 0;
  if (!Number.isInteger(context) || context < 0 || context > READ_OUTPUT_MAX_CONTEXT) {
    throw new OutputReadError(
      `context must be an integer between 0 and ${READ_OUTPUT_MAX_CONTEXT}.`,
      'invalid_input',
    );
  }

  if (offset !== undefined && tail !== undefined) {
    throw new OutputReadError(
      'Pass offset or tail, not both.',
      'invalid_input',
      'Use offset for a forward range or tail for the last N lines.',
    );
  }

  let regex: RegExp | undefined;
  if (options.grep !== undefined) {
    if (offset !== undefined || tail !== undefined) {
      throw new OutputReadError(
        'grep scans the whole output and cannot be combined with offset or tail.',
        'invalid_input',
        'Use grep with context, or use offset/limit or tail to page through lines.',
      );
    }
    try {
      regex = new RegExp(options.grep);
    } catch (error) {
      throw new OutputReadError(
        `Invalid grep regex: ${error instanceof Error ? error.message : String(error)}`,
        'invalid_pattern',
        'Pass a valid JavaScript regular expression. Escape characters such as ( ) [ ] + * ? or search for a literal substring.',
      );
    }
  } else if (context > 0) {
    throw new OutputReadError(
      'context only applies with grep.',
      'invalid_input',
      'Pass grep with context, or omit context.',
    );
  }

  return {
    stream,
    ...(offset !== undefined ? { offset } : {}),
    limit,
    ...(tail !== undefined ? { tail } : {}),
    ...(options.grep !== undefined ? { grep: options.grep } : {}),
    context,
    maxBytes,
    ...(regex ? { regex } : {}),
  };
};

/** Drop trailing bytes that would leave a broken UTF-8 code point. */
const truncateUtf8 = (text: string, maxBytes: number): string => {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) {
    return text;
  }
  if (maxBytes <= 0) {
    return '';
  }
  const slice = buffer.subarray(0, maxBytes);
  let index = slice.length - 1;
  let continuations = 0;
  while (index >= 0 && (slice[index]! & 0xc0) === 0x80 && continuations < 3) {
    index -= 1;
    continuations += 1;
  }
  if (index < 0) {
    return '';
  }
  const lead = slice[index]!;
  const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  if (continuations + 1 < expected) {
    return slice.subarray(0, index).toString('utf8');
  }
  return slice.toString('utf8');
};

async function* readLines(filePath: string): AsyncGenerator<Line> {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let carry = '';
    let lineNumber = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      const text = carry + decoder.write(buffer.subarray(0, bytesRead));
      let start = 0;
      while (true) {
        const newline = text.indexOf('\n', start);
        if (newline < 0) {
          break;
        }
        lineNumber += 1;
        yield { lineNumber, text: text.slice(start, newline) };
        start = newline + 1;
      }
      carry = text.slice(start);
    }
    carry += decoder.end();
    if (carry.length > 0) {
      lineNumber += 1;
      yield { lineNumber, text: carry };
    }
  } finally {
    await handle.close();
  }
}

interface CollectedLines {
  parts: string[];
  bytes: number;
  firstLine?: number;
  lastLine?: number;
  truncated: boolean;
  partialLine: boolean;
}

const emptyCollected = (): CollectedLines => ({
  parts: [],
  bytes: 0,
  truncated: false,
  partialLine: false,
});

const appendLine = (
  state: CollectedLines,
  lineNumber: number,
  text: string,
  maxBytes: number,
  addSeparator = false,
): boolean => {
  const candidate = `${lineNumber}\t${text}`;
  const candidateBytes = Buffer.byteLength(candidate, 'utf8');
  const withSeparator = addSeparator && state.parts.length > 0;
  // Newline between parts (1), plus "\n--\n" when a new grep group starts (4).
  const separatorBytes = withSeparator ? 4 : state.parts.length > 0 ? 1 : 0;
  if (state.bytes + separatorBytes + candidateBytes <= maxBytes) {
    if (withSeparator) {
      state.parts.push('--');
    }
    state.parts.push(candidate);
    state.bytes += separatorBytes + candidateBytes;
    state.firstLine ??= lineNumber;
    state.lastLine = lineNumber;
    return true;
  }
  if (state.parts.length === 0) {
    const prefix = `${lineNumber}\t`;
    const prefixBytes = Buffer.byteLength(prefix, 'utf8');
    const fragment = prefixBytes < maxBytes
      ? prefix + truncateUtf8(text, maxBytes - prefixBytes)
      : truncateUtf8(candidate, maxBytes);
    if (fragment.length > 0) {
      state.parts.push(fragment);
      state.bytes = Buffer.byteLength(fragment, 'utf8');
    }
    state.firstLine ??= lineNumber;
    state.lastLine = lineNumber;
    state.partialLine = true;
    state.truncated = true;
    return false;
  }
  state.truncated = true;
  return false;
};

interface RangeResult {
  totalLines: number;
  content: string;
  startLine: number;
  endLine: number;
  hasMore: boolean;
  nextOffset?: number;
  truncated?: boolean;
  partialLine?: boolean;
  hint?: string;
}

const readRange = async (
  filePath: string,
  start: number,
  limit: number,
  maxBytes: number,
): Promise<RangeResult> => {
  const end = start + limit - 1;
  const state = emptyCollected();
  let totalLines = 0;
  let stopped = false;
  for await (const line of readLines(filePath)) {
    totalLines = line.lineNumber;
    if (!stopped && line.lineNumber >= start && line.lineNumber <= end) {
      if (!appendLine(state, line.lineNumber, line.text, maxBytes)) {
        stopped = true;
      }
    }
  }
  if (state.lastLine === undefined) {
    const hint = start > totalLines
      ? `offset ${start} is past the end of the output (${totalLines} lines).`
      : undefined;
    return {
      totalLines,
      content: state.parts.join('\n'),
      startLine: start,
      endLine: start - 1,
      hasMore: false,
      ...(state.truncated ? { truncated: true } : {}),
      ...(state.partialLine ? { partialLine: true } : {}),
      ...(hint ? { hint } : {}),
    };
  }
  const startLine = state.firstLine ?? start;
  const endLine = state.lastLine;
  const hasMore = endLine < totalLines;
  const nextOffset = hasMore && !state.partialLine ? endLine + 1 : undefined;
  const hint = state.partialLine
    ? `Line ${endLine} is longer than maxBytes (${maxBytes}); raise maxBytes to read it in full.`
    : undefined;
  return {
    totalLines,
    content: state.parts.join('\n'),
    startLine,
    endLine,
    hasMore,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    ...(state.truncated ? { truncated: true } : {}),
    ...(state.partialLine ? { partialLine: true } : {}),
    ...(hint ? { hint } : {}),
  };
};

const readTail = async (
  filePath: string,
  tail: number,
  maxBytes: number,
): Promise<RangeResult> => {
  const ring = new Array<Line | undefined>(tail);
  let totalLines = 0;
  for await (const line of readLines(filePath)) {
    totalLines = line.lineNumber;
    ring[(line.lineNumber - 1) % tail] = line;
  }
  const count = Math.min(tail, totalLines);
  const ordered: Line[] = [];
  for (let index = 0; index < count; index += 1) {
    const slot = (totalLines - count + index) % tail;
    const item = ring[slot];
    if (item) {
      ordered.push(item);
    }
  }

  const kept: string[] = [];
  let bytes = 0;
  let partialLine = false;
  let truncated = false;
  let firstLine: number | undefined;
  let lastLine: number | undefined;
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const item = ordered[index]!;
    const candidate = `${item.lineNumber}\t${item.text}`;
    const candidateBytes = Buffer.byteLength(candidate, 'utf8');
    const separator = kept.length > 0 ? 1 : 0;
    if (bytes + separator + candidateBytes <= maxBytes) {
      kept.push(candidate);
      bytes += separator + candidateBytes;
      lastLine ??= item.lineNumber;
      firstLine = item.lineNumber;
      continue;
    }
    if (kept.length === 0) {
      const prefix = `${item.lineNumber}\t`;
      const prefixBytes = Buffer.byteLength(prefix, 'utf8');
      const fragment = prefixBytes < maxBytes
        ? prefix + truncateUtf8(item.text, maxBytes - prefixBytes)
        : truncateUtf8(candidate, maxBytes);
      if (fragment.length > 0) {
        kept.push(fragment);
      }
      firstLine = item.lineNumber;
      lastLine = item.lineNumber;
      partialLine = true;
    }
    truncated = true;
    break;
  }
  kept.reverse();
  const startLine = firstLine ?? Math.max(1, totalLines - tail + 1);
  const endLine = lastLine ?? startLine - 1;
  return {
    totalLines,
    content: kept.join('\n'),
    startLine,
    endLine,
    hasMore: false,
    ...(truncated ? { truncated: true } : {}),
    ...(partialLine ? { partialLine: true } : {}),
    ...(partialLine
      ? { hint: `Line ${lastLine ?? 0} is longer than maxBytes (${maxBytes}); raise maxBytes to read it in full.` }
      : {}),
  };
};

interface GrepResult {
  totalLines: number;
  matches: number;
  content: string;
  startLine?: number;
  endLine?: number;
  truncated?: boolean;
  partialLine?: boolean;
  hint?: string;
}

const readGrep = async (
  filePath: string,
  regex: RegExp,
  context: number,
  maxBytes: number,
): Promise<GrepResult> => {
  const matchLines: number[] = [];
  let totalLines = 0;
  for await (const line of readLines(filePath)) {
    totalLines = line.lineNumber;
    if (regex.test(line.text)) {
      matchLines.push(line.lineNumber);
    }
  }
  if (matchLines.length === 0) {
    return { totalLines, matches: 0, content: '' };
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const lineNumber of matchLines) {
    const start = Math.max(1, lineNumber - context);
    const end = lineNumber + context;
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const state = emptyCollected();
  let rangeIndex = 0;
  let lastRangeIndex = -1;
  let pendingSeparator = false;
  let stop = false;
  for await (const line of readLines(filePath)) {
    if (stop) {
      break;
    }
    while (rangeIndex < ranges.length && ranges[rangeIndex]!.end < line.lineNumber) {
      rangeIndex += 1;
    }
    if (rangeIndex >= ranges.length) {
      break;
    }
    const range = ranges[rangeIndex]!;
    if (line.lineNumber < range.start) {
      continue;
    }
    if (lastRangeIndex === -1) {
      lastRangeIndex = rangeIndex;
    } else if (lastRangeIndex !== rangeIndex) {
      pendingSeparator = state.parts.length > 0;
      lastRangeIndex = rangeIndex;
    }
    if (!appendLine(state, line.lineNumber, line.text, maxBytes, pendingSeparator)) {
      stop = true;
    } else {
      pendingSeparator = false;
    }
  }

  const hint = state.partialLine && state.lastLine !== undefined
    ? `Line ${state.lastLine} is longer than maxBytes (${maxBytes}); raise maxBytes to read it in full.`
    : undefined;
  return {
    totalLines,
    matches: matchLines.length,
    content: state.parts.join('\n'),
    ...(state.firstLine !== undefined ? { startLine: state.firstLine, endLine: state.lastLine } : {}),
    ...(state.truncated ? { truncated: true } : {}),
    ...(state.partialLine ? { partialLine: true } : {}),
    ...(hint ? { hint } : {}),
  };
};

export const readOutput = async (
  id: string,
  options: ReadOutputOptions = {},
): Promise<ReadOutputResult> => {
  const meta = loadOutputMeta(id);
  const normalized = normalizeOptions(options);
  const paths = spillPaths(meta.id);
  const filePath = normalized.stream === 'stderr' ? paths.stderr : paths.stdout;
  if (!fs.existsSync(filePath)) {
    throw new OutputReadError(
      `Output "${id}" has no saved ${normalized.stream}: only streams that were truncated are stored.`,
      'output_not_found',
      'Check stdoutTruncated/stderrTruncated on the run result, or read the other stream.',
    );
  }

  if (normalized.regex) {
    const outcome = await readGrep(
      filePath,
      normalized.regex,
      normalized.context,
      normalized.maxBytes,
    );
    return {
      ok: true,
      id,
      stream: normalized.stream,
      ...outcome,
    };
  }

  if (normalized.tail !== undefined) {
    const outcome = await readTail(filePath, normalized.tail, normalized.maxBytes);
    return {
      ok: true,
      id,
      stream: normalized.stream,
      ...outcome,
    };
  }

  const outcome = await readRange(
    filePath,
    normalized.offset ?? 1,
    normalized.limit,
    normalized.maxBytes,
  );
  return {
    ok: true,
    id,
    stream: normalized.stream,
    ...outcome,
  };
};
