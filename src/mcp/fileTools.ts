/**
 * Structured remote file tools.
 *
 * `run_command` can read, edit, and grep files, but the caller has to know
 * sed/awk/grep syntax, quote paths, and parse unlabeled output. Worse, editing a
 * config means pulling the whole file into the model's context and emitting it
 * again. These tools keep the round trip small:
 *
 * - `read_remote_file` returns a numbered line range plus the total line count.
 * - `replace_in_remote_file` downloads, replaces an exact string, verifies the
 *   match count and file fingerprint, and writes back atomically.
 * - `grep_remote` returns compact `file:line:text` matches.
 * - `stat_remote` reports size/mode/mtime/type without parsing `ls -l`.
 *
 * Everything runs through `executeSshCommand` (batch mode, pooling, TOFU) and
 * respects the alias allowlist, read-only mode, and per-connection `readonly`.
 * Remote commands target POSIX sh and avoid GNU-only flags; GNU/BSD `stat` is
 * detected at runtime where it is the only practical option.
 */
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { executeSshCommand, type RunResult } from '../connection/run';
import { getConnectionByAlias, recordConnectionsUsageAsync, type Connection } from '../database';
import { isTransportErrorKind } from '../helpers/errors';
import { quoteRemotePath, quoteShellArg } from '../helpers/shell';
import { spillPaths } from '../helpers/spill';
import { resolveMcpHostKeyChecking } from '../helpers/ssh';
import { aliasNotFound } from './aliasErrors';
import type { McpPolicy } from './policy';

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

/**
 * File-tool responses are minified like every other MCP response: the model
 * pays for whitespace too.
 */
const ok = (data: unknown, isError = false): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data) ?? 'null' }],
  ...(isError ? { isError: true } : {}),
});

const failResult = (message: string, errorKind?: string, hint?: string): ToolResult =>
  ok(
    {
      ok: false,
      error: message,
      ...(errorKind ? { errorKind } : {}),
      ...(hint ? { hint } : {}),
    },
    true,
  );

const aliasDenial = (policy: McpPolicy, alias: string): ToolResult =>
  failResult(
    `Alias "${alias}" is not allowed by this MCP server. Allowed aliases: ${policy.allowedAliasesLabel()}.`,
    'alias_not_allowed',
  );

const readonlyConnectionDenial = (alias: string, action: string): ToolResult =>
  failResult(
    `Connection "${alias}" is marked readonly; ${action} are refused by this MCP server.`,
    'connection_readonly',
  );

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_READ_MAX_BYTES = 16 * 1024;
const MAX_READ_MAX_BYTES = 1024 * 1024;
const MAX_READ_LINES = 5000;
const DEFAULT_LIST_ENTRIES = 200;
const MAX_LIST_ENTRIES = 1000;
const MAX_EDIT_FILE_BYTES = 2 * 1024 * 1024;
const WRITE_CAPTURE_BYTES = 16 * 1024;
const GREP_HINT = 'Check the pattern and search path: use a valid extended regex (fixed: true for literals) and an existing path.';
const GREP_INVALID_PATTERN_HINT = 'The pattern is not a valid extended regex. Escape characters such as ( ) [ ] { } + ? | . * \\ or set fixed: true for a literal search.';
const DEFAULT_GREP_EXCLUDES = ['.git', 'node_modules'];

/** Tag every response with a per-call sentinel so file content cannot spoof it. */
const newSentinel = (): string => `__sshya_mcp_${randomUUID().replace(/-/g, '')}__`;

/**
 * Quote a path for a remote command. Relative operands that start with `-` get
 * a `./` prefix so utilities cannot mistake them for options (the remote shell
 * is not guaranteed to support `--`).
 */
const remoteOperand = (value: string): string => {
  const needsDotSlash = !path.posix.isAbsolute(value) && value.startsWith('-');
  return quoteRemotePath(needsDotSlash ? `./${value}` : value);
};

/** Temp file next to the target so the final `mv` is a same-filesystem rename. */
const tempSuffix = (): string => {
  // A JS-generated suffix keeps concurrent edits apart. `$$` cannot do that
  // here: quoteRemotePath single-quotes the name because of `$`, so the remote
  // shell would see a literal "$$" and every call would share one temp path.
  return randomUUID().replace(/-/g, '').slice(0, 12);
};

/**
 * Shell lines that derive `$__sshya_tmp` from the (already symlink-resolved)
 * `$__sshya_p`. Building the temp path on the remote side keeps it in the same
 * directory as the real file, so a symlink that points to another filesystem
 * still gets an atomic same-filesystem rename.
 */
const atomicTempLines = (suffix: string): string[] => [
  '__sshya_dir=${__sshya_p%/*}',
  '[ "$__sshya_dir" = "$__sshya_p" ] && __sshya_dir=.',
  '__sshya_base=${__sshya_p##*/}',
  `__sshya_tmp=$__sshya_dir/.$__sshya_base.sshya-tmp.${suffix}`,
];

const ATOMIC_ERROR_PREFIX = 'sshya-file-error:';

/**
 * Shell lines that replace `$<variable>` with the final target when it is a
 * symlink. Editing a symlink path with `stat`/`mv` would replace the link with
 * a regular file, so edits must target the file behind it instead.
 *
 * `readlink -f` exists on GNU and BusyBox; the loop is the portable fallback
 * (older BSD/macOS) and resolves relative link targets against the link's
 * directory. `onUnresolved` runs when the link chain is dangling or cyclic.
 */
const followSymlinkLines = (variable: string, onUnresolved: string): string[] => [
  `if [ -L "$${variable}" ]; then`,
  `__sshya_real=$(readlink -f "$${variable}" 2>/dev/null) || __sshya_real=`,
  'if [ -z "$__sshya_real" ]; then',
  `__sshya_real="$${variable}"`,
  '__sshya_hops=0',
  'while [ -L "$__sshya_real" ] && [ "$__sshya_hops" -lt 40 ]; do',
  '__sshya_link=$(readlink "$__sshya_real" 2>/dev/null) || { __sshya_real=; break; }',
  'case "$__sshya_link" in',
  '/*) __sshya_real=$__sshya_link ;;',
  '*) __sshya_real=$(dirname "$__sshya_real")/$__sshya_link ;;',
  'esac',
  '__sshya_hops=$((__sshya_hops + 1))',
  'done',
  'fi',
  `if [ -z "$__sshya_real" ] || [ -L "$__sshya_real" ] || [ ! -e "$__sshya_real" ]; then ${onUnresolved}; fi`,
  `${variable}=$__sshya_real`,
  'fi',
];

/**
 * Shell lines that fingerprint `$<variable>` with the first checksum tool the
 * remote host has. The same preference order runs on read and verify, so both
 * sides always use the same tool; BusyBox commonly lacks `cksum`, and minimal
 * images may only ship `md5sum`/`sha256sum`/`sum`.
 *
 * `__sshya_ck_found` separates "no tool installed" (`missing_tool`) from "a
 * tool exists but could not read the file" (for example it was removed between
 * the guard and the checksum), which must be reported as a conflict so the
 * caller re-reads instead of giving up on the host.
 */
const checksumLines = (variable: string): string[] => [
  '__sshya_ck=',
  '__sshya_ck_found=',
  'for __sshya_tool in cksum md5sum sha256sum sum; do',
  'command -v "$__sshya_tool" >/dev/null 2>&1 || continue',
  '__sshya_ck_found=1',
  `__sshya_ck=$("$__sshya_tool" < "$${variable}") || __sshya_ck=`,
  '__sshya_ck=${__sshya_ck%% *}',
  '[ -n "$__sshya_ck" ] && break',
  'done',
];

