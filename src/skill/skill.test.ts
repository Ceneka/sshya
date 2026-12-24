import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const repoRoot = path.resolve(import.meta.dir, '../..');
const source = fs.readFileSync(path.join(repoRoot, 'skills/sshya/SKILL.md'), 'utf8');

let home: string;
let project: string;

const claudeFile = (base: string) => path.join(base, '.claude/skills/sshya/SKILL.md');
const agentsFile = (base: string) => path.join(base, '.agents/skills/sshya/SKILL.md');

const runCli = (args: string[], extra: Record<string, string> = {}) => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.SSHYA_JSON;
  delete env.CLAUDE_CONFIG_DIR;
  return spawnSync(process.execPath, [path.join(repoRoot, 'index.ts'), 'skill', ...args], {
    cwd: project,
    env: { ...env, HOME: home, USERPROFILE: home, SSHYA_DB: path.join(home, 'sshm.json'), ...extra },
    encoding: 'utf8',
  });
};

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshya-skill-home-')));
  project = path.join(home, 'project');
  fs.mkdirSync(project);
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('sshya skill', () => {
  test('show prints the skill verbatim', () => {
    const result = runCli(['show']);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(source);
  });

  test('installs only for detected agents', () => {
    fs.mkdirSync(path.join(home, '.claude'));
    const result = runCli(['install', '--json']);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      results: [{ agent: 'claude', path: claudeFile(home), status: 'installed' }],
    });
    expect(fs.readFileSync(claudeFile(home), 'utf8')).toBe(source);
    expect(fs.existsSync(agentsFile(home))).toBe(false);
  });

  test('detects Codex and falls back to both folders when nothing is found', () => {
    fs.mkdirSync(path.join(home, '.codex'));
    expect(runCli(['install']).status).toBe(0);
    expect(fs.existsSync(agentsFile(home))).toBe(true);
    expect(fs.existsSync(claudeFile(home))).toBe(false);

    fs.rmSync(path.join(home, '.codex'), { recursive: true });
    fs.rmSync(path.join(home, '.agents'), { recursive: true });
    expect(runCli(['install']).status).toBe(0);
    expect(fs.existsSync(agentsFile(home))).toBe(true);
    expect(fs.existsSync(claudeFile(home))).toBe(true);
  });

  test('is idempotent, and refreshes a different file keeping a backup', () => {
    runCli(['install', '--agent', 'claude']);
    const again = JSON.parse(runCli(['install', '--agent', 'claude', '--json']).stdout);
    expect(again.results[0].status).toBe('unchanged');
    expect(fs.existsSync(`${claudeFile(home)}.bak`)).toBe(false);

    fs.writeFileSync(claudeFile(home), 'my edits');
    const states = JSON.parse(runCli(['--json']).stdout).targets.map((t: { state: string }) => t.state);
    expect(states).toEqual(['outdated', 'missing']);

    const updated = JSON.parse(runCli(['install', '--agent', 'claude', '--json']).stdout);
    expect(updated.results[0]).toMatchObject({ status: 'updated', backup: `${claudeFile(home)}.bak` });
    expect(fs.readFileSync(`${claudeFile(home)}.bak`, 'utf8')).toBe('my edits');
    expect(fs.readFileSync(claudeFile(home), 'utf8')).toBe(source);
  });

  test('replaces a symlinked SKILL.md without touching its target', () => {
    const original = path.join(home, 'original.md');
    fs.writeFileSync(original, 'original');
    fs.mkdirSync(path.dirname(claudeFile(home)), { recursive: true });
    fs.symlinkSync(original, claudeFile(home));
    expect(runCli(['install', '--agent', 'claude']).status).toBe(0);
    expect(fs.readFileSync(original, 'utf8')).toBe('original');
    expect(fs.readFileSync(claudeFile(home), 'utf8')).toBe(source);
  });

  test('honors --project, --dir, and CLAUDE_CONFIG_DIR', () => {
    expect(runCli(['install', '--project', '--agent', 'all']).status).toBe(0);
    expect(fs.existsSync(claudeFile(project))).toBe(true);
    expect(fs.existsSync(agentsFile(project))).toBe(true);

    expect(runCli(['install', '--dir', '~/custom']).status).toBe(0);
    expect(fs.existsSync(path.join(home, 'custom/sshya/SKILL.md'))).toBe(true);

    const config = path.join(home, 'claude-config');
    expect(runCli(['install', '--agent', 'claude'], { CLAUDE_CONFIG_DIR: config }).status).toBe(0);
    expect(fs.existsSync(path.join(config, 'skills/sshya/SKILL.md'))).toBe(true);
    expect(fs.existsSync(claudeFile(home))).toBe(false);
  });

  test('reports bad input and write failures as JSON', () => {
    const conflict = runCli(['install', '--dir', 'x', '--project', '--json']);
    expect(conflict.status).toBe(1);
    expect(JSON.parse(conflict.stdout)).toMatchObject({ ok: false, errorKind: 'invalid_input' });

    const badAgent = runCli(['install', '--agent', 'nope', '--json']);
    expect(badAgent.status).toBe(1);
    expect(JSON.parse(badAgent.stdout)).toMatchObject({ ok: false, errorKind: 'usage' });

    fs.writeFileSync(path.join(home, 'file'), '');
    const blocked = runCli(['install', '--dir', '~/file', '--json']);
    expect(blocked.status).toBe(1);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ ok: false, errorKind: 'io_error' });
  });
});
