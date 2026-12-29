import type { AgentType } from '@tillr/shared';

export const AGENT_TYPES: readonly AgentType[] = ['agy', 'claude', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native'];

export function isAgentType(value: unknown): value is AgentType {
  return typeof value === 'string' && (AGENT_TYPES as readonly string[]).includes(value);
}