const isMode = (value: string | undefined): value is string =>
  value !== undefined && /^[0-7]{1,4}$/.test(value);

const isNumeric = (value: string | undefined): value is string =>
  value !== undefined && /^\d+$/.test(value);

export interface AtomicWriteOptions {
  /** Remote target path (absolute, or relative to the connection remote_path). */
  target: string;
  /** Append the piped bytes to the existing file before the rename. */
  append?: boolean;
  /** Explicit chmod mode; when omitted the target's current mode is reused. */
  mode?: string;
  /** Refuse the rename unless the temp file has exactly this many bytes. */
  expectedBytes?: number;
}

/**
 * Build a shell command that reads stdin into a temp file in the target's
 * directory and renames it over the target. Mode/owner are copied from the
 * existing file where the platform allows it.
 *
 * Used by `write_remote_file` (`atomic: true`) and by
 * `replace_in_remote_file`; both keep the target intact if any step fails.
 */
export const buildAtomicWriteCommand = (options: AtomicWriteOptions): string => {
  const target = remoteOperand(options.target);
  const fail = (kind: string): string => `printf '${ATOMIC_ERROR_PREFIX}${kind}\\n' >&2; exit 1`;
  const lines: string[] = [
    '{',
    `__sshya_p=${target}`,
    ...followSymlinkLines('__sshya_p', fail('is_symlink')),
    `if [ -d "$__sshya_p" ]; then ${fail('is_a_directory')}; fi`,
    // Writing into a FIFO/device would block or replace the special file.
    `if [ -e "$__sshya_p" ] && [ ! -f "$__sshya_p" ]; then ${fail('not_a_regular_file')}; fi`,
    ...atomicTempLines(tempSuffix()),
    'rm -f "$__sshya_tmp"',
    // Create the temp file private so a 0600 target (for example `.env`) is
    // never world-readable while it is being written. preserveMetadataLines
    // restores the target's mode before the rename; a brand-new file gets the
    // mode the caller's original umask would have given it.
    '__sshya_umask=$(umask)',
    'umask 077',
  ];

  if (options.append) {
    lines.push(
      `if [ -f "$__sshya_p" ]; then cat < "$__sshya_p" > "$__sshya_tmp" || { rm -f "$__sshya_tmp"; ${fail('write_failed')}; }; fi`,
      'cat >> "$__sshya_tmp" || { rm -f "$__sshya_tmp"; exit 1; }',
    );
  } else {
    lines.push('cat > "$__sshya_tmp" || { rm -f "$__sshya_tmp"; exit 1; }');
  }

  if (options.expectedBytes !== undefined) {
    lines.push(
      `[ "$(wc -c < "$__sshya_tmp")" -eq ${Math.floor(options.expectedBytes)} ] || { rm -f "$__sshya_tmp"; exit 1; }`,
    );
  }

  lines.push(...preserveMetadataLines(options.mode));
  lines.push(`mv -f "$__sshya_tmp" "$__sshya_p" || { rm -f "$__sshya_tmp"; exit 1; }`);
  lines.push('}');
  return lines.join('\n');
};

/**
 * Shell lines that copy the target's mode and owner onto `$__sshya_tmp`.
 * GNU `stat -c` and BSD `stat -f` are both tried; failures are non-fatal
 * because a non-root user cannot always chown. `chown` clears setuid/setgid
 * bits even when it is a no-op, so the mode is restored afterwards.
 */
const preserveMetadataLines = (modeOverride?: string): string[] => {
  // Mode, uid, and gid live in the same inode: read them in one `stat` (two
  // spawns per write saved, which is measurable because the remote host pays a
  // process per invocation). GNU `stat -c` and BSD `stat -f` are both tried;
  // failures are non-fatal because a non-root user cannot always chown.
  return [
    `__sshya_meta=$(stat -c '%a %u %g' "$__sshya_p" 2>/dev/null || stat -f '%Lp %u %g' "$__sshya_p" 2>/dev/null) || __sshya_meta=`,
    '__sshya_rest=${__sshya_meta#* }',
    '__sshya_gid=${__sshya_rest#* }',
    '__sshya_uid=${__sshya_rest%% *}',
    modeOverride !== undefined
      ? `__sshya_mode=${quoteShellArg(modeOverride)}`
      : '__sshya_mode=${__sshya_meta%% *}',
    '[ -n "$__sshya_uid" ] && [ -n "$__sshya_gid" ] && chown "$__sshya_uid:$__sshya_gid" "$__sshya_tmp" 2>/dev/null || true',
    // New file: no mode to copy. Derive the usual default (0666 & ~umask) from
    // a probe created under the original umask; shell arithmetic cannot do it
    // portably because zsh reads a leading 0 as decimal.
    'if [ -z "$__sshya_mode" ] && [ -n "${__sshya_umask:-}" ]; then',
    '__sshya_probe="$__sshya_tmp.m"',
    '(umask "$__sshya_umask"; : > "$__sshya_probe") 2>/dev/null && __sshya_mode=$(stat -c \'%a\' "$__sshya_probe" 2>/dev/null || stat -f \'%Lp\' "$__sshya_probe" 2>/dev/null) || __sshya_mode=',
    'rm -f "$__sshya_probe"',
    'fi',
    '[ -n "$__sshya_mode" ] && chmod "$__sshya_mode" "$__sshya_tmp" 2>/dev/null || true',
  ];
};

interface RemoteRunOptions {
  stdin?: Buffer;
  maxOutputBytes?: number;
  /** Keep exact stdout bytes for the UTF-8 guard in replace_in_remote_file. */
  captureStdoutBytes?: boolean;
  /** Spill a truncated stdout for read_output (only tools that return the id). */
  spill?: boolean;
}

const runRemote = async (
  connection: Connection,
  command: string,
  options: RemoteRunOptions = {},
): Promise<RunResult> => {
  await recordConnectionsUsageAsync([connection.alias]);
  return executeSshCommand(connection, command, {
    batchMode: true,
    cwd: true,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxOutputBytes: options.maxOutputBytes,
    captureStdoutBytes: options.captureStdoutBytes,
    ...(options.spill === true ? { spill: true } : {}),
    reuse: true,
    // MCP defaults to first-contact trust (TOFU) unless the operator set a stricter env policy.
    hostKeyChecking: resolveMcpHostKeyChecking(),
    stdin: options.stdin,
  });
};

const resultFailure = (result: RunResult): ToolResult =>
  failResult(
    firstLine(result.stderr) || 'The remote command failed.',
    result.errorKind ?? 'unknown',
    result.hint,
  );

const firstLine = (value: string): string => value.trim().split('\n')[0]?.trim() ?? '';

interface FileErrorInfo {
  message: string;
  errorKind: string;
  hint?: string;
}

