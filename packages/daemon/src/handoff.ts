import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentType,
  CreateSessionRequest,
  CreateSessionResponse,
  EffortLevel,
  HandoffConfig,
  HandoffRequest,
  HandoffResponse,
  NativeBillingMode,
  StreamEventPayload,
} from '@helm/shared';
import { normalizeHandoffConfig, type DaemonConfig } from './config.js';
import type { SessionEventContext } from './sessions/sessionManager.js';

export const HANDOFF_NOTE_PROMPT =
  "Write a handoff note of at most 25 lines for a fresh session continuing this work: goal, current state, decisions taken, open points, next step, files touched. Plain Markdown, start with a one-line '# <title>' heading, no code.";

const NOTE_TIMEOUT_MS = 5 * 60_000;

export class HandoffConflictError extends Error {
  constructor(message = 'A handoff is already in progress for this session') {
    super(message);
    this.name = 'HandoffConflictError';
  }
}

export interface HandoffSessionInfo {
  agent: AgentType;
  cwd: string;
  projectCwd: string;
  model?: string;
  effort?: EffortLevel;
  billingMode?: NativeBillingMode;
}

export interface HandoffManagerSessions {
  addEventHook(hook: (ctx: SessionEventContext, event: StreamEventPayload) => void): () => void;
  addSessionRemovedHook?(hook: (sessionId: string) => void): () => void;
  emitSessionEvent(sessionId: string, event: StreamEventPayload): void;
  enqueueMessage(sessionId: string, text: string, images?: undefined, source?: 'user' | 'supervisor' | 'handoff'): unknown;
  sendMessage(sessionId: string, text: string, images?: undefined, source?: 'user' | 'supervisor' | 'handoff'): void;
  createSession(req: CreateSessionRequest): Promise<CreateSessionResponse>;
  getHandoffInfo(sessionId: string): HandoffSessionInfo;
}

export interface HandoffManagerOptions {
  manager: HandoffManagerSessions;
  /** Live daemon config (read on every use so REST updates apply immediately). */
  getConfig: () => Pick<DaemonConfig, 'handoff' | 'obsidianVaultPath'>;
  noteTimeoutMs?: number;
  homeDir?: string;
  now?: () => Date;
}

interface NoteWaiter {
  started: boolean;
  resolve: (text: string) => void;
  reject: (err: Error) => void;
}

interface SessionState {
  suggested: boolean;
  suggestedNote: boolean;
  pendingNote?: string;
  waiter?: NoteWaiter;
  inProgress: boolean;
}

export function resolveVaultPath(config: Pick<DaemonConfig, 'obsidianVaultPath'>, homeDir = os.homedir()): string {
  const explicit = config.obsidianVaultPath?.trim();
  return explicit ? path.resolve(explicit) : path.join(homeDir, 'Documenti', 'Obsidian Vault');
}

export function sanitizeProjectName(name: string): string {
  const clean = name.replace(/[^\p{L}\p{N} _.-]/gu, '_').replace(/^[.\s]+/, '').trim();
  return clean || 'project';
}

