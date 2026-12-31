import crypto from 'node:crypto';
import path from 'node:path';
import type { AgentType, ImageAttachment, SendSideResponse, SideAgentInfo } from '@tillr/shared';
import type { AgentAdapter, AgentProcess } from '../adapters/types.js';
import {
  CheckpointStore, defaultWorktreesRoot, delegationChangedFiles, delegationDiff, removeDelegationWorktree, type SnapshotWorktree,
} from '../checkpoints.js';
import { SessionBusyError, SessionNotFoundError, type SessionManager } from '../sessions/sessionManager.js';
import { FinalText, spawnChildAgent, type ChildMcpHost } from './childAgent.js';
import { buildSidePrompt, buildSideTranscript, MAX_REPORT_SUMMARY_CHARS } from './sideContext.js';

export const MAX_RUNNING_SIDE_AGENTS = 3;

type FinishStatus = Exclude<SideAgentInfo['status'], 'running'>;

interface SideRecord {
  id: string;
  sessionId: string;
  agent: AgentType;
  /** Set once the child accepted the message. */
  info?: SideAgentInfo;
  /** The session was removed or rewound while the child was starting. */
  aborted?: 'removed' | 'rewind';
  settled: boolean;
  completed: boolean;
  /** No report for the main agent. */
  silent?: boolean;
  process?: AgentProcess;
  worktree?: SnapshotWorktree & { branch: string };
  release?: () => void;
  finish?: (status: FinishStatus, error?: string) => void;
  done?: Promise<void>;
  /** Resolves once the child was launched or its startup was cleaned up. */
  startup?: Promise<void>;
}

export interface SideAgentManagerOptions {
  /** Rules prepended to the task, because side agents have no runtime gate (GitHub approvals). */
  getTaskGuardrail?: (parentSessionId: string) => Promise<string | undefined>;
  adapters: Record<AgentType, AgentAdapter>;
  sessions: SessionManager;
  tillrMcp?: ChildMcpHost;
  /** An agy process started by `delegate` is running. */
  isAgyBusy?: () => boolean;
  checkpoints?: CheckpointStore;
  worktreesRoot?: string;
  progressThrottleMs?: number;
  maxOutputChars?: number;
  maxFinishedRecords?: number;
}

/** Runs "Send now" messages in agents parallel to the session's main turn, without touching it. */
export class SideAgentManager {
  private readonly records = new Map<string, SideRecord>();
  private readonly checkpoints: CheckpointStore;
  private readonly root: string;
  private readonly progressThrottleMs: number;
  private readonly maxOutputChars: number;
  private readonly maxFinishedRecords: number;

  constructor(private readonly options: SideAgentManagerOptions) {
    this.checkpoints = options.checkpoints ?? new CheckpointStore();
    this.root = options.worktreesRoot ?? defaultWorktreesRoot();
    this.progressThrottleMs = options.progressThrottleMs ?? 1000;
    this.maxOutputChars = options.maxOutputChars ?? 20_000;
    this.maxFinishedRecords = options.maxFinishedRecords ?? 50;
    options.sessions.attachSideAgents(this);
    options.sessions.onSessionRemoved((sessionId) => this.forgetSession(sessionId));
  }

  private active(sessionId?: string): SideRecord[] {
    return [...this.records.values()].filter((r) => !r.completed && (sessionId === undefined || r.sessionId === sessionId));
  }

  hasRunning(sessionId: string): boolean {
    return this.active(sessionId).length > 0;
  }

  get agyBusy(): boolean {
    return this.active().some((r) => r.agent === 'agy');
  }

  /** This daemon run started it, so its log is not an orphan even if the finish event is still pending. */
  knows(sideId: string): boolean {
    return this.records.has(sideId);
  }

  list(sessionId: string): SideAgentInfo[] {
    return [...this.records.values()].flatMap((r) => (r.sessionId === sessionId && r.info ? [{ ...r.info }] : []));
  }

