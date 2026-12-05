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
import path from 'path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { executeSshCommand, type RunResult } from '../connection/run';
import { getConnectionByAlias, recordConnectionUsage, type Connection } from '../database';
import { quoteRemotePath, quoteShellArg } from '../helpers/shell';
import { resolveMcpHostKeyChecking } from '../helpers/ssh';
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
const MAX_EDIT_FILE_BYTES = 2 * 1024 * 1024;
const WRITE_CAPTURE_BYTES = 16 * 1024;
const GREP_HINT = 'Check the pattern and search path: use a valid extended regex (fixed: true for literals) and an existing path.';

/** Failure kinds that mean the SSH transport itself failed, not grep. */
const SSH_LAYER_ERROR_KINDS = new Set([
  'ssh-missing',
  'host-key',
  'host-key-changed',
  'dns',
  'refused',
  'timeout',
  'auth',
  'key',
  'network',
  'shell',
]);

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
 */
const checksumLines = (variable: string): string[] => [
  '__sshya_ck=',
  'for __sshya_tool in cksum md5sum sha256sum sum; do',
  'command -v "$__sshya_tool" >/dev/null 2>&1 || continue',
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
    '[ -n "$__sshya_mode" ] && chmod "$__sshya_mode" "$__sshya_tmp" 2>/dev/null || true',
  ];
};

interface RemoteRunOptions {
  stdin?: Buffer;
  maxOutputBytes?: number;
  /** Keep exact stdout bytes for the UTF-8 guard in replace_in_remote_file. */
  captureStdoutBytes?: boolean;
}