/** Stable errorKind, message, and actionable hint for a remote-side failure tag. */
const fileErrorInfo = (kind: string, remotePath: string): FileErrorInfo => {
  switch (kind) {
    case 'not_found':
      return {
        message: `Remote path not found: ${remotePath}`,
        errorKind: 'not_found',
        hint: 'Relative paths resolve from the connection remote_path. Check the path with stat_remote or run_command.',
      };
    case 'is_a_directory':
      return {
        message: `Remote path is a directory, not a file: ${remotePath}`,
        errorKind: 'is_a_directory',
        hint: 'Pass a file path; use run_command with ls or find to inspect the directory.',
      };
    case 'not_a_directory':
      return {
        message: `Remote path is not a directory: ${remotePath}`,
        errorKind: 'not_a_directory',
        hint: 'Pass a directory path; use stat_remote to check the entry type.',
      };
    case 'is_symlink':
      return {
        message: `Remote path is a symlink that could not be resolved to a regular file: ${remotePath}`,
        errorKind: 'is_symlink',
        hint: 'Pass the real file path, or inspect the link chain with run_command (readlink -f).',
      };
    case 'not_a_regular_file':
      return {
        message: `Remote path is not a regular file (FIFO, socket, or device): ${remotePath}`,
        errorKind: 'not_a_regular_file',
        hint: 'These tools read and write regular files only; use run_command for special files.',
      };
    case 'permission_denied':
      return {
        message: `The SSH user cannot read or write ${remotePath}.`,
        errorKind: 'permission_denied',
        hint: 'Check ownership/mode with stat_remote, or use run_command with tty=true for sudo.',
      };
    case 'binary_file':
      return {
        message: `Remote file looks binary (NUL bytes in the first 8 KiB): ${remotePath}`,
        errorKind: 'binary_file',
        hint: 'These tools handle UTF-8 text. Use copy_file to download binaries, or run_command with base64.',
      };
    case 'not_utf8':
      return {
        message: `Remote file is not valid UTF-8: ${remotePath}`,
        errorKind: 'not_utf8',
        hint: 'replace_in_remote_file only edits UTF-8 text. Download/edit/upload with copy_file, or use run_command with sed/perl.',
      };
    case 'missing_tool':
      return {
        message: `The remote host has none of cksum, md5sum, sha256sum, or sum, so ${remotePath} cannot be fingerprinted.`,
        errorKind: 'missing_tool',
        hint: 'Install coreutils or BusyBox on the remote host, or replace the whole file with write_remote_file.',
      };
    case 'checksum_failed':
      return {
        message: `A checksum tool is installed but could not read ${remotePath}; the file may have been removed or become unreadable.`,
        errorKind: 'conflict',
        hint: 'Nothing was written. Re-read the file with read_remote_file and retry the edit.',
      };
    case 'file_too_large':
      return {
        message: `Remote file is larger than the ${MAX_EDIT_FILE_BYTES} byte edit limit: ${remotePath}`,
        errorKind: 'file_too_large',
        hint: 'Edit larger files on the host with run_command (sed/perl), or download and upload with copy_file.',
      };
    case 'write_failed':
      return {
        message: `Failed to write the temporary copy of ${remotePath}; the original file is unchanged.`,
        errorKind: 'write_failed',
        hint: 'Check free space and directory permissions with stat_remote or run_command.',
      };
    default:
      return {
        message: `Remote file operation failed (${kind || 'unknown'}) for ${remotePath}.`,
        errorKind: 'unknown',
      };
  }
};

const kindFailure = (kind: string, remotePath: string): ToolResult => {
  const info = fileErrorInfo(kind, remotePath);
  return failResult(info.message, info.errorKind, info.hint);
};

/**
 * Recognize the `sshya-file-error:<kind>` marker that
 * `buildAtomicWriteCommand` writes to stderr, so `write_remote_file` can report
 * `is_a_directory`/`is_symlink` instead of a generic exit-code failure.
 */
export const parseAtomicWriteError = (
  stderr: string,
): { errorKind: string; hint?: string } | undefined => {
  const match = stderr.match(new RegExp(`(?:^|\\n)${ATOMIC_ERROR_PREFIX}([a-z_]+)`));
  if (!match?.[1]) {
    return undefined;
  }
  const info = fileErrorInfo(match[1], '');
  return { errorKind: info.errorKind, ...(info.hint ? { hint: info.hint } : {}) };
};

/** Build the shared "does the file exist, is it text, can we read it" preamble. */
const fileGuardLines = (variable: string, sentinel: string, binaryKind: string): string[] => [
  `if [ -d "$${variable}" ]; then printf '${sentinel}\\nkind\\nis_a_directory\\n'; exit 0; fi`,
  `if [ ! -e "$${variable}" ]; then printf '${sentinel}\\nkind\\nnot_found\\n'; exit 0; fi`,
  // FIFOs, sockets, and devices would block `od`/`cat` until the SSH timeout;
  // these tools only target regular files.
  `if [ ! -f "$${variable}" ]; then printf '${sentinel}\\nkind\\nnot_a_regular_file\\n'; exit 0; fi`,
  `if [ ! -r "$${variable}" ]; then printf '${sentinel}\\nkind\\npermission_denied\\n'; exit 0; fi`,
  // `od -N` caps the read at the same 8 KiB that `dd bs=1024 count=8 | od`
  // produced, without the extra `dd` process. GNU, BSD, and BusyBox od all
  // accept -N and print the same hex layout.
  `if LC_ALL=C od -An -v -tx1 -N 8192 "$${variable}" 2>/dev/null | grep -Eqi '(^| )00( |$)'; then printf '${sentinel}\\nkind\\n${binaryKind}\\n'; exit 0; fi`,
];

/** Drop an incomplete UTF-8 sequence at the end of a byte slice. */
const trimIncompleteTail = (buffer: Buffer): Buffer => {
  let index = buffer.length - 1;
  let continuations = 0;
  while (index >= 0 && (buffer[index]! & 0xc0) === 0x80 && continuations < 3) {
    index -= 1;
    continuations += 1;
  }
  if (index < 0) {
    return buffer;
  }
  const lead = buffer[index]!;
  const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return continuations + 1 < expected ? buffer.subarray(0, index) : buffer;
};

/** Cut text to a byte budget, preferring a newline boundary and valid UTF-8. */
const truncateToBytes = (text: string, maxBytes: number): string => {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) {
    return text;
  }
  const slice = buffer.subarray(0, maxBytes);
  const lastNewline = slice.lastIndexOf(0x0a);
  if (lastNewline >= 0) {
    return slice.subarray(0, lastNewline + 1).toString('utf8');
  }
  return trimIncompleteTail(slice).toString('utf8');
};

interface ByteWindow {
  text: string;
  /** Bytes before this window were dropped. */
  truncated: boolean;
  /** The first line is a fragment: its beginning is outside the window. */
  partial: boolean;
}

/**
 * Keep the last bytes of `buffer` for a `tail` read, starting on a line
 * boundary so the caller never sees a half line from the middle of the file.
 *
 * `buffer` should hold up to `maxBytes + 1` bytes: the byte just before the
 * window says whether the cut already landed on a boundary. A `\n` there means
 * the window starts at the beginning of a line, so all `maxBytes` bytes are
 * kept (a byte-exact cut is not a reason to drop a complete line).
 *
 * When the window starts mid-line, the incomplete first line is dropped. If
 * nothing complete remains (one very long line), the fragment is returned with
 * `partial` set instead of an empty body: losing the line silently is worse
 * than telling the caller to raise `maxBytes`.
 */
