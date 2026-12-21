import type { ImageAttachment, StreamEventPayload } from '@shellgui/shared';
import type { AgentProcess } from '../adapters/types.js';
import type { HelmMcpHost } from '../helmMcp/host.js';
import { AgentLoop, type AgentLoopOptions, type ToolExecutor } from './agentLoop.js';

/** Bridges the loop to the helm toolbox of one session (in-process, no MCP transport). */
export function helmToolExecutor(host: HelmMcpHost, sessionId: string): ToolExecutor {
  return {
    specs: () => host.listToolSpecs(),
    call: (name, args, signal) => host.callTool(sessionId, name, args, signal),
  };
}

export type NativeProcessOptions = Omit<AgentLoopOptions, 'onEvent'>;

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
  private readonly queue: string[] = [];
  private current: AbortController | null = null;
  private running = false;
  private dead = false;

  constructor(opts: NativeProcessOptions) {
    this.loop = new AgentLoop({ ...opts, onEvent: (ev) => this.emit(ev) });
  }

  onEvent(cb: (ev: StreamEventPayload) => void): void {
    this.listeners.push(cb);
  }

  onExit(cb: (code: number | null, signal: NodeJS.Signals | null, syntheticError?: boolean) => void): void {
    this.exitListeners.push(cb);
  }

  /** Images are not supported by the native loop yet and are ignored. */
  sendUserMessage(text: string, _images?: ImageAttachment[]): void {
    if (this.dead) return;
    this.queue.push(text);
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
      while (!this.dead && this.queue.length > 0) {
        const text = this.queue.shift()!;
        const ac = new AbortController();
        this.current = ac;
        this.emit({ type: 'status_change', status: 'running' });
        try {
          await this.loop.runTurn(text, ac.signal);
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
