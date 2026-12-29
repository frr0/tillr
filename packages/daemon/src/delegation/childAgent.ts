import type { AgentType, ClaudePermissionMode, PermissionPolicy } from '@tillr/shared';
import type { AgentAdapter, AgentProcess, SpawnOptions } from '../adapters/types.js';
import type { TillrMcpHost } from '../tillrMcp/host.js';

export interface ChildPermissions {
  permissionMode?: ClaudePermissionMode;
  safeMode: boolean;
  disableSkills?: boolean;
  /** Inherited whatever the child's agent: skill names match across engines and unknown ones are ignored. */
  chatDisabledSkillIds?: string[];
  permissionPolicy?: PermissionPolicy;
}

export type ChildMcpHost = Pick<TillrMcpHost, 'registerSession' | 'unregisterSession' | 'hookUrl' | 'agyHookUrl'>;

/**
 * Same injection as SessionManager.ensureProcess: the child is policed by the parent's policy with
 * `cwd` as workspace and approvals surface on the parent session. No `delegate` tool.
 */
export function spawnChildAgent(options: {
  adapter: AgentAdapter;
  agent: AgentType;
  childSessionId: string;
  parentSessionId: string;
  cwd: string;
  parent: ChildPermissions | null | undefined;
  mcp?: ChildMcpHost;
  /** The child outlives the parent's turn: stopping the turn keeps its pending approvals. */
  detached?: boolean;
  extra?: Partial<SpawnOptions>;
}): AgentProcess {
  const { adapter, agent, childSessionId, parentSessionId, cwd, parent, mcp, detached, extra } = options;
  const policed = agent === 'claude' || (detached && agent === 'native');
  const registration = mcp?.registerSession(childSessionId, {
    ...(policed && parent ? { policy: parent.permissionPolicy } : {}),
    workspace: cwd,
    allowDelegate: false,
    parentSessionId,
    ...(detached ? { detached } : {}),
  });
  const hookUrl = agent === 'claude' ? mcp?.hookUrl : agent === 'agy' ? mcp?.agyHookUrl : undefined;
  return adapter.spawn({
    ...extra,
    cwd,
    permissionMode: parent?.permissionMode,
    ...(parent ? { permissionPolicy: parent.permissionPolicy, safeMode: parent.safeMode, disableSkills: parent.disableSkills, chatDisabledSkillIds: parent.chatDisabledSkillIds } : {}),
    ...(mcp && registration
      ? { tillrMcp: { sessionId: childSessionId, ...registration, ...(hookUrl ? { hookUrl } : {}) } }
      : {}),
  });
}

/** The closing text of a turn: whatever the agent said after its last tool call. */
export class FinalText {
  private text = '';
  private afterBreak = false;

  add(delta: string): void {
    if (this.afterBreak) this.text = '';
    this.afterBreak = false;
    this.text += delta;
  }

  toolActivity(): void {
    this.afterBreak = true;
  }

  get value(): string {
    return this.text.trim();
  }
}