const truncateBufferFromEnd = (buffer: Buffer, maxBytes: number): ByteWindow => {
  if (buffer.length <= maxBytes) {
    return { text: buffer.toString('utf8'), truncated: false, partial: false };
  }
  const windowStart = buffer.length - maxBytes;
  if (buffer[windowStart - 1] === 0x0a) {
    return { text: buffer.subarray(windowStart).toString('utf8'), truncated: true, partial: false };
  }
  let slice = buffer.subarray(windowStart);
  // A byte cut can land inside a multibyte character; drop the continuation
  // bytes so decoding does not produce U+FFFD.
  let start = 0;
  while (start < 3 && start < slice.length && (slice[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  slice = slice.subarray(start);
  const newline = slice.indexOf(0x0a);
  if (newline < 0) {
    return slice.length === 0
      ? { text: '', truncated: true, partial: false }
      : { text: slice.toString('utf8'), truncated: true, partial: true };
  }
  const complete = slice.subarray(newline + 1);
  if (complete.length === 0) {
    const fragment = slice.subarray(0, newline);
    return fragment.length === 0
      ? { text: '', truncated: true, partial: false }
      : { text: fragment.toString('utf8'), truncated: true, partial: true };
  }
  return { text: complete.toString('utf8'), truncated: true, partial: false };
};

const lineNumberAt = (text: string, offset: number): number => {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text.charCodeAt(index) === 0x0a) {
      line += 1;
    }
  }
  return line;
};

export interface EditDiffOptions {
  context?: number;
  maxLines?: number;
  maxChars?: number;
}

/**
 * Small unified-diff-style snippet: common prefix/suffix trimmed, ±context
 * lines around the changed region, capped by line and character count.
 * Used for both edits and is intentionally not a full Myers diff.
 */
export const buildEditDiff = (
  before: string,
  after: string,
  options: EditDiffOptions = {},
): string => {
  if (before === after) {
    return '';
  }

  const context = options.context ?? 2;
  const maxLines = options.maxLines ?? 60;
  const maxChars = options.maxChars ?? 4000;

  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');

  let prefix = 0;
  const maxPrefix = Math.min(beforeLines.length, afterLines.length);
  while (prefix < maxPrefix && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = Math.min(beforeLines.length, afterLines.length) - prefix;
  while (
    suffix < maxSuffix
    && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const start = Math.max(0, prefix - context);
  const beforeEnd = Math.min(beforeLines.length, beforeLines.length - suffix + context);
  const afterEnd = Math.min(afterLines.length, afterLines.length - suffix + context);

  const lines: string[] = [
    `@@ -${start + 1},${Math.max(0, beforeEnd - start)} +${start + 1},${Math.max(0, afterEnd - start)} @@`,
  ];

  for (let index = start; index < Math.min(prefix, beforeEnd); index += 1) {
    lines.push(` ${beforeLines[index]}`);
  }
  for (let index = prefix; index < beforeLines.length - suffix; index += 1) {
    lines.push(`-${beforeLines[index]}`);
  }
  for (let index = prefix; index < afterLines.length - suffix; index += 1) {
    lines.push(`+${afterLines[index]}`);
  }
  for (let index = beforeLines.length - suffix; index < beforeEnd; index += 1) {
    lines.push(` ${beforeLines[index]}`);
  }

  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines.push('… [diff capped]');
  }

  const joined = lines.join('\n');
  if (joined.length > maxChars) {
    return `${Array.from(joined).slice(0, maxChars).join('')}\n… [diff capped]`;
  }
  return joined;
};

const parseTaggedOutput = (
  stdout: string,
  sentinel: string,
): { tag?: string; value?: string } => {
  const parts = stdout.split(`${sentinel}\n`);
  const header = parts[1];
  if (header === undefined) {
    return {};
  }
  const [tag, value] = header.split('\n');
  return { tag, value: value?.trim() };
};

/**
 * Bytes after the second sentinel delimiter: the file body of a replace read.
 * The preamble (meta lines) is ASCII, so searching the raw buffer is safe even
 * when the file itself is not valid UTF-8.
 */
const rawContentAfterSentinel = (buffer: Buffer, sentinel: string): Buffer | undefined => {
  const marker = Buffer.from(`${sentinel}\n`, 'utf8');
  const first = buffer.indexOf(marker);
  if (first < 0) {
    return undefined;
  }
  const second = buffer.indexOf(marker, first + marker.length);
  return second < 0 ? undefined : buffer.subarray(second + marker.length);
};

/**
 * Split raw NUL-separated stdout. Fields are decoded one by one so bytes are
 * never run through a lossy whole-buffer string, and an unterminated final
 * field (a record cut by the output cap) stays distinguishable.
 */
const splitNulFields = (buffer: Buffer): string[] => {
  const fields: string[] = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 0x00) {
      fields.push(buffer.subarray(start, index).toString('utf8'));
      start = index + 1;
    }
  }
  if (start < buffer.length) {
    fields.push(buffer.subarray(start).toString('utf8'));
  }
  return fields;
};

