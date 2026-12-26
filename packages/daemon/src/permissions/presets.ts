import type { PermissionEffect, PermissionPreset, PermissionRule } from '@tillr/shared';

export interface PresetDefinition {
  rules: PermissionRule[];
  defaultEffect: PermissionEffect;
}

const READ_TOOLS = ['Read', 'Glob', 'Grep', 'LS', 'NotebookRead'];
const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

const secretRules: PermissionRule[] = [
  { effect: 'deny', path: '**/.env*', reason: 'Secret files are denied by policy.' },
  { effect: 'deny', path: '~/.ssh', reason: 'SSH credentials are denied by policy.' },
  { effect: 'deny', path: '~/.ssh/**', reason: 'SSH credentials are denied by policy.' },
  { effect: 'deny', path: '~/.aws', reason: 'AWS credentials are denied by policy.' },
  { effect: 'deny', path: '~/.aws/**', reason: 'AWS credentials are denied by policy.' },
  { effect: 'deny', path: '~/.gnupg', reason: 'GnuPG credentials are denied by policy.' },
  { effect: 'deny', path: '~/.gnupg/**', reason: 'GnuPG credentials are denied by policy.' },
  { effect: 'deny', command: '*~/.ssh*', reason: 'SSH credentials are denied by policy.' },
  { effect: 'deny', command: '*~/.aws*', reason: 'AWS credentials are denied by policy.' },
  { effect: 'deny', command: '*~/.gnupg*', reason: 'GnuPG credentials are denied by policy.' },
  { effect: 'deny', path: '**/*.pem', reason: 'Private key files are denied by policy.' },
  { effect: 'deny', path: '**/id_*', reason: 'SSH identity files are denied by policy.' },
];

export const DESTRUCTIVE_COMMANDS: readonly string[] = [
  'rm -rf*',
  'sudo*',
  'git push --force*',
  'git reset --hard*',
  'chmod -R*',
  'dd*',
  'mkfs*',
];

const readRules = (): PermissionRule[] => [
  ...READ_TOOLS.map((tool) => ({ effect: 'allow' as const, tool, reason: 'Read operations are allowed.' })),
  // Claude's ToolSearch only loads tool schemas; calling a loaded tool is still evaluated on its own.
  { effect: 'allow', tool: 'ToolSearch', reason: 'Loading tool definitions is allowed.' },
];

function standardRules(): PermissionRule[] {
  const workspaceWrites: PermissionRule[] = [];
  for (const tool of WRITE_TOOLS) {
    workspaceWrites.push(
      {
        effect: 'allow',
        tool,
        path: '${workspace}',
        reason: 'Writes inside the workspace are allowed.',
      },
      {
        effect: 'allow',
        tool,
        path: '${workspace}/**',
        reason: 'Writes inside the workspace are allowed.',
      },
    );
  }
  const networkTools: PermissionRule[] = ['WebFetch', 'WebSearch'].map((tool) => ({
    effect: 'ask',
    tool,
    reason: 'Network access requires approval.',
  }));
  const networkCommands = ['curl*', 'wget*', 'ssh*', 'scp*', 'rsync*', 'git push*'];
  return [
    ...secretRules,
    ...readRules(),
    ...workspaceWrites,
    ...networkTools,
    ...networkCommands.map((command) => ({
      effect: 'ask' as const,
      command,
      reason: 'Network access requires approval.',
    })),
    ...DESTRUCTIVE_COMMANDS.map((command) => ({
      effect: 'ask' as const,
      command,
      reason: 'Potentially destructive commands require approval.',
    })),
  ];
}

export function presetFor(preset: PermissionPreset): PresetDefinition {
  switch (preset) {
    case 'strict':
      return { rules: [...secretRules, ...readRules()], defaultEffect: 'ask' };
    case 'bypass':
      return { rules: [...secretRules], defaultEffect: 'allow' };
    case 'standard':
      return { rules: standardRules(), defaultEffect: 'ask' };
  }
}
