import type { AgentType } from '@shellgui/shared';
import { BottomSheet } from './BottomSheet';
import { agentMeta } from '../agents';

export interface QuickCommand {
  id: string;
  label: string;
  command: string;
  description: string;
  group: 'Session & Status' | 'Workflows & Agents';
  mode: 'send' | 'insert';
}

export const COMMAND_GROUPS: readonly QuickCommand['group'][] = [
  'Session & Status',
  'Workflows & Agents',
];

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
  native: [],
};

interface CommandsSheetProps {
  open: boolean;
  onClose: () => void;
  agent: AgentType;
  insertOnly?: boolean;
  onSelectCommand: (command: string, mode: 'send' | 'insert') => void;
}

export function CommandsSheet({
  open,
  onClose,
  agent,
  insertOnly = false,
  onSelectCommand,
}: CommandsSheetProps) {
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Quick commands"
      subtitle={
        insertOnly
          ? `Insert ${agent} CLI commands into draft`
          : `Send or insert ${agent} CLI commands`
      }
      bodyClassName="space-y-5"
    >
      {QUICK_COMMANDS[agent].length === 0 && (
        <p className="py-6 text-center text-sm text-zinc-500">
          No quick commands for {agentMeta(agent).label}
        </p>
      )}
      {COMMAND_GROUPS.map((group) => {
        const items = QUICK_COMMANDS[agent].filter((cmd) => cmd.group === group);
        if (items.length === 0) return null;
        return (
          <section key={group}>
            <h3 className="mb-2 px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              {group}
            </h3>
            <div className="rounded-xl overflow-hidden bg-[#0a0a0b] border border-white/[0.06] divide-y divide-white/[0.04]">
              {items.map((cmd) => {
                const effectiveMode = insertOnly ? 'insert' : cmd.mode;
                return (
                  <button
                    key={cmd.id}
                    type="button"
                    onClick={() => {
                      onClose();
                      onSelectCommand(cmd.command, effectiveMode);
                    }}
                    className="w-full min-h-[54px] flex items-center gap-3.5 px-4 py-3 text-left hover:bg-white/[0.04] active:bg-white/[0.06] transition-colors"
                  >
                    <span className="flex-1 min-w-0 space-y-0.5">
                      <span className="block font-mono font-semibold text-sm text-emerald-300 truncate">
                        {cmd.label}
                      </span>
                      <span className="block text-xs text-zinc-400 leading-snug">
                        {cmd.description}
                      </span>
                    </span>
                    <span
                      className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium border ${
                        effectiveMode === 'send'
                          ? 'bg-emerald-500/15 border-emerald-400/30 text-emerald-200'
                          : 'bg-sky-500/15 border-sky-400/30 text-sky-200'
                      }`}
                    >
                      {effectiveMode === 'send' ? 'Send' : 'Insert'}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        );
      })}
    </BottomSheet>
  );
}