export const registerFileTools = async (server: McpServer, policy: McpPolicy): Promise<void> => {
  // Interactive/MCP-only dependency: keep zod out of the CLI startup path.
  const { z } = await import('zod');
  server.registerTool(
    'read_remote_file',
    {
      description: 'Read numbered lines from a remote text file.',
      inputSchema: {
        alias: z.string().min(1).describe('Exact connection alias'),
        path: z.string().min(1).describe('Remote path'),
        offset: z.number().int().min(1).max(10_000_000).optional().describe('First line (default 1)'),
        limit: z.number().int().min(1).max(MAX_READ_LINES).optional().describe('Max lines (default 200)'),
        tail: z.number().int().min(1).max(MAX_READ_LINES).optional().describe('Last N lines (not with offset)'),
        maxBytes: z.number().int().min(1).max(MAX_READ_MAX_BYTES).optional().describe('Max bytes (default 16384)'),
        lineNumbers: z.boolean().optional().describe('Number lines (default true)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ alias, path: remotePath, offset, limit, tail, maxBytes, lineNumbers }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      if (offset !== undefined && tail !== undefined) {
        return failResult(
          'Pass offset or tail, not both.',
          'invalid_input',
          'Use offset for a forward range or tail for the last N lines.',
        );
      }
      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return aliasNotFound(policy, alias);
      }

      const startLine = offset ?? 1;
      const lineLimit = tail ?? (limit ?? 200);
      const endLine = startLine + lineLimit - 1;
      const byteLimit = maxBytes ?? DEFAULT_READ_MAX_BYTES;
      const sentinel = newSentinel();
      const target = remoteOperand(remotePath);
      // One extra block so a byte-truncated read is detectable locally.
      const ddBlocks = Math.ceil((byteLimit + 1) / 4096);
      // `tail -c` keeps the last bytes, so a tail read does not have to walk to
      // the end of the file twice with `sed`; the partial first line is dropped
      // locally at a newline boundary.
      const bodyCommand = tail !== undefined
        ? `tail -n ${tail} < "$__sshya_p" | tail -c ${byteLimit + 1}`
        : `sed -n '${startLine},${endLine}p' < "$__sshya_p" | LC_ALL=C dd bs=4096 count=${ddBlocks} 2>/dev/null`;

      const command = [
        `__sshya_p=${target}`,
        ...fileGuardLines('__sshya_p', sentinel, 'binary_file'),
        `printf '${sentinel}\\nmeta\\n'`,
        // `sed -n '$='` is the same line count as `awk 'END { print NR }'` for a
        // final line without a newline, but roughly twice as fast on big files
        // because it does not split records.
        'sed -n \'$=\' < "$__sshya_p"',
        `printf '${sentinel}\\n'`,
        bodyCommand,
      ].join('\n');

      const result = await runRemote(connection, command, {
        maxOutputBytes: byteLimit + 8192,
        // A tail cut must be decoded after trimming to a line boundary, so a
        // multibyte character split by `tail -c` does not become U+FFFD.
        captureStdoutBytes: tail !== undefined,
      });

      const tag = parseTaggedOutput(result.stdout, sentinel);
      if (tag.tag === 'kind') {
        return kindFailure(tag.value ?? 'unknown', remotePath);
      }
      if (!result.ok) {
        return resultFailure(result);
      }

      const parts = result.stdout.split(`${sentinel}\n`);
      const totalLines = Number(parts[1]?.split('\n')[1]);
      if (!Number.isFinite(totalLines) || totalLines < 0) {
        return failResult(
          `Could not read metadata for ${remotePath}.`,
          'unknown',
          'The remote file may have changed during the read; retry or inspect it with run_command.',
        );
      }

      const rawBody = parts.slice(2).join(`${sentinel}\n`);
      let body: string;
      let byteTruncated: boolean;
      let partialLine = false;
      if (tail !== undefined) {
        const rawTail = result.stdoutBuffer === undefined
          ? undefined
          : rawContentAfterSentinel(result.stdoutBuffer, sentinel);
        const window = truncateBufferFromEnd(rawTail ?? Buffer.from(rawBody, 'utf8'), byteLimit);
        body = window.text;
        partialLine = window.partial;
        byteTruncated = window.truncated || result.stdoutTruncated;
      } else {
        byteTruncated = Buffer.byteLength(rawBody, 'utf8') > byteLimit || result.stdoutTruncated;
        body = truncateToBytes(rawBody, byteLimit);
        if (byteTruncated && body.length > 0 && !body.endsWith('\n')) {
          // The byte cap cut the body inside a line, so the last line is a
          // fragment. Return complete lines and point nextOffset at the
          // fragment (no bytes of it are lost); keep it only when nothing
          // complete fits, because re-reading the same offset would loop.
          const pieces = body.split('\n');
          if (pieces.length > 1) {
            pieces.pop();
            body = `${pieces.join('\n')}\n`;
          } else {
            partialLine = true;
          }
        }
      }

      const endsWithNewline = body.endsWith('\n');
      const lines = body === ''
        ? []
        : body.split('\n').slice(0, endsWithNewline ? -1 : undefined);
      let firstLine: number;
      let lastLine: number;
      let hasMore: boolean;
      if (tail !== undefined) {
        firstLine = partialLine
          ? Math.max(1, totalLines)
          : Math.max(1, totalLines - lines.length + 1);
        lastLine = lines.length > 0
          ? (partialLine ? firstLine : totalLines)
          : firstLine - 1;
        hasMore = false;
      } else {
        firstLine = startLine;
        lastLine = lines.length > 0 ? firstLine + lines.length - 1 : firstLine - 1;
        hasMore = lines.length > 0 && lastLine < totalLines;
      }
      const truncated = byteTruncated || hasMore;
      // A partial line cannot be continued with nextOffset: the rest of that
      // line is still ahead, and asking for the next line would skip it (or
      // loop on the same offset). Point the caller at maxBytes instead.
      const nextOffset = hasMore && !partialLine ? lastLine + 1 : undefined;
      const hint = partialLine
        ? `Line ${lastLine} is longer than maxBytes (${byteLimit}); raise maxBytes to read it in full.`
        : totalLines > 0 && lines.length === 0 && startLine > totalLines
          ? `offset ${startLine} is past the end of the file (${totalLines} lines).`
          : undefined;

      const width = Math.max(4, String(Math.max(lastLine, firstLine)).length);
      const content = lineNumbers === false
        ? body
        : lines
          .map((line, index) => `${String(firstLine + index).padStart(width)}\t${line}`)
          .join('\n') + (endsWithNewline && lines.length > 0 ? '\n' : '');

      return ok({
        ok: true,
        path: remotePath,
        content,
        startLine: firstLine,
        endLine: lastLine,
        totalLines,
        truncated,
        hasMore,
        ...(nextOffset !== undefined ? { nextOffset } : {}),
        ...(partialLine ? { partialLine: true } : {}),
        ...(hint ? { hint } : {}),
      });
    },
  );

  server.registerTool(
    'list_remote_dir',
    {
      description: 'List one remote directory level.',
      inputSchema: {
        alias: z.string().min(1).describe('Exact connection alias'),
        path: z.string().min(1).optional().describe('Directory (default ".")'),
        maxEntries: z.number().int().min(1).max(MAX_LIST_ENTRIES).optional().describe('Max entries (default 200)'),
        all: z.boolean().optional().describe('Include hidden entries (default true)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ alias, path: remotePath, maxEntries, all }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return aliasNotFound(policy, alias);
      }

      const dirPath = remotePath ?? '.';
      const maximum = maxEntries ?? DEFAULT_LIST_ENTRIES;
      const sentinel = newSentinel();
      // Globs are expanded by the remote shell (never by `ls`), so names with
      // spaces, tabs, or newlines stay single operands. Hidden entries use the
      // standard `.[!.]*`/`..?*` pair; zsh needs null_glob or an empty match
      // aborts the script, while other shells leave the pattern literal and the
      // `-e`/`-L` guard skips it.
      const globs = all === false
        ? '"$__sshya_p"/*'
        : '"$__sshya_p"/* "$__sshya_p"/.[!.]* "$__sshya_p"/..?*';
      const command = [
        `__sshya_p=${remoteOperand(dirPath)}`,
        `if [ ! -e "$__sshya_p" ]; then printf '${sentinel}\\nkind\\nnot_found\\n'; exit 0; fi`,
        `if [ ! -d "$__sshya_p" ]; then printf '${sentinel}\\nkind\\nnot_a_directory\\n'; exit 0; fi`,
        `if [ ! -r "$__sshya_p" ] || [ ! -x "$__sshya_p" ]; then printf '${sentinel}\\nkind\\npermission_denied\\n'; exit 0; fi`,
        '[ -n "${ZSH_VERSION:-}" ] && setopt null_glob 2>/dev/null',
        `__sshya_limit=${maximum + 1}`,
        '__sshya_n=0',
        `for __sshya_f in ${globs}; do`,
        'if [ ! -e "$__sshya_f" ] && [ ! -L "$__sshya_f" ]; then continue; fi',
        // One stat per entry; fields are split with parameter expansion so this
        // works under zsh too. NUL-separated fields keep any file name/readlink
        // target intact, including tabs and newlines.
        '__sshya_s=$(stat -c \'%s %Y %a\' "$__sshya_f" 2>/dev/null || stat -f \'%z %m %Lp\' "$__sshya_f" 2>/dev/null) || __sshya_s=',
        '__sshya_rest=${__sshya_s#* }',
        '__sshya_sz=${__sshya_s%% *}',
        '__sshya_mt=${__sshya_rest%% *}',
        '__sshya_mode=${__sshya_rest#* }',
        'if [ -L "$__sshya_f" ]; then __sshya_t=symlink; __sshya_tg=$(readlink "$__sshya_f" 2>/dev/null); elif [ -d "$__sshya_f" ]; then __sshya_t=directory; __sshya_tg=; elif [ -f "$__sshya_f" ]; then __sshya_t=file; __sshya_tg=; else __sshya_t=other; __sshya_tg=; fi',
        'printf \'%s\\000%s\\000%s\\000%s\\000%s\\000%s\\000\' "${__sshya_f##*/}" "$__sshya_t" "${__sshya_sz:--1}" "${__sshya_mt:--1}" "$__sshya_mode" "$__sshya_tg"',
        '__sshya_n=$((__sshya_n + 1))',
        '[ "$__sshya_n" -ge "$__sshya_limit" ] && break',
        'done',
        'exit 0',
      ].join('\n');

      const result = await runRemote(connection, command, {
        maxOutputBytes: 512 * 1024,
        // Parse the raw bytes, never the decorated capture string: a file name
        // or symlink target may itself contain the old truncation marker.
        captureStdoutBytes: true,
      });

      const tag = parseTaggedOutput(result.stdout, sentinel);
      if (tag.tag === 'kind') {
        return kindFailure(tag.value ?? 'unknown', dirPath);
      }
      if (!result.ok) {
        return resultFailure(result);
      }

      // Each entry is six NUL-terminated fields, written in one printf. A
      // capped stdout can end anywhere, so only whole groups of six become
      // entries: the trailing partial record is dropped and `truncated` is set
      // from the capture, not from any marker text that a remote file could
      // imitate.
      const fields = splitNulFields(result.stdoutBuffer ?? Buffer.from(result.stdout, 'utf8'));
      const recordCount = Math.floor(fields.length / 6);
      const entries: Array<{
        name: string;
        type: string;
        size?: number;
        mtime?: number;
        mode?: string;
        target?: string;
      }> = [];
      for (let record = 0; record < recordCount; record += 1) {
        const index = record * 6;
        const [name, type, size, mtime, mode, target] = fields.slice(index, index + 6) as [
          string, string, string, string, string, string,
        ];
        const sizeNumber = Number(size);
        const mtimeNumber = Number(mtime);
        const entry: (typeof entries)[number] = {
          name,
          type: ['file', 'directory', 'symlink', 'other'].includes(type) ? type : 'other',
          ...(Number.isFinite(sizeNumber) && sizeNumber >= 0 ? { size: sizeNumber } : {}),
          ...(Number.isFinite(mtimeNumber) && mtimeNumber > 0 ? { mtime: mtimeNumber } : {}),
          ...(mode ? { mode } : {}),
          ...(type === 'symlink' && target !== undefined ? { target } : {}),
        };
        entries.push(entry);
      }
      entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
      const truncated = result.stdoutTruncated || entries.length > maximum;

      return ok({
        ok: true,
        path: dirPath,
        entries: entries.slice(0, maximum),
        truncated,
      });
    },
  );

  server.registerTool(
    'grep_remote',
    {
      description: 'grep remote files; returns file:line:text.',
      inputSchema: {
        alias: z.string().min(1).describe('Exact connection alias'),
        pattern: z.string().min(1).describe('Pattern to search for'),
        path: z.string().min(1).optional().describe('File or directory (default ".")'),
        glob: z.string().min(1).optional().describe('File name glob, e.g. *.conf'),
        exclude: z.array(z.string().min(1)).max(50).optional().describe('Names to skip'),
        maxMatches: z.number().int().min(1).max(1000).optional().describe('Max matches (default 50)'),
        ignoreCase: z.boolean().optional().describe('Case-insensitive search'),
        fixed: z.boolean().optional().describe('Literal string, not regex'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ alias, pattern, path: searchPath, glob, exclude, maxMatches, ignoreCase, fixed }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return aliasNotFound(policy, alias);
      }

      const maximum = maxMatches ?? 50;
      const patternArg = quoteShellArg(pattern);
      const grepFlags = `-Hn${fixed ? 'F' : 'E'}${ignoreCase ? 'i' : ''}`;
      const excludes = exclude ?? DEFAULT_GREP_EXCLUDES;
      // BusyBox grep has no `--include`, so both a glob and an exclusion list
      // go through `find`; `-H` follows symlinks given on the command line (a
      // symlinked file or directory operand), while symlinks found inside the
      // tree are still skipped, like `grep -r`. `-I` skips binary files; older
      // BusyBox may not accept it, so probe once and fall back to no flag.
      const excludeExpr = excludes.length > 0
        ? `\\( ${excludes.map(name => `-name ${quoteShellArg(name)}`).join(' -o ')} \\) -prune -o `
        : '';
      const command = [
        '__sshya_I=',
        "if printf 'x\\n' | grep -I -e x >/dev/null 2>&1; then __sshya_I=I; fi",
        `find -H ${remoteOperand(searchPath ?? '.')} ${excludeExpr}-type f${glob ? ` -name ${quoteShellArg(glob)}` : ''} -exec grep "${grepFlags}$__sshya_I" -e ${patternArg} {} +`,
      ].join('\n');

      const result = await runRemote(connection, command, {
        maxOutputBytes: 256 * 1024,
        spill: true,
      });

      const stderrText = result.stderr.trim();
      // `classifySshError` always returns a hint, so its generic fallback would
      // hide the grep-specific advice. Keep it only for SSH-layer failures
      // (including algorithm negotiation, `unknown` transport failures, and a
      // failed cd into remote_path).
      if (!result.ok && isTransportErrorKind(result.errorKind)) {
        return resultFailure(result);
      }
      // `find` turns an `-exec` grep exit 1 into its own exit 1, so exit 1 with
      // no stderr means "a batch had no match"; stdout may still hold matches
      // from the other batches. An empty stdout is a successful empty search.
      const benignExit = result.exitCode === 1 && stderrText.length === 0;
      if (!result.ok && !benignExit) {
        if (/No such file|does not exist/i.test(stderrText)) {
          return failResult(
            `Search path not found: ${searchPath ?? '.'}`,
            'not_found',
            'Relative paths resolve from the connection remote_path.',
          );
        }
        if (/unmatched|invalid|bad regex|repetition|bracket|trailing backslash/i.test(stderrText)) {
          return failResult(
            firstLine(stderrText) || 'grep failed.',
            'invalid_pattern',
            GREP_INVALID_PATTERN_HINT,
          );
        }
        return failResult(
          firstLine(stderrText) || 'grep failed.',
          'grep_failed',
          GREP_HINT,
        );
      }

      const lines = result.stdout
        .split('\n')
        .filter(line => line.length > 0 && line !== '--' && !line.startsWith('… [sshya] truncated:'));
      const matches = lines
        .slice(0, maximum)
        .map(line => line.replace(/^\.\//, ''));
      // Only a stdout spill is useful for grep results; a stderr-only spill or
      // a failed stdout file must not hand back an unusable id.
      const stdoutOutputId = result.outputId
        && result.stdoutTruncated
        && fs.existsSync(spillPaths(result.outputId).stdout)
        ? result.outputId
        : undefined;
      return ok({
        ok: true,
        matches,
        truncated: result.stdoutTruncated || lines.length > maximum,
        // The full match list when stdout itself was cut: page it with read_output.
        ...(stdoutOutputId ? { outputId: stdoutOutputId } : {}),
      });
    },
  );

  server.registerTool(
    'stat_remote',
    {
      description: 'Size, mode, mtime, and type of remote paths.',
      inputSchema: {
        alias: z.string().min(1).describe('Exact connection alias'),
        paths: z.array(z.string().min(1)).min(1).max(50).describe('Remote paths'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ alias, paths }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return aliasNotFound(policy, alias);
      }

      const command = [
        `for __sshya_f in ${paths.map(remoteOperand).join(' ')}; do`,
        // Print one line per input path, in order, without the path itself:
        // paths may contain tabs or newlines, so parsing them back out of the
        // output would desynchronize every later row.
        'if [ ! -e "$__sshya_f" ] && [ ! -L "$__sshya_f" ]; then printf \'missing\\t-1\\t-1\\t\\n\'; continue; fi',
        'if [ -L "$__sshya_f" ]; then __sshya_t=symlink; elif [ -d "$__sshya_f" ]; then __sshya_t=directory; elif [ -f "$__sshya_f" ]; then __sshya_t=file; else __sshya_t=other; fi',
        // One `stat` per path instead of three: callers routinely batch up to
        // 50 paths, and every extra invocation is a process on the remote host.
        // Fields are split with parameter expansion (not `set -- $var`) so this
        // also works when the remote login shell is zsh, which does not word-split
        // unquoted expansions.
        '__sshya_s=$(stat -c \'%s %Y %a\' "$__sshya_f" 2>/dev/null || stat -f \'%z %m %Lp\' "$__sshya_f" 2>/dev/null) || __sshya_s=',
        '__sshya_rest=${__sshya_s#* }',
        '__sshya_sz=${__sshya_s%% *}',
        '__sshya_mt=${__sshya_rest%% *}',
        '__sshya_mode=${__sshya_rest#* }',
        'printf \'%s\\t%s\\t%s\\t%s\\n\' "$__sshya_t" "${__sshya_sz:--1}" "${__sshya_mt:--1}" "$__sshya_mode"',
        'done',
      ].join('\n');

      const result = await runRemote(connection, command, {
        maxOutputBytes: 64 * 1024,
      });
      if (!result.ok) {
        return resultFailure(result);
      }

      const rows = result.stdout.split('\n').filter(line => line.length > 0);
      const entries = paths.map((remotePath, index) => {
        const fields = rows[index]?.split('\t');
        if (fields === undefined || fields[0] === undefined) {
          return { path: remotePath, type: 'unknown' };
        }
        const [type, size, mtime, mode] = fields;
        const sizeNumber = Number(size);
        const mtimeNumber = Number(mtime);
        return {
          path: remotePath,
          type,
          ...(Number.isFinite(sizeNumber) && sizeNumber >= 0 ? { size: sizeNumber } : {}),
          ...(Number.isFinite(mtimeNumber) && mtimeNumber > 0 ? { mtime: mtimeNumber } : {}),
          ...(mode ? { mode } : {}),
        };
      });

      return ok({
        ok: true,
        entries,
        truncated: result.stdoutTruncated || rows.length < paths.length,
      });
    },
  );

  if (policy.readOnly) {
    return;
  }

  server.registerTool(
    'replace_in_remote_file',
    {
      description: 'Replace exact text in a remote file atomically.',
      inputSchema: {
        alias: z.string().min(1).describe('Exact connection alias'),
        path: z.string().min(1).describe('Remote path'),
        oldText: z.string().min(1).max(1024 * 1024).optional().describe('Exact text to replace'),
        newText: z.string().max(2 * 1024 * 1024).optional().describe('Replacement text (may be empty)'),
        expectedCount: z.number().int().min(1).max(10_000).optional().describe('Required occurrences (default 1)'),
        edits: z.array(z.object({
          oldText: z.string().min(1).max(1024 * 1024),
          newText: z.string().max(2 * 1024 * 1024),
          expectedCount: z.number().int().min(1).max(10_000).optional(),
        })).min(1).max(20).optional().describe('Ordered edits'),
        dryRun: z.boolean().optional().describe('Diff only, no write'),
      },
      annotations: { destructiveHint: true },
    },
    async ({ alias, path: remotePath, oldText, newText, expectedCount, edits, dryRun }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      if (policy.readOnly) {
        return failResult('This MCP server is in read-only mode: replace_in_remote_file is disabled.', 'read_only');
      }
      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return aliasNotFound(policy, alias);
      }
      if (connection.readonly === true) {
        return readonlyConnectionDenial(alias, 'replace_in_remote_file calls');
      }

      // `edits` and `oldText`/`newText` are two spellings of the same request;
      // accepting both would make the order ambiguous.
      const hasPair = oldText !== undefined || newText !== undefined;
      if (edits !== undefined && hasPair) {
        return failResult(
          'Pass either edits or oldText/newText, not both.',
          'invalid_input',
          'Use edits for ordered replacements or oldText/newText for one replacement.',
        );
      }
      if (edits === undefined && (oldText === undefined || newText === undefined)) {
        return failResult(
          'Pass oldText and newText, or a non-empty edits array.',
          'invalid_input',
          'Use edits for ordered replacements or oldText/newText for one replacement.',
        );
      }
      const editList = edits ?? [{ oldText: oldText!, newText: newText!, expectedCount }];

      const sentinel = newSentinel();
      const target = remoteOperand(remotePath);
      const readCommand = [
        `__sshya_p=${target}`,
        // Follow a symlink to the real file: `stat`/`mv` on the link path would
        // replace the link with a regular file and copy the link's 0777 mode.
        ...followSymlinkLines('__sshya_p', `printf '${sentinel}\\nkind\\nis_symlink\\n'; exit 0`),
        ...fileGuardLines('__sshya_p', sentinel, 'binary_file'),
        '__sshya_size=$(wc -c < "$__sshya_p") || { printf \'' + sentinel + '\\nkind\\npermission_denied\\n\'; exit 0; }',
        `if [ "$__sshya_size" -gt ${MAX_EDIT_FILE_BYTES} ]; then printf '${sentinel}\\nkind\\nfile_too_large\\n'; exit 0; fi`,
        // Single stat for mode/uid/gid; see preserveMetadataLines. Parameter
        // expansion keeps this correct under zsh login shells too.
        '__sshya_meta=$(stat -c \'%a %u %g\' "$__sshya_p" 2>/dev/null || stat -f \'%Lp %u %g\' "$__sshya_p" 2>/dev/null) || __sshya_meta=',
        '__sshya_rest=${__sshya_meta#* }',
        '__sshya_mode=${__sshya_meta%% *}',
        '__sshya_uid=${__sshya_rest%% *}',
        '__sshya_gid=${__sshya_rest#* }',
        ...checksumLines('__sshya_p'),
        `if [ -z "$__sshya_ck" ]; then if [ -n "$__sshya_ck_found" ]; then printf '${sentinel}\\nkind\\nchecksum_failed\\n'; else printf '${sentinel}\\nkind\\nmissing_tool\\n'; fi; exit 0; fi`,
        `printf '${sentinel}\\nmeta\\n%s\\n%s\\n%s\\n%s\\n' "$__sshya_mode" "$__sshya_uid" "$__sshya_gid" "$__sshya_ck"`,
        `printf '${sentinel}\\n'`,
        'cat < "$__sshya_p"',
      ].join('\n');

      const readResult = await runRemote(connection, readCommand, {
        maxOutputBytes: MAX_EDIT_FILE_BYTES + 64 * 1024,
        captureStdoutBytes: true,
      });

      const tag = parseTaggedOutput(readResult.stdout, sentinel);
      if (tag.tag === 'kind') {
        return kindFailure(tag.value ?? 'unknown', remotePath);
      }
      if (!readResult.ok) {
        return resultFailure(readResult);
      }
      if (readResult.stdoutTruncated) {
        return failResult(
          `The remote read of ${remotePath} was truncated; refusing to edit a partial file.`,
          'file_too_large',
          'Edit this file on the host with run_command.',
        );
      }

      const parts = readResult.stdout.split(`${sentinel}\n`);
      const meta = parts[1]?.split('\n') ?? [];
      const mode = isMode(meta[1]) ? meta[1] : undefined;
      const uid = isNumeric(meta[2]) ? meta[2] : undefined;
      const gid = isNumeric(meta[3]) ? meta[3] : undefined;
      const checksum = meta[4]?.trim() ?? '';
      if (checksum.length === 0) {
        return kindFailure('missing_tool', remotePath);
      }

      // Decode the exact remote bytes. Decoding the already-decoded stdout
      // string would turn every invalid byte into U+FFFD and write that back,
      // silently corrupting non-UTF-8 files.
      const rawContent = readResult.stdoutBuffer === undefined
        ? undefined
        : rawContentAfterSentinel(readResult.stdoutBuffer, sentinel);
      if (rawContent === undefined) {
        return failResult(
          `Could not read the exact bytes of ${remotePath}; refusing to edit it.`,
          'unknown',
          'Retry, or inspect the file with run_command.',
        );
      }
      let content: string;
      try {
        content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawContent);
      } catch {
        return kindFailure('not_utf8', remotePath);
      }

      // Apply the edits in order, each against the result of the previous one.
      // Every count is checked before anything is written, so a mismatch leaves
      // the remote file untouched.
      let updated = content;
      let replacements = 0;
      for (let editIndex = 0; editIndex < editList.length; editIndex += 1) {
        const edit = editList[editIndex]!;
        const occurrences: number[] = [];
        let cursor = 0;
        while (cursor <= updated.length) {
          const index = updated.indexOf(edit.oldText, cursor);
          if (index < 0) {
            break;
          }
          occurrences.push(index);
          cursor = index + edit.oldText.length;
        }

        const expected = edit.expectedCount ?? 1;
        if (occurrences.length !== expected) {
          const matchLines = occurrences
            .slice(0, 20)
            .map(index => lineNumberAt(updated, index));
          return ok(
            {
              ok: false,
              path: remotePath,
              error: `Edit ${editIndex + 1}: oldText occurs ${occurrences.length} time(s) but expectedCount is ${expected}; nothing was written.`,
              errorKind: 'match_count',
              editIndex,
              actualCount: occurrences.length,
              expectedCount: expected,
              matchLines,
              ...(occurrences.length > matchLines.length
                ? { matchLinesTruncated: true }
                : {}),
              hint: 'Re-read the file with read_remote_file and adjust the edit or expectedCount.',
            },
            true,
          );
        }

        if (edit.oldText !== edit.newText) {
          updated = updated.split(edit.oldText).join(edit.newText);
          replacements += occurrences.length;
        }
      }

      if (updated === content) {
        return ok({
          ok: true,
          path: remotePath,
          replacements: 0,
          diff: '',
          ...(dryRun === true ? { dryRun: true } : {}),
          hint: 'The edits do not change the file; nothing was written.',
        });
      }

      const diff = buildEditDiff(content, updated);
      const updatedBytes = Buffer.byteLength(updated, 'utf8');
      if (updatedBytes > MAX_EDIT_FILE_BYTES) {
        return failResult(
          `The edited file would be ${updatedBytes} bytes, over the ${MAX_EDIT_FILE_BYTES} byte limit; nothing was written.`,
          'file_too_large',
          'Write the file with write_remote_file or edit it on the host with run_command.',
        );
      }
      if (dryRun === true) {
        return ok({
          ok: true,
          path: remotePath,
          replacements,
          diff,
          dryRun: true,
        });
      }
      const owner = uid !== undefined && gid !== undefined
        ? `chown ${quoteShellArg(`${uid}:${gid}`)} "$__sshya_tmp" 2>/dev/null || true`
        : 'true';
      // chown clears setuid/setgid even when it is a no-op, so restore the mode
      // only after the owner has been set.
      const quotedMode = mode !== undefined ? `chmod ${quoteShellArg(mode)} "$__sshya_tmp" 2>/dev/null || true` : 'true';

      const writeCommand = [
        '{',
        `__sshya_p=${target}`,
        ...followSymlinkLines('__sshya_p', `printf '${sentinel}\\nerr\\nis_symlink\\n'; exit 0`),
        `if [ -d "$__sshya_p" ]; then printf '${sentinel}\\nerr\\nis_a_directory\\n'; exit 0; fi`,
        `if [ -e "$__sshya_p" ] && [ ! -f "$__sshya_p" ]; then printf '${sentinel}\\nerr\\nnot_a_regular_file\\n'; exit 0; fi`,
        ...atomicTempLines(tempSuffix()),
        'rm -f "$__sshya_tmp"',
        // Keep the temp copy private while it is being written; the original
        // mode is restored below (a new file would otherwise be 0644).
        'umask 077',
        ...checksumLines('__sshya_p'),
        `if [ -z "$__sshya_ck" ]; then if [ -n "$__sshya_ck_found" ]; then printf '${sentinel}\\nerr\\nchecksum_failed\\n'; else printf '${sentinel}\\nerr\\nmissing_tool\\n'; fi; exit 0; fi`,
        `if [ "$__sshya_ck" != ${quoteShellArg(checksum)} ]; then printf '${sentinel}\\nerr\\nconflict\\n'; exit 0; fi`,
        `cat > "$__sshya_tmp" || { rm -f "$__sshya_tmp"; printf '${sentinel}\\nerr\\nwrite_failed\\n'; exit 0; }`,
        `[ "$(wc -c < "$__sshya_tmp")" -eq ${updatedBytes} ] || { rm -f "$__sshya_tmp"; printf '${sentinel}\\nerr\\nwrite_failed\\n'; exit 0; }`,
        owner,
        quotedMode,
        `mv -f "$__sshya_tmp" "$__sshya_p" || { rm -f "$__sshya_tmp"; printf '${sentinel}\\nerr\\nmove_failed\\n'; exit 0; }`,
        `printf '${sentinel}\\nok\\n'`,
        '}',
      ].join('\n');

      const writeResult = await runRemote(connection, writeCommand, {
        stdin: Buffer.from(updated, 'utf8'),
        maxOutputBytes: WRITE_CAPTURE_BYTES,
      });

      const writeTag = parseTaggedOutput(writeResult.stdout, sentinel);
      if (writeTag.tag === 'err' && writeTag.value === 'conflict') {
        return failResult(
          `Remote file changed after it was read: ${remotePath}`,
          'conflict',
          'Nothing was written. Re-read the file with read_remote_file and retry the edit.',
        );
      }
      if (writeTag.tag === 'err' && (writeTag.value === 'write_failed' || writeTag.value === 'move_failed')) {
        return failResult(
          `Failed to write ${remotePath} (${writeTag.value}); the original file may be unchanged.`,
          'write_failed',
          'Check free space and directory permissions with stat_remote or run_command.',
        );
      }
      if (writeTag.tag === 'err' && writeTag.value) {
        return kindFailure(writeTag.value, remotePath);
      }
      if (writeTag.tag !== 'ok') {
        return resultFailure(writeResult);
      }

      return ok({
        ok: true,
        path: remotePath,
        replacements,
        diff,
        bytesWritten: updatedBytes,
        ...(mode !== undefined ? { mode } : {}),
      });
    },
  );
};
