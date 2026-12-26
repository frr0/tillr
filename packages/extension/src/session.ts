import {
  APPROVAL_CAPABLE_AGENTS,
  type AgentType,
  type CreateSessionRequest,
  type NativeBillingMode,
} from '@tillr/shared';

export const AGENTS: readonly AgentType[] = ['claude', 'native', 'agy', 'codex', 'opencode', 'copilot', 'kimi'];

export const isReadOnlyAgent = (agent: AgentType) => !APPROVAL_CAPABLE_AGENTS.includes(agent);

export interface SessionChoice {
  agent: AgentType;
  cwd: string;
  conversationId?: string;
  model?: string;
  billingMode?: NativeBillingMode;
}

/**
 * The only way the extension builds a session request. Approvals are always required, browser
 * tools are always offered (consent is asked in the panel), and agents that cannot ask for them are always read-only.
 */
export function buildSessionRequest(choice: SessionChoice): CreateSessionRequest {
  return {
    agent: choice.agent,
    cwd: choice.cwd,
    ...(choice.conversationId ? { conversationId: choice.conversationId } : {}),
    ...(choice.model ? { model: choice.model } : {}),
    ...(choice.agent === 'native' && choice.billingMode ? { billingMode: choice.billingMode } : {}),
    requireApprovals: true,
    browserTools: true,
    ...(isReadOnlyAgent(choice.agent) ? { permissionMode: 'plan' as const } : {}),
  };
}