  async start(sessionId: string, text: string, images?: ImageAttachment[]): Promise<SendSideResponse> {
    const sessions = this.options.sessions;
    const parent = sessions.getSideParent(sessionId);
    if (!parent) throw new SessionNotFoundError(sessionId);
    if (parent.rewinding) throw new SessionBusyError();
    sessions.checkMessage(sessionId, images);
    const fallback = (reason?: string): SendSideResponse => ({
      ...sessions.queueOrSend(sessionId, text, images),
      ...(reason ? { reason } : {}),
    });
    if (!parent.running) return fallback();
    if (this.active(sessionId).length >= MAX_RUNNING_SIDE_AGENTS) {
      return fallback(`Already running ${MAX_RUNNING_SIDE_AGENTS} parallel messages`);
    }
    const agent = parent.agent;
    if (agent === 'agy' && (this.options.isAgyBusy?.() || this.agyBusy)) {
      return fallback('agy cannot safely run another parallel process right now');
    }

    const id = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
    const record: SideRecord = { id, sessionId, agent, settled: false, completed: false };
    this.records.set(id, record);
    let started!: () => void;
    record.startup = new Promise<void>((resolve) => { started = resolve; });
    const checkAbort = () => {
      if (record.aborted === 'removed') throw new SessionNotFoundError(sessionId);
      if (record.aborted === 'rewind') throw new SessionBusyError();
    };
    try {
      const release = sessions.reserveExternalProcess(sessionId);
      if (!release) throw new Error('Maximum concurrent agent processes reached');
      record.release = release;
      const events = await sessions.getSideContextEvents(sessionId);
      checkAbort();
      const branch = `helm/side-${id}`;
      const snapshot = await this.checkpoints.createSnapshotWorktree(parent.cwd, path.join(this.root, `side-${id}`), branch);
      if (snapshot) record.worktree = { ...snapshot, branch };
      const guardrail = await this.options.getTaskGuardrail?.(sessionId);
      checkAbort();
      // Read again: permissions may have been tightened while the worktree was being created.
      const current = sessions.getSideParent(sessionId);
      if (!current) throw new SessionNotFoundError(sessionId);
      const transcript = buildSideTranscript(events, current.running);
      const sidePrompt = buildSidePrompt(transcript, text, Boolean(snapshot));
      const side = this.launch(record, current, guardrail ? `${guardrail}\n\n${sidePrompt}` : sidePrompt, text, images);
      return { outcome: 'started', side, queue: sessions.getQueue(sessionId) };
    } catch (error) {
      await this.abandon(record);
      checkAbort();
      return fallback((error as Error).message);
    } finally {
      started();
    }
  }

  /** Spawns the child and hands it the message; throws if it was not accepted. */
  private launch(
    record: SideRecord,
    parent: NonNullable<ReturnType<SessionManager['getSideParent']>>,
    prompt: string,
    text: string,
    images?: ImageAttachment[],
  ): SideAgentInfo {
    const { sessionId, id, agent } = record;
    const childSessionId = `side-${id}`;
    const emit = this.options.sessions.emitSessionEvent.bind(this.options.sessions);
    const summary = new FinalText();
    let output = '';
    let separate = false;
    let lastError: string | undefined;
    let lastProgressAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let announce!: () => void;
    const announced = new Promise<void>((resolve) => { announce = resolve; });
    const emitFinished = this.options.sessions.sideFinisher(sessionId);

    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (record.settled || !record.info) return;
      lastProgressAt = Date.now();
      record.info.output = output;
      emit(sessionId, { type: 'side_progress', id, output });
    };

    record.finish = (status, error) => {
      if (record.settled) return;
      record.settled = true;
      clearTimeout(timer);
      this.stopChild(record);
      record.done = announced.then(async () => {
        const info = record.info!;
        const worktree = record.worktree;
        if (worktree) {
          try {
            info.filesChanged = (await delegationChangedFiles(worktree.worktreePath, worktree.baseSha)).length;
            if (info.filesChanged === 0) {
              await removeDelegationWorktree(worktree.worktreePath, worktree.branch);
              record.worktree = undefined;
              delete info.worktreePath;
              delete info.branch;
            }
          } catch (err) {
            console.warn(`[side] ${id}: could not finalize the worktree:`, (err as Error).message);
          }
        }
        info.status = status;
        info.output = output;
        info.endedAt = new Date().toISOString();
        if (error) info.error = error;
        const report = summary.value || error || '';
        // Recorded in the log, so an undelivered report survives a restart.
        if (!record.silent) info.reportSummary = report.slice(0, MAX_REPORT_SUMMARY_CHARS);
        const written = emitFinished({ ...info });
        if (!record.silent) {
          this.options.sessions.addSideReport(sessionId, {
            id,
            message: text,
            status,
            summary: report,
            ...(info.branch ? { branch: info.branch } : {}),
          });
        }
        await written;
        record.completed = true;
        this.evictFinished();
      });
    };

