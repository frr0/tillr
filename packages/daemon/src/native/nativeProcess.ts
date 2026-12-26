import type { ImageAttachment, StreamEventPayload } from '@tillr/shared';
import type { AgentProcess } from '../adapters/types.js';
import type { TillrMcpHost } from '../tillrMcp/host.js';
import { AgentLoop, type AgentLoopOptions, type ToolExecutor } from './agentLoop.js';
import type { McpClientManager } from './mcpClients.js';
import type { ChatMessage, ImagePart } from './modelProvider.js';
import { validateImages } from './nativeImages.js';

/** Bridges the loop to the helm toolbox of one session (in-process, no MCP transport). */
export function tillrToolExecutor(host: TillrMcpHost, sessionId: string): ToolExecutor {
  return {
    specs: () => host.listToolSpecs(sessionId),
    call: (name, args, signal) => host.callTool(sessionId, name, args, signal),
  };
}

export type NativeProcessOptions = Omit<AgentLoopOptions, 'onEvent'> & {
  /** Conversation id of this session; announced via `session_started` so the event log is keyed by it. */
  conversationId?: string;
  /** Loads prior messages (resume from the event log) before the first turn runs. */
  loadHistory?: () => Promise<ChatMessage[]>;
  /** Managed MCP servers of this session: awaited before each turn, closed on kill. */
  mcp?: Pick<McpClientManager, 'beforeTurn' | 'close'>;
};

/**
 * AgentProcess backed by an in-daemon AgentLoop. Not registered in SessionManager yet
 * (wiring, billing mode and UI are a separate step).
 */
export class NativeAgentProcess implements AgentProcess {
  private readonly loop: AgentLoop;
  private readonly listeners: Array<(ev: StreamEventPayload) => void> = [];
  private readonly exitListeners: Array<
    (code: number | null, signal: NodeJS.Signals | null, syntheticError?: boolean) => void
  > = [];
  private readonly queue: Array<{ text: string; images: ImagePart[]; rejection?: string }> = [];
  private readonly ready: Promise<void>;
  private readonly mcp: NativeProcessOptions['mcp'];
  private current: AbortController | null = null;
  private running = false;
  private dead = false;

  constructor(opts: NativeProcessOptions) {
    const { conversationId, loadHistory, mcp, ...loopOpts } = opts;
    this.mcp = mcp;
    const loop = new AgentLoop({ ...loopOpts, onEvent: (ev) => this.emit(ev) });
    this.loop = loop;
    this.ready = (async () => {
      if (!loadHistory) return;
      try {
        const history = await loadHistory();
        if (history.length > 0) loop.loadHistory(history);
      } catch (err) {
        this.emit({ type: 'error', message: `Could not restore the previous conversation: ${(err as Error).message}` });
      }
    })();
    if (conversationId) {
      // Listeners attach right after spawn; announce the id on the next microtask.
      queueMicrotask(() => this.emit({ type: 'session_started', sessionId: conversationId, conversationId }));
    }
  }

  onEvent(cb: (ev: StreamEventPayload) => void): void {
    this.listeners.push(cb);
  }

  onExit(cb: (code: number | null, signal: NodeJS.Signals | null, syntheticError?: boolean) => void): void {
    this.exitListeners.push(cb);
  }

  /** Images are validated (count/size/mime); a rejected message gets an error event and no turn runs. */
  sendUserMessage(text: string, images?: ImageAttachment[]): void {
    if (this.dead) return;
    const checked = validateImages(images);
    if (!checked.ok) {
      // Defense in depth: SessionManager pre-checks. Serialize through the queue so events stay ordered.
      this.queue.push({ text, images: [], rejection: checked.message });
      void this.drain();
      return;
    }
    this.queue.push({ text, images: checked.images });
    void this.drain();
  }

  /** Aborts the running turn; queued messages are dropped. */
  cancel(): void {
    this.queue.length = 0;
    this.current?.abort();
  }

  kill(): void {
    if (this.dead) return;
    this.dead = true;
    this.queue.length = 0;
    this.current?.abort();
    this.mcp?.close();
    for (const cb of this.exitListeners) cb(0, null);
  }

  private emit(ev: StreamEventPayload): void {
    if (this.dead) return; // no events after onExit
    for (const cb of this.listeners) cb(ev);
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.ready;
      while (!this.dead && this.queue.length > 0) {
        const { text, images, rejection } = this.queue.shift()!;
        if (rejection) {
          this.emit({ type: 'error', message: rejection });
          this.emit({ type: 'turn_complete' });
          continue;
        }
        const ac = new AbortController();
        this.current = ac;
        this.emit({ type: 'status_change', status: 'running' });
        try {
          for (const ev of (await this.mcp?.beforeTurn(ac.signal)) ?? []) this.emit(ev);
          await this.loop.runTurn(text, ac.signal, images);
        } catch (err) {
          this.emit({ type: 'error', message: (err as Error).message });
          this.emit({ type: 'turn_complete' });
        }
        this.current = null;
      }
    } finally {
      this.running = false;
    }
  }
}
