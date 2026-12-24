import fs from 'fs';
import os from 'os';
import path from 'path';
// Inlined by the bundler, so the published package, compiled binaries, and
// source runs always carry the skill that matches their own version.
import skillText from '../../skills/sshya/SKILL.md' with { type: 'text' };

export const SKILL_TEXT: string = skillText;

/**
 * - `claude`: `.claude/skills`, read by Claude Code (and OpenCode).
 * - `agents`: `.agents/skills`, the shared folder read by Codex, OpenCode, and others.
 */
export const SKILL_AGENTS = ['claude', 'agents'] as const;
export type SkillAgent = typeof SKILL_AGENTS[number];

export type SkillState = 'missing' | 'current' | 'outdated';

export interface SkillTarget {
  agent: SkillAgent | 'custom';
  /** Absolute path of the installed SKILL.md. */
  path: string;
}

export interface SkillInstallResult extends SkillTarget {
  status: 'installed' | 'updated' | 'unchanged';
  /** Copy of the replaced file, when its content was different. */
  backup?: string;
}

export interface SkillLocationOptions {
  /** Install below this project folder instead of the user's home. */
  projectDir?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

const skillFile = (skillsDir: string): string => path.join(skillsDir, 'sshya', 'SKILL.md');

const claudeHome = (home: string, env: NodeJS.ProcessEnv): string =>
  env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude');

export const skillTarget = (agent: SkillAgent, options: SkillLocationOptions = {}): SkillTarget => {
  const { projectDir, home = os.homedir(), env = process.env } = options;
  const base = agent === 'claude'
    ? (projectDir ? path.join(projectDir, '.claude') : claudeHome(home, env))
    : path.join(projectDir ?? home, '.agents');
  return { agent, path: skillFile(path.join(path.resolve(base), 'skills')) };
};

export const customSkillTarget = (skillsDir: string): SkillTarget => ({
  agent: 'custom',
  path: skillFile(path.resolve(skillsDir)),
});

/** Agents that look installed for this user; both when nothing is recognized. */
export const detectSkillAgents = (options: SkillLocationOptions = {}): SkillAgent[] => {
  const { home = os.homedir(), env = process.env } = options;
  const found: SkillAgent[] = [];
  if (fs.existsSync(claudeHome(home, env))) {
    found.push('claude');
  }
  if (['.agents', '.codex'].some(dir => fs.existsSync(path.join(home, dir)))) {
    found.push('agents');
  }
  return found.length > 0 ? found : [...SKILL_AGENTS];
};

const readInstalled = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
};

export const skillState = (target: SkillTarget): SkillState => {
  const installed = readInstalled(target.path);
  if (installed === undefined) {
    return 'missing';
  }
  return installed === SKILL_TEXT ? 'current' : 'outdated';
};

/** Whether the skill exists in any user-level folder; never throws. */
export const hasInstalledSkill = (): boolean =>
  SKILL_AGENTS.some(agent => fs.existsSync(skillTarget(agent).path));

/**
 * Idempotent install. A file with other content may be an older release or a
 * local edit, and nothing tells them apart, so it is kept as `SKILL.md.bak`.
 * The rename replaces a symlinked SKILL.md instead of writing through it.
 */
export const installSkill = (target: SkillTarget): SkillInstallResult => {
  const previous = readInstalled(target.path);
  if (previous === SKILL_TEXT) {
    return { ...target, status: 'unchanged' };
  }
  fs.mkdirSync(path.dirname(target.path), { recursive: true });
  const backup = previous === undefined ? undefined : `${target.path}.bak`;
  if (backup !== undefined) {
    fs.writeFileSync(backup, previous!);
  }
  const temp = `${target.path}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(temp, SKILL_TEXT);
    fs.renameSync(temp, target.path);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
  return backup === undefined
    ? { ...target, status: 'installed' }
    : { ...target, status: 'updated', backup };
};
