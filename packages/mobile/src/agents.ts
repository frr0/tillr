import type { AgentType } from '@shellgui/shared';

export interface AgentMeta {
  label: string;
  /** Text colour for badges and labels. */
  text: string;
  /** Classes for the selected compact (icon-only) agent button. */
  chipActive: string;
  /** Classes for the selected full-width agent button. */
  buttonActive: string;
}

export const AGENT_ORDER: readonly AgentType[] = ['agy', 'claude', 'opencode', 'codex'];

export const AGENT_META: Record<AgentType, AgentMeta> = {
  agy: {
    label: 'Antigravity',
    text: 'text-zinc-100',
    chipActive: 'text-zinc-100 hover:bg-white/[0.06]',
    buttonActive: 'bg-white/[0.1] border-white/[0.2] text-zinc-100',
  },
  claude: {
    label: 'Claude Code',
    text: 'text-zinc-300',
    chipActive: 'text-zinc-100 hover:bg-white/[0.06]',
    buttonActive: 'bg-white/[0.1] border-white/[0.2] text-zinc-100',
  },
  opencode: {
    label: 'OpenCode',
    text: 'text-zinc-200',
    chipActive: 'text-zinc-100 hover:bg-white/[0.06]',
    buttonActive: 'bg-white/[0.1] border-white/[0.2] text-zinc-100',
  },
  codex: {
    label: 'Codex',
    text: 'text-zinc-400',
    chipActive: 'text-zinc-100 hover:bg-white/[0.06]',
    buttonActive: 'bg-white/[0.1] border-white/[0.2] text-zinc-100',
  },
};

/** Subscription backing each harness, shown when continuing a chat with another one. */
export const AGENT_SUBSCRIPTION: Record<AgentType, string> = {
  agy: 'Google Antigravity · Gemini subscription',
  claude: 'Claude subscription · Claude Code',
  opencode: 'OpenCode free · GitHub Copilot',
  codex: 'ChatGPT / OpenAI',
};

/** Metadata for an agent; unknown values fall back to Claude (legacy data). */
export function agentMeta(agent: AgentType | string | undefined): AgentMeta {
  return AGENT_META[agent as AgentType] ?? AGENT_META.claude;
}

/** Subscription subtitle for an agent; unknown values fall back to Claude (legacy data). */
export function agentSubscription(agent: AgentType | string | undefined): string {
  return AGENT_SUBSCRIPTION[agent as AgentType] ?? AGENT_SUBSCRIPTION.claude;
}
