/** The native agent's `skill` tool: names and descriptions up front, skill files read only on call. */
import { constants as fsc } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discoverSharedSkills, truncateSummary, type SkillEntry } from '../sharedSkills.js';
import type { ToolExecutor } from './agentLoop.js';
import { MAX_READ_BYTES, type ToolResult } from './fsTools.js';
import type { PermissionHost } from './permissionGate.js';

export const MAX_SKILL_DESCRIPTION_CHARS = 4000;

const fail = (output: string): ToolResult => ({ output, isError: true });

function describe(skills: SkillEntry[]): string {
  let text =
    'Load a skill: instructions for a specific kind of task. Call it before starting a task one of these covers. ' +
    'Use "file" to read another file of the same skill.\nAvailable skills:';
  for (const [i, skill] of skills.entries()) {
    const line = `\n- ${skill.name}${skill.description ? `: ${truncateSummary(skill.description)}` : ''}`;
    if (text.length + line.length > MAX_SKILL_DESCRIPTION_CHARS) {
      return `${text}\n(${skills.length - i} more not listed)`;
    }
    text += line;
  }
  return text;
}

async function readSkillFile(
  skill: SkillEntry,
  file: string,
  isDenied: (abs: string) => boolean,
): Promise<ToolResult> {
  if (path.isAbsolute(file)) return fail('file must be a path relative to the skill directory');
  const root = await fs.realpath(skill.path);
  const target = await fs.realpath(path.resolve(root, file));
  const rel = path.relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return fail(`${file} is outside the skill directory`);
  }
  if (isDenied(target)) return fail('Permission denied: reading this file is denied by policy');
  // Checked before opening so that a FIFO or device is never opened.
  const stat = await fs.stat(target);
  if (!stat.isFile()) return fail(`${file} is not a regular file`);
  if (stat.size > MAX_READ_BYTES) return fail(`${file} is larger than ${MAX_READ_BYTES} bytes`);
  const content = await fs.readFile(target, { encoding: 'utf8', flag: fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) });
  return { output: `Skill directory: ${root}\nFile: ${rel}\n\n${content}`, isError: false };
}

/** Undefined when no shared skill is meant for the native agent. */
export function skillToolExecutor(
  host: PermissionHost,
  sessionId: string,
  homeDir: string = os.homedir(),
  disabled: readonly string[] = [],
): ToolExecutor | undefined {
  const skills = discoverSharedSkills(homeDir).filter((s) => s.engines.includes('native') && !disabled.includes(s.name));
  if (skills.length === 0) return undefined;
  const spec = {
    name: 'skill',
    description: describe(skills),
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        file: { type: 'string', description: 'Path relative to the skill directory (default SKILL.md)' },
      },
      required: ['name'],
    },
  };
  return {
    specs: () => [spec],
    async call(_name, rawArgs) {
      const args = (rawArgs ?? {}) as { name?: unknown; file?: unknown };
      const skill = skills.find((s) => s.name === args.name);
      if (!skill) {
        return fail(`Unknown skill: ${String(args.name)}. Available: ${skills.map((s) => s.name).join(', ')}`);
      }
      const file = typeof args.file === 'string' && args.file ? args.file : 'SKILL.md';
      try {
        return await readSkillFile(
          skill,
          file,
          (abs) => host.checkPolicy(sessionId, 'Read', { file_path: abs }) === 'deny',
        );
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  };
}
