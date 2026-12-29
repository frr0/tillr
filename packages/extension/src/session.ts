import {
  APPROVAL_CAPABLE_AGENTS,
  type AgentType,
  type CreateSessionRequest,
  type NativeBillingMode,
} from '@tillr/shared';

export const AGENTS: readonly AgentType[] = ['claude', 'native', 'agy', 'codex', 'opencode', 'copilot', 'kimi', 'grok', 'mistral'];

export const isReadOnlyAgent = (agent: AgentType) => !APPROVAL_CAPABLE_AGENTS.includes(agent);

export interface SessionChoice {
  agent: AgentType;
  cwd: string;
  conversationId?: string;
  model?: string;
  billingMode?: NativeBillingMode;
  /** Browser grant asked for a new chat; an existing one keeps what the daemon saved. */
  browser?: boolean;
}

/**
 * The only way the extension builds a session request. Approvals are always required, browser
 * tools only when the user turned them on for a new chat, and agents that cannot ask for approval
 * are always read-only.
 */
export function buildSessionRequest(choice: SessionChoice): CreateSessionRequest {
  return {
    agent: choice.agent,
    cwd: choice.cwd,
    ...(choice.conversationId ? { conversationId: choice.conversationId } : {}),
    ...(choice.model ? { model: choice.model } : {}),
    ...(choice.agent === 'native' && choice.billingMode ? { billingMode: choice.billingMode } : {}),
    requireApprovals: true,
    ...(choice.browser === true && !choice.conversationId && !isReadOnlyAgent(choice.agent) ? { browserTools: true } : {}),
    ...(isReadOnlyAgent(choice.agent) ? { permissionMode: 'plan' as const } : {}),
  };
}
