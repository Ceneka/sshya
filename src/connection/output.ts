import fs from 'fs';
import chalk from '../lib/color';
import { formatBytes } from '../helpers/capture';
import {
  OutputReadError,
  readOutput,
  resolveOutputFile,
} from '../helpers/outputReader';
import {
  clearOutputs,
  getSpillTtlSeconds,
  listOutputs,
  type SpillStreamKind,
} from '../helpers/spill';
import { failCommand, jsonEnabled, printJson } from '../output';

export interface OutputCommandOptions {
  stream?: string;
  offset?: string;
  limit?: string;
  tail?: string;
  grep?: string;
  context?: string;
  json?: boolean;
}

const formatAge = (seconds: number): string => {
  if (seconds < 60) {
    return `${seconds}s`;
  }
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)}m`;
  }
  if (seconds < 86400) {
    return `${Math.floor(seconds / 3600)}h`;
  }
  return `${Math.floor(seconds / 86400)}d`;
};

const parseIntegerFlag = (
  value: string | undefined,
  flag: string,
  json: boolean,
  min: number,
): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    failCommand(`Invalid ${flag} value "${value}".`, 'invalid_input', json, {
      hint: `${flag} expects an integer >= ${min}.`,
    });
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    failCommand(`Invalid ${flag} value "${value}".`, 'invalid_input', json, {
      hint: `${flag} expects an integer >= ${min}.`,
    });
  }
  return parsed;
};

const writeRawFile = async (filePath: string): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    const input = fs.createReadStream(filePath);
    input.on('error', reject);
    input.on('data', (chunk: Buffer | string) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (!process.stdout.write(buffer)) {
        input.pause();
        process.stdout.once('drain', () => input.resume());
      }
    });
    input.on('end', () => resolve());
  });
};

const printList = (json: boolean): void => {
  const outputs = listOutputs();
  if (json) {
    printJson(outputs);
    return;
  }
  if (outputs.length === 0) {
    console.log(chalk.grey(`No saved outputs. Truncated runs are kept here until they expire after ${getSpillTtlSeconds()}s.`));
    return;
  }
  for (const entry of outputs) {
    const size = `stdout ${formatBytes(entry.stdoutBytes)} / ${entry.stdoutLines}L, stderr ${formatBytes(entry.stderrBytes)} / ${entry.stderrLines}L`;
    console.log(`${chalk.bold(entry.id)}  ${chalk.grey(formatAge(entry.ageSeconds).padStart(3))}  ${entry.alias}  ${chalk.grey(size)}${entry.spillTruncated ? chalk.yellow(' (capped)') : ''}`);
  }
  console.log(chalk.grey(`\n${outputs.length} saved output(s). Read one with "sshya output <id>", clear with "sshya output clear".`));
};

/**
 * `sshya output [id]` / `sshya output list` / `sshya output clear`.
 * Reuses the same line reader as the MCP `read_output` tool.
 */
export const outputCommand = async (
  id: string | undefined,
  options: OutputCommandOptions = {},
): Promise<void> => {
  const json = jsonEnabled(options.json);
  const action = id?.toLowerCase();

  if (!id || action === 'list' || action === 'ls') {
    printList(json);
    return;
  }
  if (action === 'clear') {
    const removed = clearOutputs();
    if (json) {
      printJson({ ok: true, removed });
    } else {
      console.log(chalk.green(`Cleared ${removed} saved output(s).`));
    }
    return;
  }

  let stream: SpillStreamKind = 'stdout';
  if (options.stream !== undefined) {
    const value = options.stream.trim().toLowerCase();
    if (value !== 'stdout' && value !== 'stderr') {
      failCommand(`Invalid --stream value "${options.stream}".`, 'invalid_input', json, {
        hint: 'Use --stream stdout or --stream stderr.',
      });
    }
    stream = value === 'stderr' ? 'stderr' : 'stdout';
  }

  const offset = parseIntegerFlag(options.offset, '--offset', json, 1);
  const limit = parseIntegerFlag(options.limit, '--limit', json, 1);
  const tail = parseIntegerFlag(options.tail, '--tail', json, 1);
  const context = parseIntegerFlag(options.context, '--context', json, 0);
  const grep = options.grep;
  const hasSlicing = offset !== undefined
    || limit !== undefined
    || tail !== undefined
    || context !== undefined
    || grep !== undefined;

  if (!hasSlicing && !json) {
    try {
      const resolved = resolveOutputFile(id, stream);
      await writeRawFile(resolved.path);
    } catch (error) {
      if (error instanceof OutputReadError) {
        failCommand(error.message, error.errorKind, json, { hint: error.hint });
      }
      throw error;
    }
    return;
  }

  try {
    const result = await readOutput(id, {
      stream,
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(tail !== undefined ? { tail } : {}),
      ...(grep !== undefined ? { grep } : {}),
      ...(context !== undefined ? { context } : {}),
    });
    if (json) {
      printJson(result);
    } else {
      if (result.content.length > 0) {
        process.stdout.write(result.content.endsWith('\n') ? result.content : `${result.content}\n`);
      }
      if (result.hint) {
        console.error(chalk.grey(`Hint: ${result.hint}`));
      }
    }
  } catch (error) {
    if (error instanceof OutputReadError) {
      failCommand(error.message, error.errorKind, json, { hint: error.hint });
    }
    throw error;
  }
};
