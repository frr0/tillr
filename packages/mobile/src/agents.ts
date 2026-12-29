import type { AgentType } from '@tillr/shared';

export interface AgentMeta {
  label: string;
  /** Text colour for badges and labels. */
  text: string;
  /** Classes for the selected compact (icon-only) agent button. */
  chipActive: string;
  /** Classes for the selected full-width agent button. */
  buttonActive: string;
}

export const AGENT_ORDER: readonly AgentType[] = ['agy', 'claude', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native'];

export const AGENT_META: Record<AgentType, AgentMeta> = {
  agy: {
    label: 'Antigravity',
    text: 'text-sky-300',
    chipActive: 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-400/50',
    buttonActive: 'bg-sky-500/15 border-sky-400/60 text-sky-300',
  },
  claude: {
    label: 'Claude Code',
    text: 'text-[#e8967a]',
    chipActive: 'bg-[#d97757]/20 text-[#e8967a] ring-1 ring-[#d97757]/60',
    buttonActive: 'bg-[#d97757]/15 border-[#d97757] text-[#e8967a]',
  },
  opencode: {
    label: 'OpenCode',
    text: 'text-emerald-300',
    chipActive: 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-400/50',
    buttonActive: 'bg-emerald-500/15 border-emerald-400/60 text-emerald-300',
  },
  codex: {
    label: 'Codex',
    text: 'text-[#10A37F]',
    chipActive: 'bg-[#10A37F]/20 text-[#10A37F] ring-1 ring-[#10A37F]/50',
    buttonActive: 'bg-[#10A37F]/15 border-[#10A37F]/60 text-[#10A37F]',
  },
  copilot: {
    label: 'Copilot',
    text: 'text-fuchsia-300',
    chipActive: 'bg-fuchsia-500/20 text-fuchsia-300 ring-1 ring-fuchsia-400/50',
    buttonActive: 'bg-fuchsia-500/15 border-fuchsia-400/60 text-fuchsia-300',
  },
  kimi: {
    label: 'Kimi',
    text: 'text-orange-300',
    chipActive: 'bg-orange-500/20 text-orange-300 ring-1 ring-orange-400/50',
    buttonActive: 'bg-orange-500/15 border-orange-400/60 text-orange-300',
  },
  grok: {
    label: 'Grok',
    text: 'text-zinc-200',
    chipActive: 'bg-zinc-500/20 text-zinc-200 ring-1 ring-zinc-400/50',
    buttonActive: 'bg-zinc-500/15 border-zinc-400/60 text-zinc-200',
  },
  mistral: {
    label: 'Mistral',
    text: 'text-amber-400',
    chipActive: 'bg-amber-500/20 text-amber-400 ring-1 ring-amber-400/50',
    buttonActive: 'bg-amber-500/15 border-amber-400/60 text-amber-400',
  },
  native: {
    label: 'Native',
    text: 'text-violet-300',
    chipActive: 'bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/50',
    buttonActive: 'bg-violet-500/15 border-violet-400/60 text-violet-300',
  },
};

/** Subscription backing each harness, shown when continuing a chat with another one. */
export const AGENT_SUBSCRIPTION: Record<AgentType, string> = {
  agy: 'Google Antigravity · Gemini subscription',
  claude: 'Claude subscription · Claude Code',
  opencode: 'OpenCode free',
  codex: 'ChatGPT / OpenAI',
  copilot: 'GitHub Copilot',
  kimi: 'Kimi Code subscription',
  grok: 'Grok Build subscription',
  mistral: 'Mistral Vibe subscription',
  native: 'API key or local model',
};

/** Metadata for an agent; unknown values fall back to Claude (legacy data). */
export function agentMeta(agent: AgentType | string | undefined): AgentMeta {
  return AGENT_META[agent as AgentType] ?? AGENT_META.claude;
}

/** Subscription subtitle for an agent; unknown values fall back to Claude (legacy data). */
export function agentSubscription(agent: AgentType | string | undefined): string {
  return AGENT_SUBSCRIPTION[agent as AgentType] ?? AGENT_SUBSCRIPTION.claude;
}
