import { spawn } from 'child_process';
import fs from 'fs';
import chalk from '../lib/color';
import { jsonEnabled } from '../output';
import {
  CURRENT_VERSION,
  isNewer,
  isUpdateCheckDisabled,
  readUpdateCheck,
  refreshUpdateCheck,
  updateAttemptDue,
  updateRefreshDue,
  updateUpdateCheck,
  type UpdateCheckState,
} from './check';
import { detectInstallMethod, formatCliUpdateLine, resolveRealEntryPath } from './install';

/**
 * Non-intrusive CLI update notice plus the detached `__update-check` refresh.
 *
 * `index.ts` calls `notifyUpdateForCli()` from its postAction hook only after a
 * cheap non-TTY / JSON / env gate, and this module is dynamically imported so
 * agent and piped runs never load it or touch `update-check.json`.
 */

export const UPDATE_CHECK_COMMAND = '__update-check';

/** Commands that must not print an extra line (streams, raw stdout, long-lived sessions). */
export const CLI_UPDATE_SKIP_COMMANDS: ReadonlySet<string> = new Set([
  'run',
  'exec',
  'connect',
  'ssh',
  'go',
  's',
  'fzf',
  'print',
  'mcp',
  '__sync',
  '__update-check',
  'export',
  'output',
  'upgrade',
  'self-update',
  'doctor',
]);

export interface CliNoticeGateInput {
  state: UpdateCheckState;
  current: string;
  now: number;
  stderrTTY: boolean;
  stdoutTTY?: boolean;
  json: boolean;
  disabled: boolean;
}

const isHumanTty = (input: { stderrTTY: boolean; stdoutTTY?: boolean }): boolean =>
  input.stderrTTY && input.stdoutTTY !== false;

/** True when the CLI should print the dim one-line update notice now. */
export const shouldShowCliNotice = (input: CliNoticeGateInput): boolean => {
  if (input.disabled || input.json || !isHumanTty(input)) {
    return false;
  }
  const latest = input.state.latest;
  if (!latest || !isNewer(latest, input.current)) {
    return false;
  }
  if (
    input.state.cliNotifiedVersion === latest
    && input.state.cliNotifiedAt !== undefined
    && input.now - input.state.cliNotifiedAt < 24 * 60 * 60 * 1000
  ) {
    return false;
  }
  return true;
};

/** True when the CLI should spawn a detached cache refresh. */
export const shouldRequestCliRefresh = (input: CliNoticeGateInput): boolean => {
  if (input.disabled || input.json || !isHumanTty(input)) {
    return false;
  }
  return updateRefreshDue(input.state, input.now) && updateAttemptDue(input.state, input.now);
};

export interface SpawnBackgroundUpdateOptions {
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
  exists?: (file: string) => boolean;
}

/** Mirrors `src/link/background.ts` spawn rules for the hidden update-check child. */
export const isCompiledBunEntry = (entryPath: string): boolean =>
  entryPath.includes('/$bunfs/') || !/\.(?:[cm]?[jt]sx?)$/i.test(entryPath);

export const spawnBackgroundUpdateCheck = (
  entryPath: string,
  options: SpawnBackgroundUpdateOptions = {},
): boolean => {
  try {
    if (!entryPath) {
      return false;
    }
    const compiled = isCompiledBunEntry(entryPath);
    if (!compiled && !(options.exists ?? fs.existsSync)(entryPath)) {
      return false;
    }
    const args = compiled ? [UPDATE_CHECK_COMMAND] : [entryPath, UPDATE_CHECK_COMMAND];
    const child = (options.spawnImpl ?? spawn)(options.execPath ?? process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      env: options.env ?? process.env,
    });
    // A detached child that cannot start (ENOENT, EACCES) must not crash the
    // parent; the recorded attempt throttles the next spawn for an hour.
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
};

export interface NotifyUpdateForCliOptions {
  commandName?: string;
  entryPath?: string | null;
  env?: NodeJS.ProcessEnv;
  now?: number;
  version?: string;
  json?: boolean;
  stderrTTY?: boolean;
  stdoutTTY?: boolean;
  writeStderr?: (text: string) => void;
  spawnImpl?: typeof spawn;
  exists?: (file: string) => boolean;
  execPath?: string;
}

/** postAction hook body for human CLI runs. Never throws, never changes exit codes. */
export const notifyUpdateForCli = async (options: NotifyUpdateForCliOptions = {}): Promise<void> => {
  try {
    if (options.commandName && CLI_UPDATE_SKIP_COMMANDS.has(options.commandName)) {
      return;
    }
    const env = options.env ?? process.env;
    const entryPath = 'entryPath' in options ? options.entryPath : process.argv[1];
    if (isUpdateCheckDisabled({ env, entryPath })) {
      return;
    }
    const now = options.now ?? Date.now();
    const json = options.json ?? jsonEnabled();
    const stderrTTY = options.stderrTTY ?? process.stderr.isTTY === true;
    const stdoutTTY = options.stdoutTTY ?? process.stdout.isTTY === true;
    const current = options.version ?? CURRENT_VERSION;
    const state = readUpdateCheck();
    const gate = {
      state,
      current,
      now,
      stderrTTY,
      stdoutTTY,
      json,
      disabled: false,
    };

    if (entryPath && shouldRequestCliRefresh(gate)) {
      // Record the attempt before spawning so a missing/broken entry does not
      // spawn a child on every command.
      updateUpdateCheck({ lastAttemptAt: now });
      spawnBackgroundUpdateCheck(entryPath, {
        env,
        ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
        ...(options.exists ? { exists: options.exists } : {}),
        ...(options.execPath ? { execPath: options.execPath } : {}),
      });
    }

    if (shouldShowCliNotice(gate)) {
      const latest = state.latest!;
      const install = detectInstallMethod(resolveRealEntryPath(entryPath));
      const line = formatCliUpdateLine(current, latest, install);
      const write = options.writeStderr ?? ((text: string) => {
        process.stderr.write(text);
      });
      write(`${chalk.dim(line)}\n`);
      // Mark only after the line was written; per-version 24 h throttle.
      updateUpdateCheck({ cliNotifiedAt: now, cliNotifiedVersion: latest });
    }
  } catch {
    // Best effort: a cache or spawn failure must never affect the command.
  }
};

/** Hidden `__update-check` child: one fetch + cache write, no output. */
export const backgroundUpdateCheckCommand = async (): Promise<void> => {
  try {
    await refreshUpdateCheck();
  } catch {
    // The child prints nothing and exits quietly.
  }
};
