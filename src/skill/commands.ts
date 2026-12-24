import { expandHomePath } from '../dbPath';
import chalk from '../lib/color';
import { errorMessage, failCommand, jsonEnabled, printJson } from '../output';
import {
  customSkillTarget,
  detectSkillAgents,
  installSkill,
  SKILL_AGENTS,
  SKILL_TEXT,
  skillState,
  skillTarget,
  type SkillAgent,
  type SkillInstallResult,
  type SkillTarget,
} from './install';

export interface SkillInstallOptions {
  agent?: SkillAgent | 'all';
  project?: boolean;
  dir?: string;
  json?: boolean;
}

const resolveTargets = (options: SkillInstallOptions): SkillTarget[] => {
  if (options.dir !== undefined) {
    return [customSkillTarget(expandHomePath(options.dir) ?? options.dir)];
  }
  const agents: readonly SkillAgent[] = options.agent === undefined
    ? detectSkillAgents()
    : options.agent === 'all' ? SKILL_AGENTS : [options.agent];
  const location = options.project ? { projectDir: process.cwd() } : {};
  return agents.map(agent => skillTarget(agent, location));
};

/** `sshya skill install`: write the bundled Agent Skill where agents look for it. */
export function skillInstallCommand(options: SkillInstallOptions): void {
  const json = jsonEnabled(options.json);
  if (options.dir !== undefined && (options.agent !== undefined || options.project)) {
    failCommand('--dir cannot be combined with --agent or --project.', 'invalid_input', json);
  }
  if (options.dir !== undefined && !options.dir.trim()) {
    failCommand('--dir needs a skills folder.', 'invalid_input', json);
  }

  const results: SkillInstallResult[] = [];
  for (const target of resolveTargets(options)) {
    try {
      results.push(installSkill(target));
    } catch (err) {
      failCommand(`Could not write ${target.path}: ${errorMessage(err)}`, 'io_error', json, {
        hint: 'Check the folder permissions, or choose another skills folder with --dir.',
      });
    }
  }

  if (json) {
    printJson({ ok: true, results });
    return;
  }
  for (const result of results) {
    console.log(`${chalk.green(result.status)} ${result.path}`);
    if (result.backup) {
      console.log(chalk.grey(`  previous version saved as ${result.backup}`));
    }
  }
  if (results.some(result => result.status !== 'unchanged')) {
    console.log(chalk.grey('Start a new agent session if the skill does not show up.'));
  }
}

/** `sshya skill`: where the skill is installed and whether it matches this version. */
export function skillStatusCommand(options: { json?: boolean }): void {
  const json = jsonEnabled(options.json);
  const targets = SKILL_AGENTS.map(agent => {
    const target = skillTarget(agent);
    try {
      return { ...target, state: skillState(target) };
    } catch (err) {
      return failCommand(`Could not read ${target.path}: ${errorMessage(err)}`, 'io_error', json);
    }
  });
  if (json) {
    printJson({ ok: true, targets });
    return;
  }
  for (const target of targets) {
    const color = target.state === 'current' ? chalk.green : chalk.yellow;
    console.log(`${color(target.state)} ${target.path}`);
  }
  if (targets.every(target => target.state === 'missing') || targets.some(target => target.state === 'outdated')) {
    console.log(chalk.grey('Run `sshya skill install` to install or refresh it.'));
  }
}

/** `sshya skill show`: print the skill, so an agent can read it without installing. */
export function skillShowCommand(): void {
  process.stdout.write(SKILL_TEXT);
}