export function noteTitle(note: string): string {
  const lines = note.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const heading = lines.find((l) => /^#+\s/.test(l));
  const raw = heading ? heading.replace(/^#+\s+/, '') : (lines[0] ?? 'Handoff');
  return raw.trim().slice(0, 80) || 'Handoff';
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export class HandoffManager {
  private readonly states = new Map<string, SessionState>();
  private readonly removeHook: () => void;
  private readonly removeSessionHook?: () => void;

  constructor(private readonly options: HandoffManagerOptions) {
    this.removeHook = options.manager.addEventHook((ctx, event) => this.onEvent(ctx, event));
    this.removeSessionHook = options.manager.addSessionRemovedHook?.((id) => this.forget(id));
  }

  dispose(): void {
    this.removeHook();
    this.removeSessionHook?.();
    for (const id of [...this.states.keys()]) this.forget(id);
  }

  getConfig(): HandoffConfig {
    return normalizeHandoffConfig(this.options.getConfig().handoff);
  }

  getVaultPath(): string {
    return resolveVaultPath(this.options.getConfig(), this.options.homeDir);
  }

  private state(sessionId: string): SessionState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = { suggested: false, suggestedNote: false, inProgress: false };
      this.states.set(sessionId, state);
    }
    return state;
  }

  private forget(sessionId: string): void {
    const state = this.states.get(sessionId);
    state?.waiter?.reject(new Error('Session closed'));
    this.states.delete(sessionId);
  }

  /** Called by the MCP `handoff` tool: stores the note and acts after the current turn completes. */
  async recordNote(sessionId: string, note: string): Promise<{ status: 'disabled' | 'pending' | 'scheduled' }> {
    if (this.getConfig().mode === 'off') return { status: 'disabled' };
    const state = this.state(sessionId);
    state.pendingNote = note;
    state.suggestedNote = false;
    return { status: 'scheduled' };
  }

  private onEvent(ctx: SessionEventContext, event: StreamEventPayload): void {
    const state = this.state(ctx.sessionId);
    const waiter = state.waiter;
    if (waiter) {
      if (event.type === 'user_message' && event.source === 'handoff') waiter.started = true;
      else if (waiter.started && event.type === 'turn_complete') waiter.resolve(ctx.lastAssistantText);
      else if (waiter.started && event.type === 'turn_interrupted') waiter.reject(new Error('Note turn was interrupted'));
      return;
    }
    if (event.type !== 'turn_complete' || ctx.rewinding || state.inProgress) return;
    const config = this.getConfig();
    if (config.mode === 'off') return;
    if (state.pendingNote !== undefined) {
      if (state.suggestedNote) return;
      state.suggestedNote = true;
      state.suggested = true;
      if (config.mode === 'auto') this.runAuto(ctx.sessionId, { note: state.pendingNote });
      else this.options.manager.emitSessionEvent(ctx.sessionId, { type: 'handoff_suggested', reason: 'agent', note: state.pendingNote });
      return;
    }
    if (state.suggested) return;
    if (!event.contextTokens || !event.contextWindow) return;
    const pct = (event.contextTokens / event.contextWindow) * 100;
    if (pct < config.thresholdPct) return;
    state.suggested = true;
    if (config.mode === 'auto') this.runAuto(ctx.sessionId, {});
    else this.options.manager.emitSessionEvent(ctx.sessionId, { type: 'handoff_suggested', reason: 'context', contextPct: Math.round(pct) });
  }

  private runAuto(sessionId: string, opts: HandoffRequest): void {
    this.handoff(sessionId, opts).catch((err) => {
      console.warn(`[handoff] ${sessionId}: auto handoff failed:`, (err as Error).message);
    });
  }

  private awaitNote(sessionId: string, state: SessionState): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const timeoutMs = this.options.noteTimeoutMs ?? NOTE_TIMEOUT_MS;
      const timer = setTimeout(() => {
        state.waiter = undefined;
        reject(new Error('Timed out waiting for the handoff note'));
      }, timeoutMs);
      timer.unref?.();
      state.waiter = {
        started: false,
        resolve: (text) => {
          clearTimeout(timer);
          state.waiter = undefined;
          resolve(text);
        },
        reject: (err) => {
          clearTimeout(timer);
          state.waiter = undefined;
          reject(err);
        },
      };
      try {
        this.options.manager.enqueueMessage(sessionId, HANDOFF_NOTE_PROMPT, undefined, 'handoff');
      } catch (err) {
        state.waiter.reject(err as Error);
      }
    });
  }

  async handoff(sessionId: string, opts: HandoffRequest = {}): Promise<HandoffResponse> {
    const info = this.options.manager.getHandoffInfo(sessionId);
    const state = this.state(sessionId);
    if (state.inProgress) throw new HandoffConflictError();
    state.inProgress = true;
    try {
      let note = (opts.note ?? state.pendingNote)?.trim();
      if (!note) {
        note = (await this.awaitNote(sessionId, state)).trim();
        if (!note) throw new Error('The agent returned an empty handoff note');
      }
      const agent = opts.agent ?? info.agent;
      const notePath = await this.persistNote(info, agent, note);
      const sameAgent = agent === info.agent;
      const billingMode = opts.billingMode ?? (agent === 'native' ? info.billingMode : undefined);
      const created = await this.options.manager.createSession({
        agent,
        cwd: info.cwd,
        handoffFromSessionId: sessionId,
        ...((opts.model ?? (sameAgent ? info.model : undefined)) ? { model: opts.model ?? info.model } : {}),
        ...((opts.effort ?? (sameAgent ? info.effort : undefined)) ? { effort: opts.effort ?? info.effort } : {}),
        ...(billingMode && agent === 'native' ? { billingMode } : {}),
      });
      this.options.manager.sendMessage(
        created.sessionId,
        `${note}\n\n---\nContinue from here. (Handoff from a previous Helm session; full note saved at ${notePath}.)`,
      );
      state.pendingNote = undefined;
      state.suggested = false;
      state.suggestedNote = false;
      this.options.manager.emitSessionEvent(sessionId, { type: 'handoff_completed', newSessionId: created.sessionId, notePath });
      return { sessionId: created.sessionId, notePath };
    } catch (err) {
      try {
        this.options.manager.emitSessionEvent(sessionId, { type: 'handoff_failed', error: (err as Error).message });
      } catch {
        // Session may be gone.
      }
      throw err;
    } finally {
      state.inProgress = false;
    }
  }

  private async persistNote(info: HandoffSessionInfo, agent: AgentType, note: string): Promise<string> {
    const project = sanitizeProjectName(path.basename(info.projectCwd || info.cwd));
    const dir = path.join(this.getVaultPath(), 'Progetti', project);
    await fs.mkdir(dir, { recursive: true });
    const notePath = path.join(dir, 'handoff.md');
    await fs.writeFile(notePath, note.endsWith('\n') ? note : `${note}\n`, 'utf8');
    const d = (this.options.now ?? (() => new Date()))();
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    await fs.appendFile(path.join(dir, 'handoff-log.md'), `- ${stamp} — ${noteTitle(note)} (${agent})\n`, 'utf8');
    return notePath;
  }
}
