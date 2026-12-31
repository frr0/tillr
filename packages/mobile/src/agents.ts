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
    text: 'text-agent-agy',
    chipActive: 'bg-agent-agy/20 text-agent-agy ring-1 ring-agent-agy/50',
    buttonActive: 'bg-agent-agy/15 border-agent-agy/60 text-agent-agy',
  },
  claude: {
    label: 'Claude Code',
    text: 'text-agent-claude',
    chipActive: 'bg-agent-claude/20 text-agent-claude ring-1 ring-agent-claude/60',
    buttonActive: 'bg-agent-claude/15 border-agent-claude text-agent-claude',
  },
  opencode: {
    label: 'OpenCode',
    text: 'text-agent-opencode',
    chipActive: 'bg-agent-opencode/20 text-agent-opencode ring-1 ring-agent-opencode/50',
    buttonActive: 'bg-agent-opencode/15 border-agent-opencode/60 text-agent-opencode',
  },
  codex: {
    label: 'Codex',
    text: 'text-agent-codex',
    chipActive: 'bg-agent-codex/20 text-agent-codex ring-1 ring-agent-codex/50',
    buttonActive: 'bg-agent-codex/15 border-agent-codex/60 text-agent-codex',
  },
  copilot: {
    label: 'Copilot',
    text: 'text-agent-copilot',
    chipActive: 'bg-agent-copilot/20 text-agent-copilot ring-1 ring-agent-copilot/50',
    buttonActive: 'bg-agent-copilot/15 border-agent-copilot/60 text-agent-copilot',
  },
  kimi: {
    label: 'Kimi',
    text: 'text-agent-kimi',
    chipActive: 'bg-agent-kimi/20 text-agent-kimi ring-1 ring-agent-kimi/50',
    buttonActive: 'bg-agent-kimi/15 border-agent-kimi/60 text-agent-kimi',
  },
  grok: {
    label: 'Grok',
    text: 'text-agent-grok',
    chipActive: 'bg-agent-grok/20 text-agent-grok ring-1 ring-agent-grok/50',
    buttonActive: 'bg-agent-grok/15 border-agent-grok/60 text-agent-grok',
  },
  mistral: {
    label: 'Mistral',
    text: 'text-agent-mistral',
    chipActive: 'bg-agent-mistral/20 text-agent-mistral ring-1 ring-agent-mistral/50',
    buttonActive: 'bg-agent-mistral/15 border-agent-mistral/60 text-agent-mistral',
  },
  native: {
    label: 'Native',
    text: 'text-agent-native',
    chipActive: 'bg-agent-native/20 text-agent-native ring-1 ring-agent-native/50',
    buttonActive: 'bg-agent-native/15 border-agent-native/60 text-agent-native',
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
