import { randomBytes } from 'node:crypto';

/**
 * `cd /app && nohup worker >log 2>&1 </dev/null &` looks fully redirected, but the
 * subshell that runs `cd ... && ...` keeps the session's stdout and stderr, so ssh
 * waits for as long as the worker lives. When a command starts a background job, an
 * EXIT trap makes the main remote shell announce its own exit on both streams. The
 * caller can then stop waiting once the command is over and the streams are quiet.
 */

/** A lone `&`: not `&&`, `>&`, `<&`, `&>`, or `|&`. A match inside quotes is harmless. */
const BACKGROUND_JOB = /(^|[^&><|])&(?![&>])/;
/** `exec >file` would send the mark into the user's file. */
const REPLACES_SHELL = /(^|[;&|({\n])\s*exec\s/;

export const startsBackgroundJob = (script: string): boolean =>
  BACKGROUND_JOB.test(script) && !REPLACES_SHELL.test(script);

export const createExitMark = (): string => `__sshya_exit_${randomBytes(8).toString('hex')}`;

export const withExitMark = (command: string, mark: string): string =>
  `trap '__sshya_rc=$?; echo "${mark} $__sshya_rc" 2>/dev/null; echo "${mark} $__sshya_rc" >&2' EXIT\n${command}`;

/** Removes the mark line from one stream, even when it is split across chunks. */
export class ExitMarkFilter {
  exitCode: number | undefined;
  private pending: Buffer = Buffer.alloc(0);
  private readonly mark: Buffer;

  constructor(mark: string) {
    this.mark = Buffer.from(`${mark} `);
  }

  push(chunk: Buffer): Buffer {
    if (this.exitCode !== undefined) {
      return chunk;
    }
    const data = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk;
    const start = data.indexOf(this.mark);
    if (start !== -1) {
      const end = data.indexOf(0x0a, start);
      if (end === -1) {
        return this.hold(data, start);
      }
      this.exitCode = Number(data.toString('latin1', start + this.mark.length, end));
      this.pending = Buffer.alloc(0);
      return Buffer.concat([data.subarray(0, start), data.subarray(end + 1)]);
    }
    // Hold back only a tail that could be the beginning of the mark.
    for (let size = Math.min(this.mark.length - 1, data.length); size > 0; size -= 1) {
      if (data.subarray(data.length - size).equals(this.mark.subarray(0, size))) {
        return this.hold(data, data.length - size);
      }
    }
    this.pending = Buffer.alloc(0);
    return data;
  }

  /** Bytes still held back when the stream ends without a mark. */
  flush(): Buffer {
    const rest = this.pending;
    this.pending = Buffer.alloc(0);
    return rest;
  }

  private hold(data: Buffer, from: number): Buffer {
    this.pending = data.subarray(from);
    return data.subarray(0, from);
  }
}
