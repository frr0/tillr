import type { AgentType } from '@tillr/shared';
import registry from '../../shared/src/commands.json';

export interface QuickCommand {
  id: string;
  label: string;
  command: string;
  description: string;
  group: 'Session & Status' | 'Workflows & Agents';
  mode: 'send' | 'insert';
}

export const QUICK_COMMANDS: Record<AgentType, QuickCommand[]> = {
  claude: [
    {
      id: 'compact',
      label: '/compact',
      command: '/compact',
      description: 'Compact conversation to free context window',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'context',
      label: '/context',
      command: '/context',
      description: 'Inspect current context window usage',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'usage',
      label: '/usage',
      command: '/usage',
      description: 'Show plan usage and rate limits',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'cost',
      label: '/cost',
      command: '/cost',
      description: 'Show token usage and session cost',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'permissions',
      label: '/permissions',
      command: '/permissions',
      description: 'View or update tool permissions',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'status',
      label: '/status',
      command: '/status',
      description: 'Show session, model, and account status',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'btw',
      label: '/btw',
      command: '/btw ',
      description: 'Ask a quick side question without derailing',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'plan',
      label: '/plan',
      command: '/plan ',
      description: 'Plan a complex task step-by-step',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'review',
      label: '/review',
      command: '/review ',
      description: 'Review current diff or pull request',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'team-lead',
      label: '/team-lead',
      command: '/team-lead ',
      description: 'Orchestrate multi-model tasks with subagents',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'artifact',
      label: '/artifact',
      command: '/artifact ',
      description: 'Create or update a structured artifact',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'subagent',
      label: 'Subagent',
      command: 'Use a subagent to ',
      description: 'Delegate an isolated task to a subagent',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
  ],
  agy: [
    {
      id: 'compact',
      label: '/compact',
      command: '/compact',
      description: 'Compact conversation to free context window',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'usage',
      label: '/usage',
      command: '/usage',
      description: 'Show account usage and quota',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'context',
      label: '/context',
      command: '/context',
      description: 'Inspect current context usage',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'permissions',
      label: '/permissions',
      command: '/permissions',
      description: 'View or update tool permissions',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'btw',
      label: '/btw',
      command: '/btw ',
      description: 'Ask a quick side question',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'plan',
      label: '/plan',
      command: '/plan ',
      description: 'Step-by-step planning before execution',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'artifact',
      label: '/artifact',
      command: '/artifact ',
      description: 'Create or update a structured artifact',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'boost',
      label: '/boost',
      command: '/boost ',
      description: 'Deep thinking, strategic plan, and rigorous verification',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'teamwork',
      label: '/teamwork',
      command: '/teamwork ',
      description: 'Delegate across a team of autonomous agents',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'grill-me',
      label: '/grill-me',
      command: '/grill-me ',
      description: 'Interactive interview to resolve design decisions',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'goal',
      label: '/goal',
      command: '/goal ',
      description: 'Autonomous long-running goal loop',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'learn',
      label: '/learn',
      command: '/learn ',
      description: 'Persist a setup or correction for future tasks',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'schedule',
      label: '/schedule',
      command: '/schedule ',
      description: 'Set a one-shot timer or recurring schedule',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'subagent',
      label: 'Subagent',
      command: 'Use a subagent to ',
      description: 'Delegate an isolated task to a subagent',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
  ],
  // OpenCode runs headless per turn: no interactive slash commands are known to work.
  opencode: [],
  // Codex runs headless per turn: no interactive slash commands are known to work.
  codex: [],
  copilot: [],
  // Kimi runs over ACP: no interactive slash commands are known to work.
  kimi: [],
  // Grok runs over ACP: no interactive slash commands are known to work.
  grok: [],
  // Mistral Vibe runs over ACP: no interactive slash commands are known to work.
  mistral: [],
  native: [],
};

/**
 * tillr actions the mobile app handles. Name and description come from the shared registry
 * (`packages/shared/src/commands.json`); ChatScreen maps each action to a handler.
 */
export const TILLR_ACTIONS = [
  'model',
  'sub',
  'handoff',
  'handoff-note',
  'copy',
  'chats',
  'options',
  'extensions',
  'new',
  'new-in',
  'help',
  'cancel',
  'system',
  'quota',
  'settings',
  'queue',
  'resume',
  'rewind',
] as const;

export type TillrAction = (typeof TILLR_ACTIONS)[number];

interface RegistryCommand {
  name: string;
  description: string;
  clients: string[];
  /** Alias left out of every listing; only its exact name offers it. */
  hidden?: boolean;
}

const MOBILE_COMMANDS = (registry as RegistryCommand[])
  .filter((c) => c.clients.includes('mobile'))
  .map((c) => ({ name: c.name as TillrAction, description: c.description, hidden: c.hidden ?? false }));

/** Commands to list in suggestions and help. */
export const TILLR_COMMANDS: readonly { name: TillrAction; description: string }[] =
  MOBILE_COMMANDS.filter((c) => !c.hidden);

export type SlashEntry =
  | { kind: 'helm'; id: string; label: string; description: string; action: TillrAction }
  | {
      kind: 'agent';
      id: string;
      label: string;
      description: string;
      /** Text to send or insert into the composer. */
      command: string;
      mode: 'send' | 'insert';
    };

/** Query after the leading `/` when the draft is a bare slash token, else null. */
export function slashQuery(text: string): string | null {
  return /^\/[^\s]*$/.test(text) ? text.slice(1) : null;
}

/** Match rank of `name` for `query` (lower is better); null when it does not match. */
function matchRank(name: string, query: string): number | null {
  const n = name.toLowerCase();
  const q = query.toLowerCase();
  if (!q || n.startsWith(q)) return 0;
  if (n.includes(q)) return 1;
  let i = 0;
  for (const c of q) {
    i = n.indexOf(c, i);
    if (i < 0) return null;
    i += 1;
  }
  return 2;
}

function ranked<T>(items: [number, T][]): T[] {
  return items.sort((a, b) => a[0] - b[0]).map(([, v]) => v); // stable sort keeps registry order
}

/**
 * tillr commands first, then the agent's quick commands (tillr names win on clashes).
 * `available` restricts which tillr actions the current screen can run.
 */
export function filterSlashCommands(
  agent: AgentType,
  query: string,
  available: readonly TillrAction[],
): SlashEntry[] {
  const scored: [number, SlashEntry][] = [];
  for (const c of MOBILE_COMMANDS) {
    if (!available.includes(c.name)) continue;
    if (c.hidden && query.toLowerCase() !== c.name) continue;
    const r = matchRank(c.name, query);
    if (r !== null) {
      scored.push([r, { kind: 'helm', id: c.name, label: `/${c.name}`, description: c.description, action: c.name }]);
    }
  }
  for (const c of QUICK_COMMANDS[agent]) {
    if (MOBILE_COMMANDS.some((h) => h.name === c.id)) continue;
    const r = matchRank(c.id, query);
    if (r !== null) {
      scored.push([r, { kind: 'agent', id: c.id, label: c.label, description: c.description, command: c.command, mode: c.mode }]);
    }
  }
  // Prefix matches first across both groups; registry order (tillr first) within a rank.
  return ranked(scored);
}
