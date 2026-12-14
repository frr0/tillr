import crypto from 'node:crypto';
import type {
  AgentType,
  ClaudePermissionMode,
  CreateSessionRequest,
  CreateSessionResponse,
  ImageAttachment,
  SequencedEvent,
  StreamEventPayload,
} from '@shellgui/shared';
import type { AgentAdapter, AgentProcess } from '../adapters/types.js';
import { validateProjectCwd } from '../projects.js';

interface ManagedSession {
  sessionId: string;
  agent: AgentType;
  cwd: string;
  conversationId?: string;
  permissionMode?: ClaudePermissionMode;
  model?: string;
  status: 'running' | 'idle';
  process: AgentProcess | null;
  events: SequencedEvent[];
  nextSeq: number;
  currentTurnStartSeq: number;
  listeners: Set<(ev: SequencedEvent) => void>;
  cancelTimer?: ReturnType<typeof setTimeout>;
}

export interface SessionManagerOptions {
  maxBufferSize?: number;
  cancelGraceMs?: number;
}

export class SessionNotFoundError extends Error {
  constructor(id: string) {
    super(`Session not found: ${id}`);
    this.name = 'SessionNotFoundError';
  }
}

export class SessionManager {
  private sessions = new Map<string, ManagedSession>();
  private readonly maxBufferSize: number;
  private readonly cancelGraceMs: number;

  constructor(
    private readonly adapters: Record<AgentType, AgentAdapter>,
    options: SessionManagerOptions = {},
  ) {
    this.maxBufferSize = options.maxBufferSize ?? 2000;
    this.cancelGraceMs = options.cancelGraceMs ?? 3000;
  }

  async createSession(req: CreateSessionRequest): Promise<CreateSessionResponse> {
    const validCwd = await validateProjectCwd(req.cwd);

    // Re-attach to an existing active session matching agent + conversationId
    if (req.conversationId) {
      for (const existing of this.sessions.values()) {
        if (existing.agent === req.agent && existing.conversationId === req.conversationId) {
          const latestSeq = existing.nextSeq - 1;
          const resumeFromSeq =
            existing.status === 'running'
              ? Math.max(0, existing.currentTurnStartSeq - 1)
              : latestSeq;
          return {
            sessionId: existing.sessionId,
            agent: existing.agent,
            cwd: existing.cwd,
            conversationId: existing.conversationId,
            status: existing.status,
            latestSeq,
            resumeFromSeq,
          };
        }
      }
    }

    const sessionId = crypto.randomUUID();

    const session: ManagedSession = {
      sessionId,
      agent: req.agent,
      cwd: validCwd,
      conversationId: req.conversationId,
      permissionMode: req.permissionMode,
      model: req.model,
      status: 'idle',
      process: null,
      events: [],
      nextSeq: 1,
      currentTurnStartSeq: 1,
      listeners: new Set(),
    };

    this.sessions.set(sessionId, session);

    return {
      sessionId,
      agent: session.agent,
      cwd: session.cwd,
      conversationId: session.conversationId,
      status: session.status,
      latestSeq: 0,
      resumeFromSeq: 0,
    };
  }

  private ensureProcess(session: ManagedSession): AgentProcess {
    if (session.process) return session.process;
    const adapter = this.adapters[session.agent];
    const proc = adapter.spawn({
      cwd: session.cwd,
      conversationId: session.conversationId,
      permissionMode: session.permissionMode,
      model: session.model,
    });
    session.process = proc;

    proc.onEvent((ev) => {
      if (ev.type === 'session_started' && ev.conversationId) {
        session.conversationId = ev.conversationId;
      }
      if (ev.type === 'turn_complete') {
        if (ev.conversationId) session.conversationId = ev.conversationId;
        session.status = 'idle';
      }
      this.pushEvent(session, ev);
    });

    proc.onExit(() => {
      if (session.cancelTimer) {
        clearTimeout(session.cancelTimer);
        session.cancelTimer = undefined;
      }
      if (session.process === proc) {
        session.process = null;
      }
      if (session.status === 'running') {
        session.status = 'idle';
        this.pushEvent(session, { type: 'status_change', status: 'idle' });
      }
    });

    return proc;
  }

  private pushEvent(session: ManagedSession, event: StreamEventPayload): void {
    const seqEvent: SequencedEvent = {
      seq: session.nextSeq++,
      timestamp: new Date().toISOString(),
      event,
    };
    session.events.push(seqEvent);
    if (session.events.length > this.maxBufferSize) {
      session.events.splice(0, session.events.length - this.maxBufferSize);
    }
    for (const listener of session.listeners) {
      listener(seqEvent);
    }
  }

  sendMessage(sessionId: string, text: string, images?: ImageAttachment[]): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    const proc = this.ensureProcess(session);
    session.currentTurnStartSeq = session.nextSeq;
    session.status = 'running';
    this.pushEvent(session, { type: 'status_change', status: 'running' });
    proc.sendUserMessage(text, images);
  }

  cancelTurn(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (!session.process) return false;

    const targetProc = session.process;
    // Detach immediately so any subsequent sendMessage spawns a fresh process via --resume
    session.process = null;
    targetProc.cancel();
    session.status = 'idle';
    this.pushEvent(session, { type: 'status_change', status: 'idle' });

    if (session.cancelTimer) clearTimeout(session.cancelTimer);
    session.cancelTimer = setTimeout(() => {
      targetProc.kill();
    }, this.cancelGraceMs);
    return true;
  }

  subscribe(
    sessionId: string,
    sinceSeq: number,
    listener: (ev: SequencedEvent) => void,
  ): () => void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);

    for (const ev of session.events) {
      if (ev.seq > sinceSeq) {
        listener(ev);
      }
    }

    session.listeners.add(listener);
    return () => {
      session.listeners.delete(listener);
    };
  }

  getActiveConversationIds(): Set<string> {
    const ids = new Set<string>();
    for (const s of this.sessions.values()) {
      if (s.status === 'running' && s.conversationId) {
        ids.add(s.conversationId);
      }
    }
    return ids;
  }

  shutdownAll(): void {
    for (const s of this.sessions.values()) {
      if (s.cancelTimer) clearTimeout(s.cancelTimer);
      s.process?.kill();
      s.process = null;
    }
  }
}
