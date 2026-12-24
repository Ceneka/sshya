import { spawnSync } from 'child_process';
import chalk from '../lib/color';
import { jsonEnabled, printJson } from '../output';
import { hasInstalledSkill } from '../skill/install';
import { CURRENT_VERSION, isNewer, refreshUpdateCheck } from './check';
import { detectInstallMethod, resolveRealEntryPath } from './install';

/**
 * `sshya upgrade [--check] [--yes] [--json]`.
 *
 * Explicit, manual update helper. Unlike the automatic notices it is not
 * disabled by `SSHYA_UPDATE_CHECK=0` / `CI` / running from source: the user
 * asked for it.
 */

export interface UpgradeOptions {
  check?: boolean;
  yes?: boolean;
  json?: boolean;
  /** Test hooks (CLI passes only check/yes/json). */
  fetchImpl?: typeof fetch;
  entryPath?: string | null;
  version?: string;
  url?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  spawnImpl?: typeof spawnSync;
}

const UPDATE_CHECK_FAILED_HINT = 'Check your network connection or try again later.';


export async function upgradeCommand(options: UpgradeOptions = {}): Promise<void> {
  const json = jsonEnabled(options.json);
  const current = options.version ?? CURRENT_VERSION;
  const entryPath = 'entryPath' in options ? options.entryPath : process.argv[1];
  const install = detectInstallMethod(resolveRealEntryPath(entryPath));
  const env = options.env ?? process.env;

  const result = await refreshUpdateCheck({
    version: current,
    env,
    ...(options.url !== undefined ? { url: options.url } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  }).catch((err: unknown) => ({
    ok: false as const,
    error: err instanceof Error ? err.message : String(err),
    state: {},
  }));

  if (!result.ok) {
    if (json) {
      printJson({
        ok: false,
        error: result.error,
        errorKind: 'update_check_failed',
        hint: UPDATE_CHECK_FAILED_HINT,
      });
    } else {
      console.error(chalk.red(`Could not check for sshya updates: ${result.error}`));
      console.error(chalk.grey(`Hint: ${UPDATE_CHECK_FAILED_HINT}`));
    }
    process.exitCode = 1;
    return;
  }

  const latest = result.latest;
  const updateAvailable = isNewer(latest, current);

  if (json) {
    printJson({
      ok: true,
      current,
      latest,
      updateAvailable,
      installMethod: install.method,
      command: install.command,
    });
    return;
  }

  if (!updateAvailable) {
    console.log(chalk.green(`sshya ${current} is up to date (latest: ${latest}).`));
    return;
  }

  console.log(chalk.yellow(`sshya ${latest} is available (you have ${current}).`));
  console.log(chalk.grey(`Install method: ${install.method}`));
  console.log(chalk.grey(`Update: ${install.command}`));

  if (!install.autoUpdateArgv) {
    console.log(chalk.grey(install.advice));
    return;
  }

  if (options.check || !options.yes) {
    console.log(chalk.grey('Run `sshya upgrade --yes` to update now.'));
    return;
  }

  const argv = install.autoUpdateArgv;
  console.log(chalk.grey(`Running: ${argv.join(' ')}`));
  // npm/pnpm/yarn are .cmd shims on Windows, and Node refuses to spawn .cmd
  // files without a shell. The argv is fixed (no user input), so a shell is safe.
  const spawned = process.platform === 'win32'
    ? (options.spawnImpl ?? spawnSync)(argv.join(' '), [], { stdio: 'inherit', shell: true })
    : (options.spawnImpl ?? spawnSync)(argv[0]!, argv.slice(1), { stdio: 'inherit' });
  if (spawned.error) {
    console.error(chalk.red(`Failed to run ${argv.join(' ')}: ${spawned.error.message}`));
    process.exitCode = 1;
    return;
  }
  process.exitCode = spawned.status ?? 1;
  if (spawned.status === 0 && hasInstalledSkill()) {
    // This process still carries the old skill; only the new version can refresh it.
    console.log(chalk.grey('Run `sshya skill install` to refresh the installed agent skill.'));
  }
}
