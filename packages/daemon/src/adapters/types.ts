import type { AgentType, ClaudePermissionMode, ImageAttachment, StreamEventPayload } from '@shellgui/shared';

export interface SpawnOptions {
  cwd: string;
  conversationId?: string;
  permissionMode?: ClaudePermissionMode;
  model?: string;
  chrome?: boolean;
  binary?: string;
}

export interface AgentProcess {
  sendUserMessage(text: string, images?: ImageAttachment[]): void;
  cancel(): void;
  kill(): void;
  onEvent(cb: (ev: StreamEventPayload) => void): void;
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
}

export interface AgentAdapter {
  readonly agent: AgentType;
  buildArgs(opts: SpawnOptions): string[];
  spawn(opts: SpawnOptions): AgentProcess;
}
