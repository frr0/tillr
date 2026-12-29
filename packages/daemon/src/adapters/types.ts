import type {
  AgentType,
  NativeBillingMode,
  ClaudePermissionMode,
  EffortLevel,
  ImageAttachment,
  PermissionPolicy,
  StreamEventPayload,
} from '@tillr/shared';
import type { ManagedMcpServers } from '../managedMcp.js';

export interface SpawnOptions {
  cwd: string;
  conversationId?: string;
  /** Claude only: resume immediately before this transcript message when forking a rewind. */
  resumeAtMessageId?: string;
  /** Native only: conversation whose event log holds the history to resume (differs from `conversationId` after a rewind fork). */
  historyConversationId?: string;
  /** Claude only: fork the resumed conversation so the original history remains untouched. */
  forkSession?: boolean;
  /** `acceptEdits` is Claude-only and used for headless delegated children that cannot prompt. */
  permissionMode?: ClaudePermissionMode | 'acceptEdits';
  /**
   * Effective tillr permission policy for this session (preset already forced to `bypass` when
   * `permissionMode` is `bypassPermissions`). Claude enforces it via helm-mcp; Codex, OpenCode
   * and agy translate it to their native sandbox/permission mechanisms.
   */
  permissionPolicy?: PermissionPolicy;
  model?: string;
  /** The conversation was reset from an explicit model to the default one; only set without `model`. */
  modelReset?: boolean;
  chrome?: boolean;
  effort?: EffortLevel;
  disableSkills?: boolean;
  safeMode?: boolean;
  enabledMcps?: string[];
  /** Resolved tillr-managed MCP servers (replace mode); undefined when none are configured for the engine (may be empty after the per-chat filter). Claude and agy ACP only. */
  managedMcp?: ManagedMcpServers;
  /** Disabled tillr-managed server ids: a native server with the same id stays off too, where possible. */
  disabledMcps?: string[];
  /** Shared skills turned off for every engine. */
  disabledSkills?: string[];
  /** Skills turned off for this chat only (claude, opencode, codex, native). Never written to disk. */
  chatDisabledSkillIds?: string[];
  binary?: string;
  /** Native agent only: billing mode resolved for this session. */
  billingMode?: NativeBillingMode;
  /** Claude, Codex, OpenCode, agy and native: connection details of the daemon-hosted `helm` MCP server for this session. */
  tillrMcp?: { sessionId: string; url: string; token: string; hookUrl?: string; browserTools?: boolean };
}

export interface AgentProcess {
  sendUserMessage(text: string, images?: ImageAttachment[]): void;
  cancel(): void;
  kill(): void;
  onEvent(cb: (ev: StreamEventPayload) => void): void;
  /** `syntheticError` is true when the adapter itself emitted an error event describing this exit. */
  onExit(
    cb: (code: number | null, signal: NodeJS.Signals | null, syntheticError?: boolean) => void,
  ): void;
}

export interface AgentAdapter {
  readonly agent: AgentType;
  buildArgs(opts: SpawnOptions): string[];
  spawn(opts: SpawnOptions): AgentProcess;
}
