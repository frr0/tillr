import type {
  AgentType,
  ClaudePermissionMode,
  EffortLevel,
  ImageAttachment,
  StreamEventPayload,
} from '@shellgui/shared';

export interface SpawnOptions {
  cwd: string;
  conversationId?: string;
  permissionMode?: ClaudePermissionMode;
  model?: string;
  chrome?: boolean;
  effort?: EffortLevel;
  disableSkills?: boolean;
  safeMode?: boolean;
  enabledMcps?: string[];
  binary?: string;
  /** Claude, Codex, OpenCode, and agy: connection details of the daemon-hosted `helm` MCP server for this session. */
  helmMcp?: { sessionId: string; url: string; token: string; hookUrl?: string };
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