const runRemote = (
  connection: Connection,
  command: string,
  options: RemoteRunOptions = {},
): Promise<RunResult> => {
  recordConnectionUsage(connection.alias);
  return executeSshCommand(connection, command, {
    batchMode: true,
    cwd: true,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxOutputBytes: options.maxOutputBytes,
    captureStdoutBytes: options.captureStdoutBytes,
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

export const registerFileTools = async (server: McpServer, policy: McpPolicy): Promise<void> => {
  // Interactive/MCP-only dependency: keep zod out of the CLI startup path.
  const { z } = await import('zod');
  server.registerTool(
    'read_remote_file',
    {
      title: 'Read a remote file range',
      description: 'Read a line range of a remote text file with numbered lines and totalLines. Prefer over cat.',
      inputSchema: {
        alias: z.string().min(1).describe('Exact connection alias'),
        path: z.string().min(1).describe('Remote path (relative to remotePath)'),
        offset: z.number().int().min(1).max(10_000_000).optional().describe('First line (default 1)'),
        limit: z.number().int().min(1).max(MAX_READ_LINES).optional().describe('Max lines (default 200)'),
        maxBytes: z.number().int().min(1).max(MAX_READ_MAX_BYTES).optional().describe('Max bytes (default 16384)'),
        lineNumbers: z.boolean().optional().describe('Number lines (default true)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ alias, path: remotePath, offset, limit, maxBytes, lineNumbers }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return failResult(`Alias not found: ${alias}`);
      }

      const startLine = offset ?? 1;
      const endLine = startLine + (limit ?? 200) - 1;
      const byteLimit = maxBytes ?? DEFAULT_READ_MAX_BYTES;
      const sentinel = newSentinel();
      const target = remoteOperand(remotePath);
      // One extra block so a byte-truncated read is detectable locally.
      const ddBlocks = Math.ceil((byteLimit + 1) / 4096);

      const command = [
        `__sshya_p=${target}`,
        ...fileGuardLines('__sshya_p', sentinel, 'binary_file'),
        `printf '${sentinel}\\nmeta\\n'`,
        // `sed -n '$='` is the same line count as `awk 'END { print NR }'` for a
        // final line without a newline, but roughly twice as fast on big files
        // because it does not split records.
        'sed -n \'$=\' < "$__sshya_p"',
        `printf '${sentinel}\\n'`,
        `sed -n '${startLine},${endLine}p' < "$__sshya_p" | LC_ALL=C dd bs=4096 count=${ddBlocks} 2>/dev/null`,
      ].join('\n');

      const result = await runRemote(connection, command, {
        maxOutputBytes: byteLimit + 8192,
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
      const body = truncateToBytes(rawBody, byteLimit);
      const byteTruncated = body.length !== rawBody.length;
      const endsWithNewline = body.endsWith('\n');
      const lines = body === ''
        ? []
        : body.split('\n').slice(0, endsWithNewline ? -1 : undefined);
      const lastLine = lines.length > 0 ? startLine + lines.length - 1 : startLine - 1;
      const truncated = byteTruncated || (lines.length > 0 && lastLine < totalLines);

      const width = Math.max(4, String(Math.max(lastLine, startLine)).length);
      const content = lineNumbers === false
        ? body
        : lines
          .map((line, index) => `${String(startLine + index).padStart(width)}\t${line}`)
          .join('\n') + (endsWithNewline && lines.length > 0 ? '\n' : '');

      return ok({
        ok: true,
        path: remotePath,
        content,
        startLine,
        endLine: lastLine,
        totalLines,
        truncated,
        ...(startLine > totalLines
          ? { hint: `offset ${startLine} is past the end of the file (${totalLines} lines).` }
          : {}),
      });
    },
  );

  server.registerTool(
    'grep_remote',
    {
      title: 'Search remote files',
      description: 'grep remote files; returns compact file:line:text matches.',
      inputSchema: {
        alias: z.string().min(1).describe('Exact connection alias'),
        pattern: z.string().min(1).describe('Pattern to search for'),
        path: z.string().min(1).optional().describe('File or directory (default ".")'),
        glob: z.string().min(1).optional().describe('File name glob, e.g. *.conf'),
        maxMatches: z.number().int().min(1).max(1000).optional().describe('Max matches (default 50)'),
        ignoreCase: z.boolean().optional().describe('Case-insensitive search'),
        fixed: z.boolean().optional().describe('Literal string, not regex'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ alias, pattern, path: searchPath, glob, maxMatches, ignoreCase, fixed }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return failResult(`Alias not found: ${alias}`);
      }

      const maximum = maxMatches ?? 50;
      const patternArg = quoteShellArg(pattern);
      const grepFlags = `-Hn${fixed ? 'F' : 'E'}${ignoreCase ? 'i' : ''}`;
      // BusyBox grep has no `--include`, so a glob goes through `find`; plain
      // recursion keeps the cheaper single `grep -rn`. `-H` keeps the file name
      // for a single-file search path.
      const command = glob
        ? `find ${remoteOperand(searchPath ?? '.')} -type f -name ${quoteShellArg(glob)} -exec grep ${grepFlags} -e ${patternArg} {} +`
        : `grep -Hrn${fixed ? 'F' : 'E'}${ignoreCase ? 'i' : ''} -e ${patternArg} ${remoteOperand(searchPath ?? '.')}`;

      const result = await runRemote(connection, command, {
        maxOutputBytes: 256 * 1024,
      });

      const stderrText = result.stderr.trim();
      // `classifySshError` always returns a hint, so its generic fallback would
      // hide the grep-specific advice. Keep it only for SSH-layer failures.
      if (!result.ok && SSH_LAYER_ERROR_KINDS.has(result.errorKind ?? '')) {
        return resultFailure(result);
      }
      // grep exits 1 for "no matches" (and `find` exits 0 when no file matches),
      // which is a successful search.
      if (result.exitCode === 1 && stderrText.length === 0) {
        return ok({ ok: true, matches: [], truncated: false });
      }
      if (!result.ok) {
        if (/No such file|does not exist/i.test(stderrText)) {
          return failResult(
            `Search path not found: ${searchPath ?? '.'}`,
            'not_found',
            'Relative paths resolve from the connection remote_path.',
          );
        }
        if (/invalid|unmatched|repetition|bracket|trailing backslash/i.test(stderrText)) {
          return failResult(
            firstLine(stderrText) || 'grep failed.',
            'invalid_pattern',
            GREP_HINT,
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
      return ok({
        ok: true,
        matches,
        truncated: result.stdoutTruncated || lines.length > maximum,
      });
    },
  );

  server.registerTool(
    'stat_remote',
    {
      title: 'Stat remote paths',
      description: 'Size, mode, mtime, and type for remote paths (missing paths: type "missing").',
      inputSchema: {
        alias: z.string().min(1).describe('Exact connection alias'),
        paths: z.array(z.string().min(1)).min(1).max(50).describe('Remote paths (relative to remotePath)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ alias, paths }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return failResult(`Alias not found: ${alias}`);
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
      title: 'Replace text in a remote file',
      description: 'Replace exact text in a remote file atomically; fails on match_count or conflict. Returns a diff.',
      inputSchema: {
        alias: z.string().min(1).describe('Exact connection alias'),
        path: z.string().min(1).describe('Remote path (relative to remotePath)'),
        oldText: z.string().min(1).max(1024 * 1024).describe('Exact text to replace (not a regex)'),
        newText: z.string().max(2 * 1024 * 1024).describe('Replacement text (may be empty)'),
        expectedCount: z.number().int().min(1).max(10_000).optional().describe('Required occurrences (default 1)'),
      },
      annotations: { destructiveHint: true },
    },
    async ({ alias, path: remotePath, oldText, newText, expectedCount }) => {
      if (!policy.isAliasAllowed(alias)) {
        return aliasDenial(policy, alias);
      }
      if (policy.readOnly) {
        return failResult('This MCP server is in read-only mode: replace_in_remote_file is disabled.', 'read_only');
      }
      const connection = getConnectionByAlias(alias);
      if (!connection) {
        return failResult(`Alias not found: ${alias}`);
      }
      if (connection.readonly === true) {
        return readonlyConnectionDenial(alias, 'replace_in_remote_file calls');
      }

      const expected = expectedCount ?? 1;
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
        `if [ -z "$__sshya_ck" ]; then printf '${sentinel}\\nkind\\nmissing_tool\\n'; exit 0; fi`,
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

      const occurrences: number[] = [];
      let cursor = 0;
      while (cursor <= content.length) {
        const index = content.indexOf(oldText, cursor);
        if (index < 0) {
          break;
        }
        occurrences.push(index);
        cursor = index + oldText.length;
      }

      if (occurrences.length !== expected) {
        const matchLines = occurrences
          .slice(0, 20)
          .map(index => lineNumberAt(content, index));
        return ok(
          {
            ok: false,
            path: remotePath,
            error: `oldText occurs ${occurrences.length} time(s) but expectedCount is ${expected}; nothing was written.`,
            errorKind: 'match_count',
            actualCount: occurrences.length,
            expectedCount: expected,
            matchLines,
            ...(occurrences.length > matchLines.length
              ? { matchLinesTruncated: true }
              : {}),
            hint: 'Re-read the file with read_remote_file and adjust oldText or expectedCount.',
          },
          true,
        );
      }

      if (oldText === newText) {
        return ok({
          ok: true,
          path: remotePath,
          replacements: 0,
          diff: '',
          hint: 'oldText and newText are identical; nothing was written.',
        });
      }

      const updated = content.split(oldText).join(newText);
      const diff = buildEditDiff(content, updated);
      const updatedBytes = Buffer.byteLength(updated, 'utf8');
      if (updatedBytes > MAX_EDIT_FILE_BYTES) {
        return failResult(
          `The edited file would be ${updatedBytes} bytes, over the ${MAX_EDIT_FILE_BYTES} byte limit; nothing was written.`,
          'file_too_large',
          'Write the file with write_remote_file or edit it on the host with run_command.',
        );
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
        ...checksumLines('__sshya_p'),
        `if [ -z "$__sshya_ck" ]; then printf '${sentinel}\\nerr\\nmissing_tool\\n'; exit 0; fi`,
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
        replacements: occurrences.length,
        diff,
        bytesWritten: updatedBytes,
        ...(mode !== undefined ? { mode } : {}),
      });
    },
  );
};
