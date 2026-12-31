import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  looksLikeUsageLimit,
  type AgentType,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type EffortLevel,
  type HandoffConfig,
  type HandoffRequest,
  type NativeBillingMode,
  type StreamEventPayload,
  type SubagentInfo,
} from '@tillr/shared';
import { normalizeHandoffConfig, type DaemonConfig } from './config.js';
import type { HandoffActivity, SessionEventContext } from './sessions/sessionManager.js';

export const HANDOFF_NOTE_PROMPT =
  "Write a handoff note of at most 25 lines for a fresh session continuing this work: goal, current state, decisions taken, open points, next step, files touched. Plain Markdown, start with a one-line '# <title>' heading, no code.";

const NOTE_TIMEOUT_MS = 5 * 60_000;
/** How long an automatic handoff waits for running tasks: a dev server or a watcher may never end. */
const TASK_WAIT_MS = 10 * 60_000;
/** Longer than the time Claude takes to resume after its last task reports. */
const TASK_SETTLE_MS = 4_000;
const TASK_POLL_MS = 250;
const MAX_LISTED_TASKS = 20;

export interface HandoffResult {
  sessionId: string;
  notePath: string;
}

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
  requireApprovals?: boolean;
  requireApprovalForExternalGithub?: boolean;
}

export interface HandoffManagerSessions {
  addEventHook(hook: (ctx: SessionEventContext, event: StreamEventPayload) => void): () => void;
  addSessionRemovedHook?(hook: (sessionId: string) => void): () => void;
  addAutoTurnGate?(gate: (sessionId: string) => boolean): () => void;
  recheckAutoTurn?(sessionId: string, options?: { handoffAbandoned?: boolean }): void;
  emitSessionEvent(sessionId: string, event: StreamEventPayload): void;
  enqueueMessage(sessionId: string, text: string, images?: undefined, source?: 'user' | 'supervisor' | 'handoff'): unknown;
  removeQueuedMessage(sessionId: string, queueId: string): { removed: boolean };
  sendMessage(sessionId: string, text: string, images?: undefined, source?: 'user' | 'supervisor' | 'handoff'): void;
  createSession(req: CreateSessionRequest): Promise<CreateSessionResponse>;
  getHandoffInfo(sessionId: string): HandoffSessionInfo;
  getHandoffActivity?(sessionId: string): HandoffActivity;
}

export interface HandoffManagerOptions {
  manager: HandoffManagerSessions;
  /** Live daemon config (read on every use so REST updates apply immediately). */
  getConfig: () => Pick<DaemonConfig, 'handoff' | 'obsidianVaultPath'>;
  noteTimeoutMs?: number;
  taskWaitMs?: number;
  homeDir?: string;
  now?: () => Date;
}

interface NoteWaiter {
  started: boolean;
  resolve: (text: string) => void;
  reject: (err: Error) => void;
}