    const child = spawnChildAgent({
      adapter: this.options.adapters[agent],
      agent,
      childSessionId,
      parentSessionId: sessionId,
      cwd: record.worktree?.cwd ?? parent.cwd,
      parent: parent.spawn,
      mcp: this.options.tillrMcp,
      detached: true,
      extra: parent.spawn,
    });
    record.process = child;
    child.onEvent((event) => {
      if (record.settled) return;
      if (event.type === 'text_delta') {
        summary.add(event.text);
        output = `${output}${separate && output ? '\n\n' : ''}${event.text}`.slice(-this.maxOutputChars);
        separate = false;
        const wait = lastProgressAt + this.progressThrottleMs - Date.now();
        if (wait <= 0) flush();
        else if (!timer) {
          timer = setTimeout(flush, wait);
          timer.unref?.();
        }
      } else if (event.type === 'tool_use' || event.type === 'tool_result') {
        summary.toolActivity();
        separate = true;
      } else if (event.type === 'error') {
        lastError = event.message;
      } else if (event.type === 'turn_complete') {
        record.finish!(lastError ? 'failed' : 'done', lastError);
      }
    });
    child.onExit((code, signal) => {
      // Exiting before turn_complete is never a success.
      record.finish!('failed', lastError ?? `Parallel ${agent} process exited ${signal ? `with ${signal}` : `with code ${code}`}`);
    });
    child.sendUserMessage(prompt, images);

    record.info = {
      id,
      sessionId,
      agent,
      text,
      status: 'running',
      startedAt: new Date().toISOString(),
      output: '',
      isolated: Boolean(record.worktree),
      ...(record.worktree ? { branch: record.worktree.branch, worktreePath: record.worktree.worktreePath } : {}),
    };
    const started = { ...record.info };
    emit(sessionId, { type: 'side_started', side: started });
    // Anything the child said while accepting the message.
    if (output) flush();
    announce();
    return { ...started };
  }

  private stopChild(record: SideRecord): void {
    try { record.process?.kill(); } catch { /* already gone */ }
    this.options.tillrMcp?.unregisterSession(`side-${record.id}`);
    record.release?.();
    record.release = undefined;
  }

  private async abandon(record: SideRecord): Promise<void> {
    record.settled = true;
    this.stopChild(record);
    if (record.worktree) {
      await removeDelegationWorktree(record.worktree.worktreePath, record.worktree.branch).catch(() => undefined);
    }
    record.completed = true;
    this.records.delete(record.id);
  }

  private find(sessionId: string, sideId: string): SideRecord | undefined {
    const record = this.records.get(sideId);
    return record?.sessionId === sessionId && record.info ? record : undefined;
  }

  async cancel(sessionId: string, sideId: string): Promise<boolean> {
    const record = this.find(sessionId, sideId);
    if (!record || record.settled) return false;
    record.finish?.('cancelled');
    await record.done;
    return true;
  }

  async diff(sessionId: string, sideId: string): Promise<string | null> {
    const worktree = this.find(sessionId, sideId)?.worktree;
    return worktree ? delegationDiff(worktree.worktreePath, worktree.baseSha) : null;
  }

  async discard(sessionId: string, sideId: string): Promise<boolean> {
    const record = this.find(sessionId, sideId);
    if (!record?.worktree || !record.completed) return false;
    await removeDelegationWorktree(record.worktree.worktreePath, record.worktree.branch);
    record.worktree = undefined;
    delete record.info!.worktreePath;
    delete record.info!.branch;
    this.options.sessions.dropSideReportBranch(sessionId, sideId);
    return true;
  }

  /** Stops the session's side agents before its files are rewound. */
  async cancelForRewind(sessionId: string): Promise<void> {
    const records = [...this.records.values()].filter((r) => r.sessionId === sessionId);
    for (const record of records) {
      record.silent = true;
      if (!record.info) record.aborted = 'rewind';
      else record.finish?.('cancelled', 'Cancelled by rewind');
    }
    // A starting one may still be running git commands: wait until it has cleaned up.
    await Promise.all(records.map((r) => (r.info ? r.done : r.startup)));
  }

  private forgetSession(sessionId: string): void {
    for (const [id, record] of this.records) {
      if (record.sessionId !== sessionId) continue;
      record.silent = true;
      if (!record.info) {
        record.aborted = 'removed';
        this.records.delete(id);
        continue;
      }
      record.finish?.('cancelled', 'Parent session closed');
      // Stay known until the finish event is logged, so history does not take it for an interruption.
      void record.done?.finally(() => this.records.delete(id));
    }
  }

  /** Daemon shutdown: kills the children. The log keeps them open, so a restart reports them as interrupted. */
  shutdown(): void {
    for (const record of this.active()) {
      record.settled = true;
      record.aborted = 'removed';
      this.stopChild(record);
    }
  }

  private evictFinished(): void {
    const finished = [...this.records].filter(([, record]) => record.completed);
    for (const [id] of finished.slice(0, Math.max(0, finished.length - this.maxFinishedRecords))) this.records.delete(id);
  }
}