/** An automatic handoff that is due but waits for the chat's running tasks. */
interface DeferredHandoff {
  deadline: number;
  /** Not before this time, so an agent about to handle a task result is not cut off. */
  notBefore: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface SessionState {
  suggested: boolean;
  suggestedNote: boolean;
  pendingNote?: string;
  waiter?: NoteWaiter;
  inProgress: boolean;
  deferred?: DeferredHandoff;
  /** The handoff in progress was given up: it must not start a new chat. */
  aborted?: boolean;
  /** A handoff completed: never suggest or start another one for this session. */
  handedOff: boolean;
  /** A note turn outlived its timeout: `expected` = not started yet, `active` = running. Swallowed when it completes. */
  lateNoteTurn?: 'expected' | 'active';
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

function taskLines(tasks: SubagentInfo[]): string {
  const lines = tasks.slice(0, MAX_LISTED_TASKS).map((task) => {
    const name = task.name.replace(/\s+/g, ' ').trim().slice(0, 200);
    const kind = task.kind === 'background' ? 'background task' : (task.kind ?? 'subagent');
    return `- ${name} (${kind}${task.outputFile ? `, output file: ${task.outputFile}` : ''})`;
  });
  if (tasks.length > MAX_LISTED_TASKS) lines.push(`- and ${tasks.length - MAX_LISTED_TASKS} more`);
  return lines.join('\n');
}

/** Tells the new chat what happened to the tasks of the old one, which the note may describe as running. */
export function handoffTasksText(stopped: SubagentInfo[], running: SubagentInfo[]): string {
  let text = '';
  if (stopped.length > 0) {
    text +=
      '\n\nThese tasks of the previous session were stopped before they finished, even if the note says they are running. ' +
      `Check how far they got and restart the ones still needed:\n\n${taskLines(stopped)}`;
  }
  if (running.length > 0) {
    text +=
      '\n\nThese tasks are still running in the previous session. You will not be notified when they finish, ' +
      `so check their results yourself:\n\n${taskLines(running)}`;
  }
  return text;
}

const ABORTED_MESSAGE = 'The handoff was cancelled';

export class HandoffManager {
  private readonly states = new Map<string, SessionState>();
  private readonly removeHook: () => void;
  private readonly removeSessionHook?: () => void;
  private readonly removeGate?: () => void;
  private stopsChatOnHandoff: (sessionId: string) => boolean = () => false;

  constructor(private readonly options: HandoffManagerOptions) {
    this.removeHook = options.manager.addEventHook((ctx, event) => this.onEvent(ctx, event));
    this.removeSessionHook = options.manager.addSessionRemovedHook?.((id) => this.forget(id));
    this.removeGate = options.manager.addAutoTurnGate?.((id) => {
      const state = this.states.get(id);
      return Boolean(state && (state.inProgress || state.handedOff || state.waiter || state.lateNoteTurn));
    });
  }

  /** Tells which chats are stopped once their handoff completes (scheduled runs). */
  setStopsChatOnHandoff(check: (sessionId: string) => boolean): void {
    this.stopsChatOnHandoff = check;
  }

  /** A handoff is running or waiting for tasks to finish; when it succeeds the new chat takes over. */
  isInProgress(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    return Boolean(state && (state.inProgress || state.deferred || state.waiter || state.lateNoteTurn));
  }

  /** Gives up a handoff in progress before its new chat starts working. */
  abort(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (state?.deferred) this.dropDeferred(state);
    if (!state?.inProgress) return;
    state.aborted = true;
    state.waiter?.reject(new Error(ABORTED_MESSAGE));
  }

  dispose(): void {
    this.removeHook();
    this.removeSessionHook?.();
    this.removeGate?.();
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
      state = { suggested: false, suggestedNote: false, inProgress: false, handedOff: false };
      this.states.set(sessionId, state);
    }
    return state;
  }

  private forget(sessionId: string): void {
    const state = this.states.get(sessionId);
    clearTimeout(state?.deferred?.timer);
    if (state) state.deferred = undefined;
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
    let state = this.states.get(ctx.sessionId);
    if (!state) {
      // Only a turn_complete can start anything; never create state for other events.
      if (event.type !== 'turn_complete') return;
      state = this.state(ctx.sessionId);
    }
    const waiter = state.waiter;
    if (!waiter && state.lateNoteTurn) {
      if (event.type === 'user_message' && event.source === 'handoff') state.lateNoteTurn = 'active';
      else if (state.lateNoteTurn === 'active' && (event.type === 'turn_complete' || event.type === 'turn_interrupted')) {
        state.lateNoteTurn = undefined;
        this.options.manager.recheckAutoTurn?.(ctx.sessionId, { handoffAbandoned: true });
        return;
      }
    }
    if (waiter) {
      if (event.type === 'user_message' && event.source === 'handoff') waiter.started = true;
      else if (waiter.started && event.type === 'turn_complete') waiter.resolve(ctx.lastAssistantText);
      else if (waiter.started && event.type === 'turn_interrupted') waiter.reject(new Error('Note turn was interrupted'));
      return;
    }
    if (state.deferred && event.type === 'status_change') {
      // A new turn makes a recorded note outdated, unless the agent records another one during it.
      if (event.status === 'running') state.pendingNote = undefined;
      // `idle` without turn_complete: the chat was stopped, so it must not go on by itself.
      else this.dropDeferred(state);
      return;
    }
    if (event.type !== 'turn_complete' || ctx.rewinding || state.inProgress || state.handedOff) return;
    const config = this.getConfig();
    if (config.mode === 'off') return;
    if (state.pendingNote !== undefined) {
      if (state.suggestedNote) return;
      state.suggestedNote = true;
      state.suggested = true;
      if (config.mode === 'auto') this.runAutoWhenSettled(ctx.sessionId, state);
      else this.options.manager.emitSessionEvent(ctx.sessionId, { type: 'handoff_suggested', reason: 'agent', note: state.pendingNote });
      return;
    }
    if (state.suggested) return;
    if (!event.contextTokens) return;
    const pct = event.contextWindow ? (event.contextTokens / event.contextWindow) * 100 : undefined;
    const pctHit = pct !== undefined && pct >= config.thresholdPct;
    const tokensHit = config.thresholdTokens !== undefined && event.contextTokens >= config.thresholdTokens;
    if (!pctHit && !tokensHit) return;
    state.suggested = true;
    if (config.mode === 'auto') this.runAutoWhenSettled(ctx.sessionId, state);
    else {
      this.options.manager.emitSessionEvent(ctx.sessionId, {
        type: 'handoff_suggested',
        reason: 'context',
        contextTokens: event.contextTokens,
        ...(pct !== undefined ? { contextPct: Math.round(pct) } : {}),
      });
    }
  }

  /** Starts the automatic handoff once the chat's tasks finished and the agent handled them, or after a limit. */
  private runAutoWhenSettled(sessionId: string, state: SessionState): void {
    if (state.deferred) return;
    if (!this.options.manager.getHandoffActivity?.(sessionId).busy) {
      this.runAuto(sessionId, { note: state.pendingNote });
      return;
    }
    const deferred: DeferredHandoff = { deadline: Date.now() + (this.options.taskWaitMs ?? TASK_WAIT_MS), notBefore: 0 };
    state.deferred = deferred;
    const check = () => {
      if (state.deferred !== deferred) return;
      if (this.getConfig().mode !== 'auto') {
        this.dropDeferred(state);
        return;
      }
      const now = Date.now();
      const activity = this.options.manager.getHandoffActivity?.(sessionId);
      if (activity?.busy) deferred.notBefore = now + TASK_SETTLE_MS;
      // The limit is for tasks: a running turn is never cut short.
      if (!activity?.turnRunning && (now >= deferred.notBefore || now >= deferred.deadline)) {
        this.runAuto(sessionId, { note: state.pendingNote });
        return;
      }
      deferred.timer = setTimeout(check, TASK_POLL_MS);
      deferred.timer.unref?.();
    };
    check();
  }

  /** Forgets a waiting handoff; the next completed turn may ask for one again. */
  private dropDeferred(state: SessionState): void {
    clearTimeout(state.deferred?.timer);
    state.deferred = undefined;
    state.pendingNote = undefined;
    state.suggested = false;
    state.suggestedNote = false;
  }

  private runAuto(sessionId: string, opts: HandoffRequest): void {
    this.handoff(sessionId, opts).catch((err) => {
      if (err instanceof HandoffConflictError) return;
      console.warn(`[handoff] ${sessionId}: auto handoff failed:`, (err as Error).message);
    });
  }

  private awaitNote(sessionId: string, state: SessionState): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const timeoutMs = this.options.noteTimeoutMs ?? NOTE_TIMEOUT_MS;
      let queueId: string | undefined;
      const timer = setTimeout(() => {
        const started = state.waiter?.started ?? false;
        state.waiter = undefined;
        let removed = false;
        if (!started && queueId) {
          try {
            removed = this.options.manager.removeQueuedMessage(sessionId, queueId).removed;
          } catch {
            removed = false;
          }
        }
        if (!removed) state.lateNoteTurn = started ? 'active' : 'expected';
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
        const res = this.options.manager.enqueueMessage(sessionId, HANDOFF_NOTE_PROMPT, undefined, 'handoff') as
          | { queued?: boolean; item?: { id: string } }
          | undefined;
        queueId = res?.queued ? res.item?.id : undefined;
      } catch (err) {
        state.waiter.reject(err as Error);
      }
    });
  }

  /** Validates synchronously (unknown session, conflict) then runs the handoff in the background. */
  start(sessionId: string, opts: HandoffRequest = {}): void {
    const { info, state } = this.begin(sessionId);
    this.execute(sessionId, info, state, opts).catch((err) => {
      console.warn(`[handoff] ${sessionId}: handoff failed:`, (err as Error).message);
    });
  }

  async handoff(sessionId: string, opts: HandoffRequest = {}): Promise<HandoffResult> {
    const { info, state } = this.begin(sessionId);
    return this.execute(sessionId, info, state, opts);
  }

  private begin(sessionId: string): { info: HandoffSessionInfo; state: SessionState } {
    const info = this.options.manager.getHandoffInfo(sessionId);
    const state = this.state(sessionId);
    if (state.inProgress) throw new HandoffConflictError();
    clearTimeout(state.deferred?.timer);
    state.deferred = undefined;
    state.inProgress = true;
    state.aborted = false;
    return { info, state };
  }

  private async execute(sessionId: string, info: HandoffSessionInfo, state: SessionState, opts: HandoffRequest): Promise<HandoffResult> {
    // Read now: a note turn makes the chat forget the tasks that were already stopped.
    const stoppedEarlier = this.options.manager.getHandoffActivity?.(sessionId).stopped ?? [];
    try {
      let note = (opts.note ?? state.pendingNote)?.trim();
      if (!note) {
        note = (await this.awaitNote(sessionId, state)).trim();
        if (!note) throw new Error('The agent returned an empty handoff note');
        if (looksLikeUsageLimit(note)) throw new Error('The agent hit its usage limit and could not write the handoff note');
      }
      const agent = opts.agent ?? info.agent;
      const notePath = await this.persistNote(info, agent, note);
      if (state.aborted) throw new Error(ABORTED_MESSAGE);
      const sameAgent = agent === info.agent;
      const model = opts.model ?? (sameAgent ? info.model : undefined);
      // Inherit the old effort only when the model is inherited too: a new model may not support it.
      const effort = opts.effort ?? (sameAgent && opts.model === undefined ? info.effort : undefined);
      const billingMode = opts.billingMode ?? (agent === 'native' ? info.billingMode : undefined);
      const created = await this.options.manager.createSession({
        agent,
        cwd: info.projectCwd || info.cwd,
        handoffFromSessionId: sessionId,
        ...(info.requireApprovals ? { requireApprovals: true } : {}),
        ...(info.requireApprovalForExternalGithub ? { requireApprovalForExternalGithub: true } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(billingMode && agent === 'native' ? { billingMode } : {}),
      });
      if (state.aborted) throw new Error(ABORTED_MESSAGE);
      const nextRequest = opts.nextRequest?.trim();
      const activity = this.options.manager.getHandoffActivity?.(sessionId);
      const left = activity?.running ?? [];
      // Include tasks that died with their process while the handoff was running.
      const stopped = [...new Map([...stoppedEarlier, ...(activity?.stopped ?? [])].map((task) => [task.id, task])).values()];
      const stops = this.stopsChatOnHandoff(sessionId);
      this.options.manager.sendMessage(
        created.sessionId,
        `${note}\n\n---\nContinue from here. (Handoff from a previous tillr session; full note saved at ${notePath}.)` +
          handoffTasksText(stops ? [...stopped, ...left] : stopped, stops ? [] : left) +
          (nextRequest ? `\n\nThe user's next request:\n\n${nextRequest}` : ''),
      );
      state.pendingNote = undefined;
      state.handedOff = true;
      this.options.manager.emitSessionEvent(sessionId, {
        type: 'handoff_completed',
        newSessionId: created.sessionId,
        notePath,
        agent,
        ...(model ? { model } : {}),
      });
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
      // A late note turn keeps the gate closed until it is swallowed.
      if (!state.handedOff && !state.lateNoteTurn) {
        this.options.manager.recheckAutoTurn?.(sessionId, { handoffAbandoned: true });
      }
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
