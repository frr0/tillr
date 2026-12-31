import crypto from 'node:crypto';
import path from 'node:path';
import type {
  MessageSource,
  AgentType,
  SessionBrowserStatus,
  NativeBillingMode,
  CheckpointListItem,
  ClaudePermissionMode,
  CreateSessionRequest,
  RewindSessionResponse,
  CreateSessionResponse,
  EffortLevel,
  EnqueueMessageResponse,
  ImageAttachment,
  InterruptSendResponse,
  QueuedMessage,
  HarnessEvent,
  SideAgentInfo,
  SubagentInfo,
  TurnInterruption,
  RemoveQueuedResponse,
  SequencedEvent,
  SessionSettingsResponse,
  StreamEventPayload,
  UpdateSessionRequest,
} from '@tillr/shared';
import type { AgentAdapter, AgentProcess } from '../adapters/types.js';
import type { ChromeChatStore } from '../chromeChats.js';
import { MODEL_RESET_AGENTS, type ModelResetStore } from '../modelReset.js';
import type { BrowserBridge } from '../browserBridge.js';
import type { BrowserGrantState, BrowserGrantStore } from '../browserGrants.js';
import type { TillrChatRegistry } from '../tillrChats.js';
import {
  autoAllowRules,
  configuredManagedMcp,
  disabledManagedMcpIds,
  MANAGED_MCP_ENGINES,
  resolveManagedMcp,
  type ManagedMcpServers,
} from '../managedMcp.js';
import type { TillrMcpHost } from '../tillrMcp/host.js';
import { validateProjectCwd } from '../projects.js';
import { WorktreeProjectStore } from '../worktreeProjects.js';
import type { TurnStore } from '../turnStore.js';
import type { ExternalGateStore } from './externalGateStore.js';
import type { HarnessEventLog } from '../harnessLog.js';
import type { DaemonConfig } from '../config.js';
import { CheckpointStore, createSessionWorktree, defaultWorktreesRoot, MAX_CHECKPOINT_LABEL_LENGTH } from '../checkpoints.js';
import { validateImages as validateNativeImages } from '../native/nativeImages.js';
import {
  AUTO_REPORT_TEXT,
  capSideReports,
  loggedInterruptedSides,
  orphanedSides,
  resolvedSideContext,
  restoreSideReports,
  withSideClosureLock,
  withSideReports,
  type SideReport,
} from '../delegation/sideContext.js';
import type { SideAgentManager } from '../delegation/sideAgentManager.js';
import { findClaudeResumeMessageId } from '../history/claudeHistory.js';
import { APPROVAL_CAPABLE_AGENTS, DEFAULT_PERMISSION_POLICY, type PermissionPolicy } from '@tillr/shared';

const MAX_PENDING_LOG_EVENTS = 5000;

export interface SessionEventContext {
  sessionId: string;
  agent: AgentType;
  cwd: string;
  projectCwd?: string;
  conversationId?: string;
  lastAssistantText: string;
  rewinding: boolean;
}

export type SessionEventHook = (ctx: SessionEventContext, event: StreamEventPayload) => void;

interface BufferedEvent {
  firstSeq: number;
  event: SequencedEvent;
  /** For coalesced text_delta / thinking_delta runs: endOffsets[i] is the string end offset after seq (firstSeq + i). */
  endOffsets?: number[];
}

interface ManagedSession {
  sessionId: string;
  agent: AgentType;
  cwd: string;
  projectCwd: string;
  conversationId?: string;
  /** Event-log branch remains stable across Claude's generated fork id. */
  harnessConversationId?: string;
  harnessRehome?: {
    source: string;
    destination: string;
    events: Array<{ event: StreamEventPayload; ts: number; sessionSeq: number }>;
    done: Promise<void>;
  };
  resumeConversationId?: string;
  permissionMode?: ClaudePermissionMode;
  model?: string;
  /** The model was cleared from an explicit value: the CLI must be told to use the default. */
  modelReset?: boolean;
  /** Conversation id last written to the model reset store. */
  modelResetPersistedId?: string;
  chrome: boolean;
  /** Conversation id last written to the chrome store as on. */
  chromePersistedId?: string;
  effort?: EffortLevel;
  disableSkills: boolean;
  safeMode: boolean;
  billingMode?: NativeBillingMode;
  enabledMcps?: string[];
  /** Skills turned off for this chat only. */
  disabledSkillIds?: string[];
  status: 'running' | 'idle';
  rewinding: boolean;
  process: AgentProcess | null;
  events: BufferedEvent[];
  queue: QueuedMessage[];
  subagents: SubagentInfo[];
  nextSeq: number;
  currentTurnStartSeq: number;
  lastAssistantText: string;
  listeners: Set<(ev: SequencedEvent) => void>;
  warnedIdleEventTypes: Set<string>;
  lastActivityAt: number;
  lastCompletedCheckpoint?: { tree: string };
  /** A turn is running and has not completed, been cancelled or been reported as failed. */
  turnOpen: boolean;
  /** Error events seen since the turn started. */
  turnErrors: number;
  /** Conversation id the open turn is recorded under in the turn store. */
  turnRecordedId?: string;
  /** Stable checkpoint namespace: remains the same when Claude forks to a new conversation id. */
  checkpointKey: string;
  checkpointPrompts: Map<number, string>;
  checkpointHarnessSeq: Map<number, { conversationId: string; seq: number }>;
  turnCheckpoint?: { seq: number; tree: string; token: number };
  turnToken: number;
  resumeAtMessageId?: string;
  forkSession?: boolean;
  worktreePath?: string;
  worktreeBranch?: string;
  handoffFromSessionId?: string;
  /** Sticky: see `CreateSessionRequest.requireApprovals`. */
  requireApprovals?: boolean;
  /** Sticky: GitHub items opened by someone else need the user's approval. */
  externalGithubGated?: boolean;
  /** Conversation id the gate was last stored for. */
  externalGatePersistedId?: string;
  /** The running process was spawned with the approval restriction in place. */
  processRestricted?: boolean;
  /** The Browser grant of this chat. */
  browserTools?: boolean;
  /** A browser call was made: the approval restriction stays for good. */
  browserUsed?: boolean;
  /** The stored grant could not be read: approvals are required. */
  browserUnknown?: boolean;
  /** Changes of the grant asked so far, so a slow enable never overrides a later revoke. */
  browserGeneration?: number;
  /** State last written to the grant store, per conversation id. */
  browserPersisted: Map<string, string>;
  /** Last `browser_status` announced. */
  browserStatus?: string;
  /** The running process was spawned with the browser tools. */
  processBrowserTools?: boolean;
  /** Effort the running process was spawned with. */
  processEffort?: EffortLevel;
  /** `effortPending` last sent in a `session_settings` event. */
  announcedEffortPending?: boolean;
  /** Side agent results; those without `deliveredSeq` have not reached the main agent. */
  sideReports?: SideReport[];
  /** The user stopped the turn, it failed, or the agent asked something: no automatic turn until a new message. */
  autoHeld?: boolean;
  /** Approvals and questions still waiting for an answer. */
  openRequests?: Set<string>;
  autoTurnTimer?: ReturnType<typeof setTimeout>;
  /** A handoff note turn ran and the handoff has not been given up: no automatic turn. */
  handoffHeld?: boolean;
  /** Side agents cut off by a daemon restart, reported as failed. */
  interruptedSides?: SideAgentInfo[];
}

export interface SessionManagerOptions {
  /** Maximum number of buffered entries (coalesced delta runs count as 1 entry). */
  maxBufferSize?: number;
  /** Hard cap on buffered entries, even when they all belong to the running turn. */
  maxTurnBufferSize?: number;
  cancelGraceMs?: number;
  /** How long to wait for more side reports before starting the automatic turn. */
  sideReportDebounceMs?: number;
  projectsRoot?: string;
  generalDir?: string;
  maxSessions?: number;
  idleTtlMs?: number;
  idleProcessTtlMs?: number;
  maxRunningProcesses?: number;
  /** Optional: remembers which Claude conversations have Chrome on. Nothing is persisted without it. */
  chromeStore?: Pick<ChromeChatStore, 'has' | 'set'>;
  /** Optional: remembers which conversations were reset to the default model. */
  modelResetStore?: Pick<ModelResetStore, 'has' | 'set'>;
  /** Optional: remembers the Browser grant of each conversation. */
  browserStore?: Pick<BrowserGrantStore, 'get' | 'set'>;
  /** Optional: remembers turns in flight, so a daemon restart can report them as interrupted. */
  turnStore?: Pick<TurnStore, 'list' | 'update'>;
  /** Optional: remembers which conversations have the GitHub gate, across restarts. */
  externalGateStore?: Pick<ExternalGateStore, 'has' | 'add'>;
  /** Optional: canonical append-only event log, one file per conversation. */
  harnessLog?: Pick<HarnessEventLog, 'append' | 'read' | 'fork' | 'flush'> & Partial<Pick<HarnessEventLog, 'setHead' | 'resolveHeadInfo'>>;
  checkpoints?: CheckpointStore;
  worktreesRoot?: string;
  /** Remembers the project folder of each session worktree. */
  worktreeProjects?: Pick<WorktreeProjectStore, 'record' | 'resolve'>;
  claudeProjectsDir?: string;
  /** Optional: remembers the conversations tillr started or resumed, to tell them from automated ones. */
  tillrChats?: Pick<TillrChatRegistry, 'add' | 'snapshot'>;
  /** Optional: daemon-hosted `helm` MCP server, injected into Claude sessions. */
  tillrMcp?: Pick<TillrMcpHost, 'registerSession' | 'unregisterSession' | 'cancelPending' | 'hookUrl' | 'agyHookUrl'>;
  permissions?: DaemonConfig['permissions'];
  /** Optional: live tillr-managed MCP server config (replace mode). */
  managedMcp?: () => DaemonConfig['mcpServers'];
  /** Optional: live list of shared skills turned off for every engine. */
  disabledSharedSkills?: () => DaemonConfig['disabledSharedSkills'];
}

export class SessionNotFoundError extends Error {
  constructor(id: string) {
    super(`Session not found: ${id}`);
    this.name = 'SessionNotFoundError';
  }
}

/** The message itself is unacceptable for this agent (e.g. native image caps); maps to HTTP 400. */
export class InvalidMessageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMessageError';
  }
}

export class SessionBusyError extends Error {
  constructor() {
    super('Wait for the current turn to finish before changing chat settings');
    this.name = 'SessionBusyError';
  }
}

export class BrowserUnavailableError extends Error {
  constructor() {
    super(BROWSER_UNAVAILABLE_REASON);
    this.name = 'BrowserUnavailableError';
  }
}

export class BrowserGrantSaveError extends Error {
  constructor(enabled: boolean) {
    super(enabled
      ? 'Browser access could not be saved, so it stays off.'
      : 'Browser access is off, but this could not be saved: it may come back after a daemon restart.');
    this.name = 'BrowserGrantSaveError';
  }
}

export class TooManySessionsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TooManySessionsError';
  }
}

export interface HandoffActivity {
  /** A turn is running or about to start. */
  turnRunning: boolean;
  /** Something is running or will make the chat continue by itself. */
  busy: boolean;
  running: SubagentInfo[];
  /** Background tasks already killed with their process, which the agent was not told about. */
  stopped: SubagentInfo[];
}

const STOPPED_ACTIVITY = 'Stopped: the agent process ended';
const BROWSER_UNAVAILABLE_REASON = 'This agent cannot ask for approval, so it cannot use the browser.';

/** Approvals are required: asked for explicitly, or because web pages can reach the chat. */
function isRestricted(session: ManagedSession): boolean {
  return Boolean(session.requireApprovals || session.browserTools || session.browserUsed || session.browserUnknown);
}

/** After this long a background task (e.g. a dev server) no longer counts as work the chat is waiting for. */
const BACKGROUND_WORK_MAX_MS = 10 * 60_000;

function isRunningBackground(a: SubagentInfo): boolean {
  return a.kind === 'background' && a.status === 'running';
}

/** A background task that was killed together with its process. */
function isStoppedBackground(a: SubagentInfo): boolean {
  return a.kind === 'background' && a.status === 'error' && a.activity === STOPPED_ACTIVITY;
}

function stopBackground(a: SubagentInfo): SubagentInfo {
  if (isStoppedBackground(a)) return a;
  const endedAt = new Date().toISOString();
  // `error` too: it is the text the activity panels show for a failed entry.
  return { ...a, status: 'error', endedAt, activity: STOPPED_ACTIVITY, error: STOPPED_ACTIVITY };
}

function cloneSubagent(a: SubagentInfo): SubagentInfo {
  return {
    ...a,
    ...(a.recentTools ? { recentTools: a.recentTools.map((t) => ({ ...t })) } : {}),
    ...(a.changedFiles ? { changedFiles: [...a.changedFiles] } : {}),
  };
}

export class SessionManager {
  private sessions = new Map<string, ManagedSession>();
  /** Processes replaced after a settings change, whose remaining output is ignored. */
  private readonly retired = new WeakSet<AgentProcess>();
  /** Pending force-kills, one per cancelled process, so a later cancel or exit never drops another's. */
  private readonly killTimers = new Map<AgentProcess, ReturnType<typeof setTimeout>>();
  private readonly maxBufferSize: number;
  private readonly maxTurnBufferSize: number;
  private readonly cancelGraceMs: number;
  private readonly sideReportDebounceMs: number;
  private readonly autoTurnGates: Array<(sessionId: string) => boolean> = [];
  private readonly projectsRoot?: string;
  private readonly generalDir?: string;
  private readonly maxSessions: number;
  private readonly idleTtlMs: number;
  private readonly idleProcessTtlMs: number;
  private readonly maxRunningProcesses: number;
  private externalProcessCount = 0;
  private sideAgents?: Pick<SideAgentManager, 'list' | 'hasRunning' | 'knows' | 'cancelForRewind' | 'shutdown'>;
  private readonly externalSubagentIds = new Set<string>();
  private readonly pruneTimer: ReturnType<typeof setInterval>;
  private readonly eventHooks = new Set<SessionEventHook>();
  private readonly sessionRemovedHooks = new Set<(sessionId: string) => void>();
  private readonly chromeStore?: Pick<ChromeChatStore, 'has' | 'set'>;
  private readonly modelResetStore?: Pick<ModelResetStore, 'has' | 'set'>;
  private readonly browserStore?: SessionManagerOptions['browserStore'];
  private browser?: BrowserBridge;
  private readonly turnStore?: Pick<TurnStore, 'list' | 'update'>;
  private readonly externalGateStore?: Pick<ExternalGateStore, 'has' | 'add'>;
  private readonly harnessLog?: Pick<HarnessEventLog, 'append' | 'read' | 'fork' | 'flush'> & Partial<Pick<HarnessEventLog, 'setHead' | 'resolveHeadInfo'>>;
  private readonly checkpoints: CheckpointStore;
  private readonly checkpointTurnsEnabled: boolean;
  private readonly worktreesRoot?: string;
  private readonly worktreeProjects: Pick<WorktreeProjectStore, 'record' | 'resolve'>;
  private readonly claudeProjectsDir?: string;
  private readonly managedMcpConfig?: () => DaemonConfig['mcpServers'];
  private readonly warnedManagedMcp = new Set<string>();
  private readonly disabledSharedSkills?: () => DaemonConfig['disabledSharedSkills'];
  private readonly tillrMcp?: Pick<TillrMcpHost, 'registerSession' | 'unregisterSession' | 'cancelPending' | 'hookUrl' | 'agyHookUrl'>;
  private readonly permissions: DaemonConfig['permissions'];
  /** Events seen before the conversation id is known, per session, logged once it is. */
  private readonly pendingLog = new WeakMap<ManagedSession, { event: StreamEventPayload; ts: number; sessionSeq: number }[]>();
  /** Interrupted turns by agent + conversation id, until a new turn starts. */
  private readonly interruptions = new Map<string, TurnInterruption>();
  private readonly storeReady: Promise<void>;
  private shuttingDown = false;
  private readonly tillrChats?: Pick<TillrChatRegistry, 'add' | 'snapshot'>;
  private sessionCreateTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly adapters: Record<AgentType, AgentAdapter>,
    options: SessionManagerOptions = {},
  ) {
    this.maxBufferSize = options.maxBufferSize ?? 2000;
    this.maxTurnBufferSize = Math.max(this.maxBufferSize, options.maxTurnBufferSize ?? 50_000);
    this.cancelGraceMs = options.cancelGraceMs ?? 3000;
    this.sideReportDebounceMs = options.sideReportDebounceMs ?? 500;
    this.projectsRoot = options.projectsRoot;
    this.generalDir = options.generalDir;
    this.maxSessions = options.maxSessions ?? 50;
    this.idleTtlMs = options.idleTtlMs ?? 6 * 60 * 60 * 1000;
    this.idleProcessTtlMs = options.idleProcessTtlMs ?? 15 * 60 * 1000;
    this.maxRunningProcesses = options.maxRunningProcesses ?? 10;
    this.chromeStore = options.chromeStore;
    this.modelResetStore = options.modelResetStore;
    this.browserStore = options.browserStore;
    this.turnStore = options.turnStore;
    this.externalGateStore = options.externalGateStore;
    this.harnessLog = options.harnessLog;
    this.checkpoints = options.checkpoints ?? new CheckpointStore();
    this.checkpointTurnsEnabled = options.checkpoints !== undefined;
    this.worktreesRoot = options.worktreesRoot;
    this.worktreeProjects =
      options.worktreeProjects ?? new WorktreeProjectStore(options.worktreesRoot ?? defaultWorktreesRoot());
    this.claudeProjectsDir = options.claudeProjectsDir;
    this.tillrMcp = options.tillrMcp;
    this.managedMcpConfig = options.managedMcp;
    this.disabledSharedSkills = options.disabledSharedSkills;
    this.permissions = options.permissions ?? DEFAULT_PERMISSION_POLICY;
    this.storeReady = this.loadTurnStore();
    this.tillrChats = options.tillrChats;
    this.pruneTimer = setInterval(() => {
      this.retireIdleProcesses();
      this.pruneIdleSessions();
    }, 2 * 60 * 1000);
    this.pruneTimer.unref?.();
  }

  private static turnKey(agent: AgentType, conversationId: string): string {
    return `${agent}:${conversationId}`;
  }

  /** Turns left in flight by a previous daemon run were cut off by its death. */
  private async loadTurnStore(): Promise<void> {
    if (!this.turnStore) return;
    try {
      for (const rec of await this.turnStore.list()) {
        const interruption: TurnInterruption =
          rec.state === 'interrupted' && rec.reason
            ? { reason: rec.reason, at: rec.at }
            : { reason: 'daemon_restart', at: rec.at };
        this.interruptions.set(SessionManager.turnKey(rec.agent, rec.conversationId), interruption);
      }
    } catch (err) {
      console.warn('[turns] could not read stored turns:', (err as Error).message);
    }
  }

  private saveTurn(
    agent: AgentType,
    conversationId: string,
    record: Parameters<NonNullable<typeof this.turnStore>['update']>[2],
  ): void {
    this.turnStore?.update(agent, conversationId, record).catch((err) => {
      console.warn('[turns] could not save turn state:', (err as Error).message);
    });
  }

  /** Records the open turn once its conversation id is known (it may arrive mid-turn). */
  private recordTurn(session: ManagedSession): void {
    const id = session.conversationId;
    if (!this.turnStore || !session.turnOpen || !id || session.turnRecordedId === id) return;
    session.turnRecordedId = id;
    this.saveTurn(session.agent, id, {
      agent: session.agent,
      conversationId: id,
      state: 'in_flight',
      at: new Date().toISOString(),
    });
  }

  private beginTurn(session: ManagedSession): void {
    session.lastCompletedCheckpoint = undefined;
    session.turnOpen = true;
    session.turnErrors = 0;
    session.turnRecordedId = undefined;
    if (session.conversationId) {
      this.interruptions.delete(SessionManager.turnKey(session.agent, session.conversationId));
    }
    this.recordTurn(session);
  }

  /** The turn finished, failed with an agent error or was cancelled on purpose: nothing to report. */
  private endTurn(session: ManagedSession): void {
    if (session.turnCheckpoint) session.lastCompletedCheckpoint = { tree: session.turnCheckpoint.tree };
    this.finishCheckpointTurn(session);
    const wasOpen = session.turnOpen;
    session.turnOpen = false;
    this.browser?.turnEnded(session.sessionId);
    const id = session.turnRecordedId;
    session.turnRecordedId = undefined;
    if (wasOpen && id) this.saveTurn(session.agent, id, null);
  }

  addEventHook(hook: SessionEventHook): () => void {
    this.eventHooks.add(hook);
    return () => {
      this.eventHooks.delete(hook);
    };
  }

  addSessionRemovedHook(hook: (sessionId: string) => void): () => void {
    this.sessionRemovedHooks.add(hook);
    return () => {
      this.sessionRemovedHooks.delete(hook);
    };
  }

  private notifySessionRemoved(sessionId: string): void {
    for (const hook of this.sessionRemovedHooks) {
      try {
        hook(sessionId);
      } catch {
        // Cleanup hooks must not break pruning.
      }
    }
  }

  private canRetireProcess(s: ManagedSession): boolean {
    return (
      s.process !== null &&
      s.status === 'idle' &&
      !s.turnOpen &&
      !s.rewinding &&
      s.queue.length === 0 &&
      !s.openRequests?.size &&
      !s.subagents.some((a) => a.status === 'running')
    );
  }

  retireSessionProcess(sessionId: string, reason = 'idle'): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !this.canRetireProcess(session)) {
      return false;
    }
    this.retireProcess(session, reason);
    return true;
  }

  retireIdleProcesses(now: number = Date.now()): number {
    let retired = 0;
    for (const s of this.sessions.values()) {
      if (this.canRetireProcess(s) && now - s.lastActivityAt >= this.idleProcessTtlMs) {
        this.retireProcess(s, 'idle process timeout');
        retired++;
      }
    }
    return retired;
  }

  pruneIdleSessions(now: number = Date.now()): number {
    let removed = 0;
    for (const [id, s] of this.sessions) {
      if (
        !s.rewinding &&
        s.status === 'idle' &&
        s.process === null &&
        s.listeners.size === 0 &&
        s.queue.length === 0 &&
        !this.sideAgents?.hasRunning(id) &&
        now - s.lastActivityAt >= this.idleTtlMs
      ) {
        clearTimeout(s.autoTurnTimer);
        this.sessions.delete(id);
        this.removeBrowser(s);
        this.tillrMcp?.unregisterSession(id);
        this.notifySessionRemoved(id);
        removed++;
      }
    }
    return removed;
  }

  private evictIfFull(): void {
    this.pruneIdleSessions();
    if (this.sessions.size < this.maxSessions) return;
    const evictable = [...this.sessions.values()]
      .filter((s) => !s.rewinding && s.status === 'idle' && s.process === null && s.listeners.size === 0 && s.queue.length === 0 && !this.sideAgents?.hasRunning(s.sessionId))
      .sort((a, b) => a.lastActivityAt - b.lastActivityAt);
    while (this.sessions.size >= this.maxSessions && evictable.length > 0) {
      const oldest = evictable.shift()!;
      clearTimeout(oldest.autoTurnTimer);
      this.sessions.delete(oldest.sessionId);
      this.removeBrowser(oldest);
      this.tillrMcp?.unregisterSession(oldest.sessionId);
      this.notifySessionRemoved(oldest.sessionId);
    }
  }

  getSessionCount(): number {
    return this.sessions.size;
  }

  async createSession(req: CreateSessionRequest): Promise<CreateSessionResponse> {
    const previous = this.sessionCreateTail;
    let release!: () => void;
    this.sessionCreateTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await this.createSessionUnlocked(req);
    } finally {
      release();
    }
  }

  /** `cwd` itself, or the main project folder when it is a session worktree. */
  private async projectFolderOf(cwd: string): Promise<string> {
    const project = await this.worktreeProjects.resolve(cwd);
    if (!project) return cwd;
    const worktreesRoot = this.worktreesRoot ?? defaultWorktreesRoot();
    return validateProjectCwd(project, this.projectsRoot, this.generalDir, worktreesRoot).catch(() => cwd);
  }

  private async createSessionUnlocked(req: CreateSessionRequest): Promise<CreateSessionResponse> {
    const validCwd = await validateProjectCwd(req.cwd, this.projectsRoot, this.generalDir, this.worktreesRoot ?? defaultWorktreesRoot());
    await this.storeReady;
    // createSession calls are serialized, including worktree creation, so the re-attach lookup and sessions.set remain atomic.
    let storedChrome = false;
    if (
      req.chrome === undefined &&
      this.chromeStore &&
      req.agent === 'claude' &&
      req.conversationId
    ) {
      try {
        storedChrome = await this.chromeStore.has(req.conversationId);
      } catch (err) {
        console.warn('[chrome] could not read stored setting:', (err as Error).message);
      }
    }

    let storedModelReset = false;
    if (req.model === undefined && this.modelResetStore && MODEL_RESET_AGENTS.has(req.agent) && req.conversationId) {
      try {
        storedModelReset = await this.modelResetStore.has(req.agent, req.conversationId);
      } catch (err) {
        console.warn('[model-reset] could not read stored setting:', (err as Error).message);
      }
    }

    // Re-attach to an existing active session matching agent + conversationId
    if (req.conversationId) {
      for (const existing of this.sessions.values()) {
        if (existing.agent === req.agent && existing.conversationId === req.conversationId) {
          // `browserTools` is ignored here: an existing chat keeps its own grant.
          if (req.requireApprovals) this.restrictSession(existing);
          if (req.requireApprovalForExternalGithub) this.gateSession(existing);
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
            model: existing.model,
            chrome: existing.chrome,
            browser: this.browserStatusOf(existing),
            effort: existing.effort,
            disableSkills: existing.disableSkills,
            safeMode: existing.safeMode,
            billingMode: existing.billingMode,
            enabledMcps: existing.enabledMcps,
            disabledSkillIds: existing.disabledSkillIds,
            worktreePath: existing.worktreePath,
            worktreeBranch: existing.worktreeBranch,
            projectCwd: existing.projectCwd,
            ...(existing.handoffFromSessionId ? { handoffFromSessionId: existing.handoffFromSessionId } : {}),
            queuedMessages: this.cloneQueue(existing),
            subagents: existing.subagents.map(cloneSubagent),
            sideAgents: this.sideAgentsOf(existing),
            ...(this.effortPending(existing) ? { effortPending: true } : {}),
            ...this.interruptedFor(existing.agent, existing.conversationId, existing.status),
          };
        }
      }
    }

    this.evictIfFull();
    const sessionId = crypto.randomUUID();
    // Native chains are keyed by the first session that logged to the conversation, so a log-less
    // resume must not key by conversationId (it would diverge once the log exists).
    let checkpointChainId = req.agent === 'native' ? sessionId : (req.conversationId ?? sessionId);
    let initialSeq = 1;
    let resolvedHeadId: string | undefined;
    let pinnedChainId: string | undefined;
    let interruptedSides: SideAgentInfo[] = [];
    let loggedSides: SideAgentInfo[] = [];
    let restoredReports: SideReport[] = [];
    if (req.conversationId && this.harnessLog?.read) {
      try {
        // A rewound native chat continues in a forked log; resolve it so history and seqs follow the fork.
        if (req.agent === 'native' && this.harnessLog.resolveHeadInfo) {
          const info = await this.harnessLog.resolveHeadInfo(req.agent, req.conversationId);
          if (info.headId !== req.conversationId) resolvedHeadId = info.headId;
          pinnedChainId = info.chainId;
        }
        const priorEvents = await this.harnessLog.read(req.agent, resolvedHeadId ?? req.conversationId, { hydrateImages: false });
        // A pinned chain wins even over an empty fork (crash before the `rewound` event flushed).
        if (pinnedChainId) checkpointChainId = pinnedChainId;
        const known = (id: string) => this.sideAgents?.knows(id) ?? false;
        interruptedSides = orphanedSides(priorEvents, known);
        loggedSides = loggedInterruptedSides(priorEvents).filter((side) => !known(side.id));
        restoredReports = restoreSideReports(priorEvents);
        if (priorEvents.length > 0) {
          if (!pinnedChainId) checkpointChainId = priorEvents[0].sessionId;
          initialSeq = priorEvents.reduce((max, event) => Math.max(max, event.sessionSeq ?? 0), 0) + 1;
        }
      } catch (err) {
        console.warn(`[harness-log] ${sessionId}: could not resolve checkpoint chain:`, (err as Error).message);
      }
    }
    const worktreeBranch = req.worktree ? `helm/${sessionId}` : undefined;
    const worktreePath = req.worktree
      ? await createSessionWorktree(
          validCwd,
          path.join(this.worktreesRoot ?? defaultWorktreesRoot(), sessionId),
          worktreeBranch!,
        )
      : null;
    const sessionCwd = worktreePath ?? validCwd;
    const projectCwd = await this.projectFolderOf(validCwd);
    if (worktreePath) {
      await this.worktreeProjects
        .record(worktreePath, projectCwd)
        .catch((err) => console.warn('[worktree] could not store project folder:', (err as Error).message));
    }

    const handoffFrom = req.handoffFromSessionId ? this.sessions.get(req.handoffFromSessionId) : undefined;
    // A handoff inherits the restriction, never the grant.
    const requireApprovals = Boolean(req.requireApprovals || (handoffFrom && isRestricted(handoffFrom)));

    let externalGithubGated = Boolean(req.requireApprovalForExternalGithub || handoffFrom?.externalGithubGated);
    if (!externalGithubGated && req.conversationId && this.externalGateStore) {
      try {
        externalGithubGated = await this.externalGateStore.has(req.agent, req.conversationId);
      } catch (err) {
        externalGithubGated = true;
        console.warn('[github-gate] could not read stored setting:', (err as Error).message);
      }
    }

    const capable = APPROVAL_CAPABLE_AGENTS.includes(req.agent);
    let storedBrowser: BrowserGrantState | undefined;
    let browserUnknown = false;
    if (req.conversationId && this.browserStore) {
      try {
        storedBrowser = await this.browserStore.get(req.agent, req.conversationId);
      } catch (err) {
        browserUnknown = true;
        console.warn('[browser] could not read stored grant:', (err as Error).message);
      }
    }
    const browserTools = capable && (req.conversationId ? Boolean(storedBrowser?.enabled) : Boolean(req.browserTools));
    // The handoff note may quote web pages the source chat read.
    const browserUsed = Boolean(storedBrowser?.used || handoffFrom?.browserUsed);

    const session: ManagedSession = {
      sessionId,
      agent: req.agent,
      cwd: sessionCwd,
      projectCwd,
      conversationId: req.conversationId,
      ...(resolvedHeadId ? { harnessConversationId: resolvedHeadId } : {}),
      permissionMode: req.permissionMode,
      model: req.model,
      ...(storedModelReset ? { modelReset: true, modelResetPersistedId: req.conversationId } : {}),
      chrome: req.agent === 'claude' && (req.chrome ?? storedChrome),
      effort: req.effort,
      disableSkills: Boolean(req.disableSkills),
      safeMode: Boolean(req.safeMode),
      ...(req.agent === 'native' && req.billingMode ? { billingMode: req.billingMode } : {}),
      enabledMcps: req.enabledMcps ? [...req.enabledMcps] : undefined,
      disabledSkillIds: req.disabledSkillIds?.length ? [...req.disabledSkillIds] : undefined,
      status: 'idle',
      rewinding: false,
      process: null,
      events: [],
      queue: [],
      subagents: [],
      nextSeq: initialSeq,
      currentTurnStartSeq: initialSeq,
      lastAssistantText: '',
      listeners: new Set(),
      warnedIdleEventTypes: new Set(),
      lastActivityAt: Date.now(),
      turnOpen: false,
      turnErrors: 0,
      checkpointKey: `${req.agent}:${checkpointChainId}`,
      checkpointPrompts: new Map(),
      checkpointHarnessSeq: new Map(),
      turnToken: 0,
      ...(worktreePath ? { worktreePath, worktreeBranch } : {}),
      ...(req.handoffFromSessionId ? { handoffFromSessionId: req.handoffFromSessionId } : {}),
      ...(requireApprovals ? { requireApprovals } : {}),
      ...(externalGithubGated ? { externalGithubGated } : {}),
      ...(browserTools ? { browserTools } : {}),
      ...(browserUsed ? { browserUsed } : {}),
      ...(browserUnknown ? { browserUnknown } : {}),
      ...(restoredReports.length > 0 ? { sideReports: restoredReports } : {}),
      browserPersisted: new Map(
        req.conversationId && storedBrowser ? [[req.conversationId, JSON.stringify(storedBrowser)]] : [],
      ),
    };

    this.sessions.set(sessionId, session);
    session.browserStatus = JSON.stringify(this.browserStatusOf(session));
    if (interruptedSides.length > 0 || loggedSides.length > 0) {
      session.interruptedSides = [...loggedSides, ...interruptedSides];
      if (interruptedSides.length > 0) {
        const logId = resolvedHeadId ?? req.conversationId!;
        // A history request may have closed them since `priorEvents` was read.
        await withSideClosureLock(`${req.agent}:${logId}`, async () => {
          const events = await this.harnessLog!.read!(req.agent, logId, { hydrateImages: false });
          const open = new Set(orphanedSides(events, (id) => this.sideAgents?.knows(id) ?? false).map((side) => side.id));
          for (const side of interruptedSides) {
            if (open.has(side.id)) this.pushEvent(session, { type: 'side_finished', side: { ...side } });
          }
        }).catch((err) => console.warn(`[harness-log] ${sessionId}: could not close side agents:`, (err as Error).message));
      }
    }
    if (req.chrome !== undefined) this.syncChrome(session, true);
    else if (session.chrome) session.chromePersistedId = session.conversationId;
    if (req.model !== undefined) this.syncModelReset(session, true);
    this.syncExternalGate(session);

    return {
      sessionId,
      agent: session.agent,
      cwd: session.cwd,
      conversationId: session.conversationId,
      status: session.status,
      latestSeq: initialSeq - 1,
      resumeFromSeq: initialSeq - 1,
      model: session.model,
      chrome: session.chrome,
      browser: this.browserStatusOf(session),
      effort: session.effort,
      disableSkills: session.disableSkills,
      safeMode: session.safeMode,
      billingMode: session.billingMode,
      enabledMcps: session.enabledMcps,
      disabledSkillIds: session.disabledSkillIds,
      worktreePath: session.worktreePath,
      worktreeBranch: session.worktreeBranch,
      projectCwd: session.projectCwd,
      ...(session.handoffFromSessionId ? { handoffFromSessionId: session.handoffFromSessionId } : {}),
      queuedMessages: [],
      subagents: [],
      sideAgents: this.sideAgentsOf(session),
      ...this.interruptedFor(session.agent, session.conversationId, session.status),
    };
  }

  private interruptedFor(
    agent: AgentType,
    conversationId: string | undefined,
    status: 'running' | 'idle',
  ): { interrupted?: TurnInterruption } {
    if (!conversationId || status === 'running') return {};
    const found = this.interruptions.get(SessionManager.turnKey(agent, conversationId));
    return found ? { interrupted: { ...found } } : {};
  }

  /** Kills the session's process without recording an interruption; the next message respawns it with resume. */
  private retireProcess(session: ManagedSession, reason: string): void {
    if (!session.process) return;
    this.warnKilledBackground(session, reason);
    this.retired.add(session.process);
    session.process.kill();
    session.process = null;
    this.cancelSessionRequests(session.sessionId);
    this.clearSubagents(session);
  }

  private cancelSessionRequests(sessionId: string): void {
    this.tillrMcp?.cancelPending(sessionId);
    this.browser?.cancelSession(sessionId);
  }

  /** Frees a process slot by retiring the least-recently-active idle session's process. */
  private evictIdleProcess(except?: ManagedSession): boolean {
    let victim: ManagedSession | undefined;
    let victimBusy = false;
    for (const s of this.sessions.values()) {
      if (
        s === except ||
        s.process === null ||
        s.status !== 'idle' ||
        s.turnOpen ||
        s.rewinding ||
        s.queue.length > 0 ||
        s.openRequests?.size ||
        s.subagents.some((a) => a.status === 'running' && a.kind !== 'background')
      ) {
        continue;
      }
      // Sessions waiting on a background task go only when there is no other candidate.
      const busy = s.subagents.some(isRunningBackground);
      if (!victim || (busy === victimBusy ? s.lastActivityAt < victim.lastActivityAt : victimBusy)) {
        victim = s;
        victimBusy = busy;
      }
    }
    if (!victim) return false;
    this.retireProcess(victim, 'process limit');
    return true;
  }

  /**
   * Applies the approval restriction to a live session. A running turn keeps the flags it was
   * spawned with; its process is replaced before the next message.
   */
  private restrictSession(session: ManagedSession): void {
    if (session.requireApprovals) return;
    session.requireApprovals = true;
    this.retireIfStale(session);
    this.announceBrowser(session);
  }

  /** Whether GitHub items opened by someone else need approval in this chat. */
  isExternalGithubGated(sessionId: string): boolean {
    return Boolean(this.sessions.get(sessionId)?.externalGithubGated);
  }

  /** Turns the GitHub gate on for good. The permission mode is not changed. */
  gateExternalGithub(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    this.gateSession(session);
  }

  private gateSession(session: ManagedSession): void {
    session.externalGithubGated = true;
    this.syncExternalGate(session);
  }

  private syncExternalGate(session: ManagedSession): void {
    const id = session.conversationId;
    if (!this.externalGateStore || !session.externalGithubGated || !id || session.externalGatePersistedId === id) return;
    session.externalGatePersistedId = id;
    this.externalGateStore.add(session.agent, id).catch((err) => {
      session.externalGatePersistedId = undefined;
      console.warn('[github-gate] could not save setting:', (err as Error).message);
    });
  }

  /** The process was spawned with other restrictions, tools or effort than the chat has now. */
  private staleProcess(session: ManagedSession): { tightens: boolean } | null {
    const restricted = isRestricted(session);
    const tools = Boolean(session.browserTools);
    const hadRestriction = Boolean(session.processRestricted);
    const hadTools = Boolean(session.processBrowserTools);
    if (restricted === hadRestriction && tools === hadTools && session.effort === session.processEffort) return null;
    return { tightens: (restricted && !hadRestriction) || (tools && !hadTools) };
  }

  private retireIfStale(session: ManagedSession): void {
    if (session.status === 'idle' && this.staleProcess(session)) this.retireProcess(session, 'launch settings changed');
  }

  /** Whether the Browser grant of the chat is on. */
  hasBrowserTools(sessionId: string): boolean {
    return Boolean(this.sessions.get(sessionId)?.browserTools);
  }

  requiresApprovals(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session !== undefined && isRestricted(session);
  }

  /** Connects the chats to the browser bridge. */
  attachBrowser(bridge: BrowserBridge): void {
    this.browser = bridge;
    bridge.bind({
      granted: (id) => this.hasBrowserTools(id),
      mayCall: (id) => {
        const s = this.sessions.get(id);
        return Boolean(s?.browserTools && (!s.process || (s.processRestricted && s.processBrowserTools)));
      },
      grantedSessions: () => [...this.sessions.values()].filter((s) => s.browserTools).map((s) => s.sessionId),
      running: (id) => this.sessions.get(id)?.status === 'running',
      forwarded: (id) => {
        const s = this.sessions.get(id);
        if (!s || s.browserUsed) return;
        s.browserUsed = true;
        this.syncBrowser(s);
        this.announceBrowser(s);
      },
      changed: (id) => {
        const sessions = id === undefined
          ? [...this.sessions.values()].filter((s) => s.browserTools)
          : [this.sessions.get(id)];
        for (const s of sessions) if (s) this.announceBrowser(s);
      },
      stop: (id) => {
        this.setBrowserGrant(id, false).catch((err) => {
          console.warn('[browser] could not stop:', (err as Error).message);
        });
      },
    });
  }

  getBrowserStatus(sessionId: string): SessionBrowserStatus {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    return this.browserStatusOf(session);
  }

  /**
   * Turns the Browser grant on or off. Off applies at once, before the first await; on applies only
   * once it is saved, and from the next message for a running turn.
   */
  async setBrowserGrant(sessionId: string, enabled: boolean): Promise<SessionBrowserStatus> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (enabled && !APPROVAL_CAPABLE_AGENTS.includes(session.agent)) throw new BrowserUnavailableError();
    if (enabled && session.rewinding) throw new SessionBusyError();
    const generation = (session.browserGeneration ?? 0) + 1;
    session.browserGeneration = generation;
    const state = { enabled, used: Boolean(session.browserUsed) };
    if (!enabled) {
      session.browserTools = false;
      this.browser?.revoke(session.sessionId);
      this.retireIfStale(session);
      this.announceBrowser(session);
    }
    try {
      await this.persistBrowser(session, state, true);
    } catch (err) {
      console.warn('[browser] could not save grant:', (err as Error).message);
      // Some conversation ids may have been written: put them back to off.
      if (enabled && session.browserGeneration === generation) this.syncBrowser(session);
      throw new BrowserGrantSaveError(enabled);
    }
    if (enabled && session.browserGeneration === generation && this.sessions.get(sessionId) === session) {
      session.browserTools = true;
      this.syncBrowser(session);
      this.retireIfStale(session);
      this.announceBrowser(session);
    }
    return this.browserStatusOf(session);
  }

  private removeBrowser(session: ManagedSession): void {
    if (session.browserTools) this.browser?.revoke(session.sessionId);
    else this.browser?.endSession(session.sessionId);
  }

  private browserStatusOf(session: ManagedSession): SessionBrowserStatus {
    const available = APPROVAL_CAPABLE_AGENTS.includes(session.agent);
    const control = this.browser?.control(session.sessionId);
    return {
      available,
      ...(available ? {} : { unavailableReason: BROWSER_UNAVAILABLE_REASON }),
      enabled: Boolean(session.browserTools),
      connected: this.browser?.hasClient() ?? false,
      ...(control ? { active: { site: control.site } } : {}),
      ...(control?.waitingForSite ? { waitingForSite: control.waitingForSite } : {}),
      approvalsRequired: isRestricted(session),
    };
  }

  private announceBrowser(session: ManagedSession): void {
    const status = this.browserStatusOf(session);
    const serialized = JSON.stringify(status);
    if (serialized === session.browserStatus) return;
    session.browserStatus = serialized;
    this.pushEvent(session, { type: 'browser_status', browser: status });
  }

  /** Writes the state under every conversation id this session has used. */
  private async persistBrowser(session: ManagedSession, state: BrowserGrantState, force: boolean): Promise<void> {
    const store = this.browserStore;
    if (!store) return;
    const ids = new Set(session.browserPersisted.keys());
    if (session.conversationId) ids.add(session.conversationId);
    const value = JSON.stringify(state);
    const writes: Promise<void>[] = [];
    for (const id of ids) {
      const known = session.browserPersisted.get(id);
      if (!force && (known === value || (known === undefined && !state.enabled && !state.used))) continue;
      // Recorded before the write ends, so a revoke arriving meanwhile covers this id too.
      session.browserPersisted.set(id, value);
      writes.push(store.set(session.agent, id, state).catch((err) => {
        session.browserPersisted.set(id, '');
        throw err;
      }));
    }
    const failed = (await Promise.allSettled(writes)).find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private syncBrowser(session: ManagedSession): void {
    const state = { enabled: Boolean(session.browserTools), used: Boolean(session.browserUsed) };
    this.persistBrowser(session, state, false).catch((err) => {
      console.warn('[browser] could not save grant:', (err as Error).message);
    });
  }

  private ensureProcess(session: ManagedSession): AgentProcess {
    if (session.process) {
      const stale = this.staleProcess(session);
      if (!stale) return session.process;
      if (session.status === 'running') {
        // Spawned before the restriction: never hand it another message. A lifted one can wait.
        if (stale.tightens) throw new SessionBusyError();
        return session.process;
      }
      this.retireProcess(session, session.effort === session.processEffort ? 'approvals or browser tools' : 'settings changed');
    }
    let activeCount = this.externalProcessCount;
    for (const s of this.sessions.values()) {
      if (s.process !== null) activeCount++;
    }
    if (activeCount >= this.maxRunningProcesses && this.evictIdleProcess(session)) activeCount--;
    if (activeCount >= this.maxRunningProcesses) {
      throw new TooManySessionsError(
        `Maximum concurrent agent processes (${this.maxRunningProcesses}) reached`,
      );
    }
    const adapter = this.adapters[session.agent];
    const { permissionPolicy, permissionMode } = this.effectivePermissions({
      ...session,
      requireApprovals: isRestricted(session),
    });
    const managedMcp = this.managedMcpFor(session);
    const disabledMcps = disabledManagedMcpIds(this.managedMcpConfig?.(), session.agent);
    const disabledSkills = this.disabledSharedSkills?.() ?? [];
    const proc = adapter.spawn({
      cwd: session.cwd,
      conversationId: session.resumeConversationId ?? session.conversationId,
      ...(session.agent === 'native' && session.harnessConversationId
        ? { historyConversationId: session.harnessConversationId }
        : {}),
      resumeAtMessageId: session.resumeAtMessageId,
      forkSession: session.forkSession,
      permissionMode,
      permissionPolicy,
      model: session.model,
      ...(session.modelReset && !session.model ? { modelReset: true } : {}),
      chrome: session.chrome,
      effort: session.effort,
      disableSkills: session.disableSkills,
      safeMode: session.safeMode,
      enabledMcps: session.enabledMcps,
      ...(managedMcp ? { managedMcp } : {}),
      ...(disabledMcps.length > 0 ? { disabledMcps } : {}),
      ...(disabledSkills.length > 0 ? { disabledSkills } : {}),
      ...(session.disabledSkillIds ? { chatDisabledSkillIds: session.disabledSkillIds } : {}),
      billingMode: session.billingMode,
      tillrMcp:
        ['claude', 'codex', 'opencode', 'agy', 'copilot', 'kimi', 'grok', 'mistral', 'native'].includes(session.agent) && this.tillrMcp
          ? (() => {
              const registration = this.tillrMcp.registerSession(
                session.sessionId,
                {
                  ...(session.agent === 'claude' || session.agent === 'native'
                    ? { policy: permissionPolicy, workspace: session.cwd }
                    : {}),
                  ...(session.browserTools ? { browserTools: true } : {}),
                },
              );
              const hookUrl =
                session.agent === 'claude'
                  ? this.tillrMcp.hookUrl
                  : session.agent === 'agy'
                    ? this.tillrMcp.agyHookUrl
                    : undefined;
              return {
                sessionId: session.sessionId,
                ...registration,
                ...(hookUrl ? { hookUrl } : {}),
                ...(session.browserTools ? { browserTools: true } : {}),
              };
            })()
          : undefined,
    });
    session.process = proc;
    session.processRestricted = isRestricted(session);
    session.processBrowserTools = Boolean(session.browserTools);
    session.processEffort = session.effort;
    session.resumeConversationId = undefined;
    session.resumeAtMessageId = undefined;
    session.forkSession = undefined;

    proc.onEvent((ev) => {
      if (this.retired.has(proc)) return;
      if (ev.type === 'status_change') {
        // The agent resumed by itself after turn_complete. currentTurnStartSeq stays on the last
        // user_message, so a client reopening now replays from there without duplicating history.
        if (ev.status === session.status) return;
        session.status = ev.status;
        if (ev.status === 'running') this.beginTurn(session);
        else {
          this.browser?.turnEnded(session.sessionId);
          this.scheduleAutoTurn(session);
        }
      }
      if (ev.type === 'question_options' && ev.options.length > 0) session.autoHeld = true;
      if (ev.type === 'error') session.turnErrors++;
      if (ev.type === 'subagents_updated') {
        // Keep external (delegation) entries: they are owned by the DelegationManager, not the agent.
        const external = session.subagents.filter((a) => this.externalSubagentIds.has(a.id));
        const reported = new Set(ev.subagents.map((a) => a.id));
        // An exiting process empties its list: its running background tasks were killed, not finished.
        const lost = session.subagents
          .filter((a) =>
            !this.externalSubagentIds.has(a.id) &&
            !reported.has(a.id) &&
            (isRunningBackground(a) || isStoppedBackground(a)))
          .map(stopBackground);
        session.subagents = [
          ...ev.subagents.map(cloneSubagent),
          ...lost,
          ...external.filter((a) => !reported.has(a.id)),
        ];
      }
      if (ev.type === 'session_started' && ev.conversationId) {
        if (
          session.harnessConversationId &&
          session.harnessConversationId !== ev.conversationId &&
          session.conversationId !== ev.conversationId
        ) {
          this.rehomeHarnessLog(session, session.harnessConversationId, ev.conversationId);
        }
        session.conversationId = ev.conversationId;
        this.registerTillrChat(ev.conversationId);
        this.syncChrome(session);
        this.syncModelReset(session);
        this.syncBrowser(session);
        this.syncExternalGate(session);
        this.recordTurn(session);
      }
      if (ev.type === 'turn_complete') {
        if (session.status !== 'running') {
          console.warn(
            `[stream] ${session.sessionId}: unexpected turn_complete while status=${session.status}`,
          );
        }
        if (ev.conversationId) {
          session.conversationId = ev.conversationId;
          this.registerTillrChat(ev.conversationId);
          this.syncChrome(session);
          this.syncModelReset(session);
          this.syncBrowser(session);
          this.syncExternalGate(session);
        }
        session.status = 'idle';
        this.endTurn(session);
      } else if (ev.type === 'user_message') {
        console.warn(`[stream] ${session.sessionId}: unexpected user_message from adapter`);
      } else if (
        (ev.type === 'text_delta' || ev.type === 'thinking_delta' || ev.type === 'tool_use') &&
        session.status !== 'running'
      ) {
        if (!session.warnedIdleEventTypes.has(ev.type)) {
          session.warnedIdleEventTypes.add(ev.type);
          console.warn(
            `[stream] ${session.sessionId}: unexpected ${ev.type} while status=${session.status}`,
          );
        }
      }
      this.pushEvent(
        session,
        ev.type === 'subagents_updated'
          ? { type: 'subagents_updated', subagents: session.subagents.map(cloneSubagent) }
          : ev,
      );
      if (ev.type === 'turn_complete') {
        this.dispatchNextQueued(session);
        this.scheduleAutoTurn(session);
      }
    });

    proc.onExit((_code, signal, syntheticError) => {
      const killTimer = this.killTimers.get(proc);
      if (killTimer) {
        clearTimeout(killTimer);
        this.killTimers.delete(proc);
      }
      if (session.process === proc) {
        session.process = null;
        this.cancelSessionRequests(session.sessionId);
        this.clearSubagents(session);
        // A replaced process may exit late; it must not end the new process's turn.
        if (session.status === 'running') {
          session.autoHeld = true;
          session.status = 'idle';
          this.pushEvent(session, { type: 'status_change', status: 'idle' });
          const agentErrors = session.turnErrors - (syntheticError ? 1 : 0);
          // Queued messages start a new turn right away, so there is nothing to resume.
          const interrupted =
            !this.shuttingDown &&
            session.turnOpen &&
            session.queue.length === 0 &&
            (agentErrors <= 0 || signal !== null);
          if (interrupted && session.conversationId) {
            this.recordInterruption(session);
          } else if (!this.shuttingDown) {
            this.endTurn(session);
          }
          this.dispatchNextQueued(session);
        }
      }
    });

    return proc;
  }

  private recordInterruption(session: ManagedSession): void {
    const id = session.conversationId!;
    const interruption: TurnInterruption = { reason: 'process_exit', at: new Date().toISOString() };
    session.turnOpen = false;
    session.turnRecordedId = undefined;
    this.interruptions.set(SessionManager.turnKey(session.agent, id), interruption);
    this.saveTurn(session.agent, id, {
      agent: session.agent,
      conversationId: id,
      state: 'interrupted',
      reason: interruption.reason,
      at: interruption.at,
    });
    this.pushEvent(session, { type: 'turn_interrupted', ...interruption });
  }

  /**
   * Evicts old buffer entries, but keeps the whole running turn (up to maxTurnBufferSize) so a
   * client reopening mid-turn can replay it from its user_message. Consecutive text/thinking deltas
   * are coalesced into a single entry, so maxBufferSize covers long turns without overflowing.
   */
  private trimBuffer(session: ManagedSession): void {
    const events = session.events;
    const excess = events.length - this.maxBufferSize;
    if (excess <= 0) return;
    let drop = 0;
    while (drop < excess && events[drop].firstSeq < session.currentTurnStartSeq) drop++;
    drop = Math.max(drop, events.length - this.maxTurnBufferSize);
    if (drop > 0) events.splice(0, drop);
  }

  private rehomeHarnessLog(session: ManagedSession, source: string, destination: string): void {
    const log = this.harnessLog;
    if (!log?.read || !log.fork || source === destination || session.harnessRehome) return;
    let complete!: () => void;
    const rehome = {
      source,
      destination,
      events: [] as Array<{ event: StreamEventPayload; ts: number; sessionSeq: number }>,
      done: new Promise<void>((resolve) => { complete = resolve; }),
    };
    session.harnessRehome = rehome;
    void (async () => {
      try {
        await log.flush?.();
        const records = await log.read!(session.agent, source, { hydrateImages: false });
        if (records.length > 0) {
          await log.fork!(session.agent, source, records[records.length - 1].seq, destination);
        }
        if (session.harnessRehome !== rehome) return;
        session.harnessConversationId = destination;
      } catch (err) {
        console.warn(`[harness-log] ${session.sessionId}: could not rehome forked log:`, (err as Error).message);
      } finally {
        if (session.harnessRehome === rehome) {
          session.harnessRehome = undefined;
          const target = session.harnessConversationId === destination ? destination : source;
          for (const pending of rehome.events) {
            this.appendHarnessEvent(session, target, pending.event, pending.ts, pending.sessionSeq);
          }
        }
        complete();
      }
    })();
  }

  private appendHarnessEvent(
    session: ManagedSession,
    conversationId: string,
    event: StreamEventPayload,
    ts: number,
    sessionSeq: number,
  ): void {
    void this.harnessLog!.append(session.agent, conversationId, session.sessionId, event, ts, sessionSeq).then((logSeq) => {
      if (logSeq !== undefined) session.checkpointHarnessSeq.set(sessionSeq, { conversationId, seq: logSeq });
    });
  }

  private logHarnessEvent(session: ManagedSession, event: StreamEventPayload, sessionSeq: number): void {
    if (!this.harnessLog) return;
    const rehome = session.harnessRehome;
    if (rehome) {
      rehome.events.push({ event, ts: Date.now(), sessionSeq });
      return;
    }
    const id = session.harnessConversationId ?? session.conversationId;
    let pending = this.pendingLog.get(session);
    if (!id) {
      if (!pending) {
        pending = [];
        this.pendingLog.set(session, pending);
      }
      pending.push({ event, ts: Date.now(), sessionSeq });
      if (pending.length > MAX_PENDING_LOG_EVENTS) {
        pending.shift();
        console.warn(`[harness-log] ${session.sessionId}: pending buffer full, dropping oldest event`);
      }
      return;
    }
    const append = (payload: StreamEventPayload, ts: number, seq: number) => {
      this.appendHarnessEvent(session, id, payload, ts, seq);
    };
    if (pending) {
      this.pendingLog.delete(session);
      for (const p of pending) append(p.event, p.ts, p.sessionSeq);
    }
    append(event, Date.now(), sessionSeq);
  }

  /** Pushes an event from outside the agent process (e.g. the helm MCP server). Ignored if the session is gone. */
  emitSessionEvent(sessionId: string, event: StreamEventPayload): void {
    const session = this.sessions.get(sessionId);
    if (session) this.pushEvent(session, event);
  }

  onSessionRemoved(hook: (sessionId: string) => void): void {
    this.addSessionRemovedHook(hook);
  }

  /** Permission settings of a session, inherited by delegated children. */
  /** Effective permissions a child of `forAgent` inherits from this session (same rules as spawnProcess). */
  getSessionPermissions(
    sessionId: string,
    forAgent: AgentType,
  ): {
    permissionMode?: ClaudePermissionMode;
    safeMode: boolean;
    disableSkills: boolean;
    chatDisabledSkillIds?: string[];
    permissionPolicy: PermissionPolicy;
  } | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    return {
      ...this.effectivePermissions(
        { agent: forAgent, permissionMode: session.permissionMode, requireApprovals: isRestricted(session) },
        false,
      ),
      safeMode: session.safeMode,
      disableSkills: session.disableSkills,
      ...(session.disabledSkillIds ? { chatDisabledSkillIds: session.disabledSkillIds } : {}),
    };
  }

  /**
   * tillr-managed MCP servers for this session, filtered by the per-chat selection. Undefined when
   * none are configured for the engine (legacy behavior) or the engine has no injection path.
   * Empty when all are disabled: like an empty selection, never a fallback to native servers.
   */
  private managedMcpFor(session: Pick<ManagedSession, 'agent'> & { enabledMcps?: string[] }): ManagedMcpServers | undefined {
    const config = this.managedMcpConfig?.();
    const configured = configuredManagedMcp(config, session.agent);
    if (Object.keys(configured).length === 0) return undefined;
    if (!MANAGED_MCP_ENGINES.includes(session.agent)) {
      if (!this.warnedManagedMcp.has(session.agent)) {
        this.warnedManagedMcp.add(session.agent);
        console.warn(`[tillr] tillr-managed MCP servers skipped for ${session.agent}: no per-session injection path`);
      }
      return undefined;
    }
    const all = resolveManagedMcp(config, session.agent);
    const selection = session.enabledMcps;
    // A non-empty selection naming no managed server (legacy chats) is treated as no filter; [] means none.
    if (selection?.length && !selection.some((id) => id in configured)) return all;
    return resolveManagedMcp(config, session.agent, selection);
  }

  /** The single place computing the policy and permission mode a session's agent runs with. */
  private effectivePermissions(
    session: Pick<ManagedSession, 'agent' | 'permissionMode' | 'requireApprovals'> & { enabledMcps?: string[] },
    includeManagedRules = true,
  ): { permissionPolicy: PermissionPolicy; permissionMode: ClaudePermissionMode | undefined } {
    const configuredPolicy = this.permissions ?? DEFAULT_PERMISSION_POLICY;
    // autoAllow applies to claude and native: agy ACP tool calls do not normalize to `mcp__<server>__<tool>`, and
    // delegated sessions (includeManagedRules=false) never get the managed servers injected.
    const allowRules = includeManagedRules && (session.agent === 'claude' || session.agent === 'native')
      ? autoAllowRules(this.managedMcpFor(session) ?? {})
      : [];
    const permissionPolicy: PermissionPolicy = {
      ...configuredPolicy,
      ...(allowRules.length > 0 ? { rules: [...(configuredPolicy.rules ?? []), ...allowRules] } : {}),
      ...(session.permissionMode === 'bypassPermissions' ? { preset: 'bypass' as const } : {}),
    };
    if (session.requireApprovals) {
      const readOnly = !APPROVAL_CAPABLE_AGENTS.includes(session.agent);
      return {
        permissionPolicy: permissionPolicy.preset === 'bypass' ? { ...permissionPolicy, preset: 'standard' } : permissionPolicy,
        permissionMode: readOnly
          ? 'plan'
          : session.permissionMode === 'bypassPermissions' ? undefined : session.permissionMode,
      };
    }
    const permissionMode = session.agent === 'claude' && session.permissionMode !== 'plan' && permissionPolicy.preset === 'bypass'
      ? 'bypassPermissions'
      : session.permissionMode;
    return { permissionPolicy, permissionMode };
  }

  getSessionProjectCwd(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.projectCwd ?? null;
  }

  getSessionCwd(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.cwd ?? null;
  }

  reserveExternalProcess(exceptSessionId?: string): (() => void) | null {
    let activeCount = this.externalProcessCount;
    for (const session of this.sessions.values()) if (session.process) activeCount++;
    if (activeCount >= this.maxRunningProcesses && this.evictIdleProcess(exceptSessionId ? this.sessions.get(exceptSessionId) : undefined)) activeCount--;
    if (activeCount >= this.maxRunningProcesses) return null;
    this.externalProcessCount++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.externalProcessCount = Math.max(0, this.externalProcessCount - 1);
    };
  }

  attachSideAgents(sideAgents: NonNullable<SessionManager['sideAgents']>): void {
    this.sideAgents = sideAgents;
  }

  private sideAgentsOf(session: ManagedSession): SideAgentInfo[] {
    return [...(session.interruptedSides ?? []), ...(this.sideAgents?.list(session.sessionId) ?? [])];
  }

  /** What a side agent inherits from its session. Browser tools are never passed on. */
  getSideParent(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const managedMcp = this.managedMcpFor(session);
    const disabledMcps = disabledManagedMcpIds(this.managedMcpConfig?.(), session.agent);
    const disabledSkills = this.disabledSharedSkills?.() ?? [];
    return {
      agent: session.agent,
      cwd: session.cwd,
      running: session.status === 'running',
      rewinding: session.rewinding,
      spawn: {
        ...this.effectivePermissions({ ...session, requireApprovals: isRestricted(session) }),
        safeMode: session.safeMode,
        disableSkills: session.disableSkills,
        model: session.model,
        effort: session.effort,
        enabledMcps: session.enabledMcps,
        billingMode: session.billingMode,
        ...(managedMcp ? { managedMcp } : {}),
        ...(disabledMcps.length > 0 ? { disabledMcps } : {}),
        ...(disabledSkills.length > 0 ? { disabledSkills } : {}),
        ...(session.disabledSkillIds ? { chatDisabledSkillIds: session.disabledSkillIds } : {}),
      },
    };
  }

  /** The chat so far, including the turn in progress: from the event log, else from the live buffer. */
  async getSideContextEvents(sessionId: string): Promise<HarnessEvent[]> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (session.harnessRehome) await session.harnessRehome.done;
    const logId = session.harnessConversationId ?? session.conversationId;
    if (logId && this.harnessLog?.read) {
      const records = await this.harnessLog.read(session.agent, logId, { hydrateImages: false });
      if (records.length > 0) return records;
    }
    return session.events.map(({ event }) => ({
      v: 1,
      id: String(event.seq),
      seq: event.seq,
      sessionSeq: event.seq,
      ts: Date.parse(event.timestamp),
      agent: session.agent,
      conversationId: logId ?? session.sessionId,
      sessionId,
      event: event.event,
    }));
  }

  getQueue(sessionId: string): QueuedMessage[] {
    const session = this.sessions.get(sessionId);
    return session ? this.cloneQueue(session) : [];
  }

  checkMessage(sessionId: string, images?: ImageAttachment[]): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    this.precheckMessage(session, images);
  }

  /** Sends now if the session is idle, else queues. A failed send leaves the message queued. */
  queueOrSend(
    sessionId: string,
    text: string,
    images?: ImageAttachment[],
    source: 'user' | 'supervisor' | 'handoff' | 'scheduler' = 'user',
  ): { outcome: 'sent' | 'queued'; queue: QueuedMessage[]; reason?: string } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (session.rewinding) throw new SessionBusyError();
    let reason: string | undefined;
    const idle = session.status === 'idle';
    if (idle && session.queue.length === 0) {
      const token = session.turnToken;
      try {
        this.sendMessage(sessionId, text, images, source);
        return { outcome: 'sent', queue: [] };
      } catch (err) {
        // Once the turn has started the message is in the chat: queueing it would run it twice.
        if (session.turnToken !== token || err instanceof InvalidMessageError) throw err;
        reason = (err as Error).message;
      }
    }
    const item: QueuedMessage = {
      id: crypto.randomUUID(),
      text,
      ...(images && images.length > 0 ? { images } : {}),
      ...(source !== 'user' ? { source } : {}),
      createdAt: new Date().toISOString(),
    };
    session.queue.push(item);
    this.pushEvent(session, { type: 'queue_updated', queue: this.cloneQueue(session) });
    if (idle && !reason) this.dispatchNextQueued(session);
    return {
      outcome: session.queue.includes(item) ? 'queued' : 'sent',
      queue: this.cloneQueue(session),
      ...(reason ? { reason } : {}),
    };
  }

  /**
   * Emits a side agent's finish event. If the session was closed meanwhile it only goes to its log,
   * and only where the log still holds the start: a deleted log is not recreated.
   */
  sideFinisher(sessionId: string): (side: SideAgentInfo) => Promise<void> {
    const session = this.sessions.get(sessionId);
    return async (side) => {
      const event = { type: 'side_finished' as const, side };
      if (!session) return;
      if (this.sessions.get(sessionId) === session) {
        this.pushEvent(session, event);
        return;
      }
      const logId = session.harnessConversationId ?? session.conversationId;
      if (!logId || !this.harnessLog?.read) return;
      await withSideClosureLock(`${session.agent}:${logId}`, async () => {
        const events = await this.harnessLog!.read!(session.agent, logId, { hydrateImages: false });
        if (orphanedSides(events).some((open) => open.id === side.id)) {
          await this.harnessLog!.append!(session.agent, logId, sessionId, event);
        }
      }).catch((err) => console.warn(`[harness-log] ${sessionId}: could not log a closed side agent:`, (err as Error).message));
    };
  }

  addSideReport(sessionId: string, report: SideReport): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.sideReports = capSideReports([
      ...(session.sideReports ?? []),
      { ...report, finishedSeq: session.nextSeq - 1, wakes: report.status !== 'cancelled' },
    ]);
    this.scheduleAutoTurn(session);
  }

  /** While a gate returns true, side reports do not start a turn on their own. */
  addAutoTurnGate(gate: (sessionId: string) => boolean): () => void {
    this.autoTurnGates.push(gate);
    return () => {
      const index = this.autoTurnGates.indexOf(gate);
      if (index >= 0) this.autoTurnGates.splice(index, 1);
    };
  }

  /** True while the chat is working or something will make it continue without the user. */
  hasPendingWork(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.status === 'running' || session.rewinding || session.queue.length > 0) return true;
    if (this.sideAgents?.hasRunning(sessionId)) return true;
    const now = Date.now();
    if (session.subagents.some((a) =>
      a.status === 'running' &&
      (a.kind !== 'background' || now - Date.parse(a.startedAt) < BACKGROUND_WORK_MAX_MS))) return true;
    // Side reports start a turn of their own, unless automatic turns are held.
    return Boolean(
      session.sideReports?.some((r) => r.wakes && r.deliveredSeq === undefined) &&
      !session.autoHeld && !session.handoffHeld && !this.autoTurnGates.some((gate) => gate(sessionId)),
    );
  }

  /** What an automatic handoff has to wait for, and the tasks it would leave behind. */
  getHandoffActivity(sessionId: string): HandoffActivity {
    const session = this.sessions.get(sessionId);
    if (!session) return { turnRunning: false, busy: false, running: [], stopped: [] };
    const running = session.subagents.filter((a) => a.status === 'running').map(cloneSubagent);
    return {
      turnRunning: session.status === 'running' || session.rewinding || session.queue.length > 0,
      // hasPendingWork ignores old background tasks; a handoff would still stop them.
      busy: running.length > 0 || this.hasPendingWork(sessionId),
      running,
      stopped: session.subagents.filter(isStoppedBackground).map(cloneSubagent),
    };
  }

  /** A gate reopened: pending side reports may now start their turn. */
  recheckAutoTurn(sessionId: string, options: { handoffAbandoned?: boolean } = {}): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (options.handoffAbandoned) session.handoffHeld = false;
    this.scheduleAutoTurn(session);
  }

  /** What side agents resolved in this chat, for agents launched on its behalf. */
  async getResolvedSideContext(sessionId: string): Promise<string> {
    return resolvedSideContext(await this.getSideContextEvents(sessionId));
  }

  private scheduleAutoTurn(session: ManagedSession): void {
    if (session.autoTurnTimer || !session.sideReports?.some((r) => r.wakes && r.deliveredSeq === undefined)) return;
    session.autoTurnTimer = setTimeout(() => {
      session.autoTurnTimer = undefined;
      this.startAutoTurn(session);
    }, this.sideReportDebounceMs);
    session.autoTurnTimer.unref?.();
  }

  private startAutoTurn(session: ManagedSession): void {
    const id = session.sessionId;
    if (
      this.shuttingDown || this.sessions.get(id) !== session || session.rewinding || session.autoHeld || session.handoffHeld ||
      session.status !== 'idle' || session.turnOpen || session.queue.length > 0 || session.openRequests?.size ||
      !session.sideReports?.some((r) => r.wakes && r.deliveredSeq === undefined) ||
      this.autoTurnGates.some((gate) => gate(id))
    ) return;
    const token = session.turnToken;
    try {
      this.sendMessage(id, AUTO_REPORT_TEXT, undefined, 'side_report', true);
    } catch (err) {
      this.failAutoTurn(session, session.turnToken !== token, err);
    }
  }

  /** The automatic turn was not accepted: close it; the reports stay pending and nothing retries by itself. */
  private failAutoTurn(session: ManagedSession, started: boolean, err: unknown): void {
    this.pushEvent(session, { type: 'error', message: err instanceof Error ? err.message : String(err) });
    session.autoHeld = true;
    if (!started) return;
    this.retireProcess(session, 'automatic turn failed');
    session.status = 'idle';
    this.endTurn(session);
    this.pushEvent(session, { type: 'status_change', status: 'idle' });
  }

  dropSideReportBranch(sessionId: string, sideId: string): void {
    for (const report of this.sessions.get(sessionId)?.sideReports ?? []) {
      if (report.id === sideId) delete report.branch;
    }
  }

  /** Hands a message to the agent, with pending side reports; they stay pending if this throws. */
  private deliver(
    session: ManagedSession,
    proc: AgentProcess,
    text: string,
    images: ImageAttachment[] | undefined,
    source: MessageSource,
    automatic: boolean,
  ): void {
    // A prefix would turn a slash command into plain text; a handoff note is not the place either.
    const reports = text.startsWith('/') || source === 'handoff'
      ? []
      : (session.sideReports ?? []).filter((r) => r.deliveredSeq === undefined && !(automatic && r.status === 'cancelled'));
    proc.sendUserMessage(reports.length > 0 ? withSideReports(text, reports) : text, images);
    if (reports.length === 0) return;
    for (const report of reports) report.deliveredSeq = session.currentTurnStartSeq;
    this.pushEvent(session, { type: 'side_reports_delivered', ids: reports.map((r) => r.id) });
  }

  /** Adds/updates an external (delegation) activity; `null` removes it. Completed entries stay until the next user turn. */
  updateExternalSubagent(sessionId: string, id: string, subagent: SubagentInfo | null): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.subagents = session.subagents.filter((item) => item.id !== id);
    if (subagent) {
      this.externalSubagentIds.add(id);
      session.subagents.push(cloneSubagent(subagent));
    } else {
      this.externalSubagentIds.delete(id);
    }
    this.pushEvent(session, { type: 'subagents_updated', subagents: session.subagents.map(cloneSubagent) });
  }

  /** Drops completed entries when a new user turn begins, preserving any still-running ones. */
  private pruneCompletedSubagents(session: ManagedSession): void {
    const kept = session.subagents.filter((item) => item.status === 'running');
    if (kept.length === session.subagents.length) return;
    for (const item of session.subagents) {
      if (item.status !== 'running') this.externalSubagentIds.delete(item.id);
    }
    session.subagents = kept;
    this.pushEvent(session, { type: 'subagents_updated', subagents: session.subagents.map(cloneSubagent) });
  }

  private pushEvent(session: ManagedSession, event: StreamEventPayload): void {
    // Chrome connecting or leaving is not activity of the chat.
    const live = event.type === 'browser_status' || event.type === 'side_progress' || event.type === 'session_settings';
    if (!live) session.lastActivityAt = Date.now();
    if (event.type === 'text_delta') {
      session.lastAssistantText += event.text;
    } else if (event.type === 'user_message') {
      session.lastAssistantText = '';
    }
    const seqEvent: SequencedEvent = {
      seq: session.nextSeq++,
      timestamp: new Date().toISOString(),
      event,
    };
    // Live state is not history. Browser confirmations keep typed text and addresses out of the log.
    if (event.type === 'approval_requested' && (event.tool === 'browser_click' || event.tool === 'browser_type')) {
      const { details: _details, ...logged } = event;
      this.logHarnessEvent(session, logged, seqEvent.seq);
    } else if (!live) {
      this.logHarnessEvent(session, event, seqEvent.seq);
    }
    if (event.type === 'text_delta' || event.type === 'thinking_delta') {
      const prev = session.events[session.events.length - 1];
      if (
        prev &&
        prev.event.event.type === event.type &&
        prev.firstSeq >= session.currentTurnStartSeq
      ) {
        const mergedText = prev.event.event.text + event.text;
        prev.event = {
          seq: seqEvent.seq,
          timestamp: prev.event.timestamp,
          event: { type: event.type, text: mergedText },
        };
        prev.endOffsets!.push(mergedText.length);
      } else {
        session.events.push({
          firstSeq: seqEvent.seq,
          event: { ...seqEvent, event: { ...event } },
          endOffsets: [event.text.length],
        });
      }
    } else {
      if (event.type === 'subagents_updated' || live) {
        // Each event carries the full state: only the latest one is worth replaying, and
        // updates must not evict real chat history from the bounded buffer.
        const idx = session.events.findIndex((e) =>
          e.event.event.type === event.type &&
          (event.type !== 'side_progress' || (e.event.event as typeof event).id === event.id));
        if (idx >= 0) session.events.splice(idx, 1);
      }
      session.events.push({ firstSeq: seqEvent.seq, event: seqEvent });
    }
    if (event.type === 'approval_requested' || event.type === 'user_question') {
      (session.openRequests ??= new Set()).add(event.requestId);
    } else if (event.type === 'mcp_request_resolved' && session.openRequests?.delete(event.requestId)) {
      this.scheduleAutoTurn(session);
    }
    this.trimBuffer(session);
    for (const listener of session.listeners) {
      listener(seqEvent);
    }
    if (this.eventHooks.size > 0) {
      const ctx: SessionEventContext = {
        sessionId: session.sessionId,
        agent: session.agent,
        cwd: session.cwd,
        projectCwd: session.projectCwd,
        conversationId: session.conversationId,
        lastAssistantText: session.lastAssistantText,
        rewinding: session.rewinding,
      };
      for (const hook of this.eventHooks) {
        try {
          hook(ctx, event);
        } catch {
          // Never let a hook break session streaming
        }
      }
    }
    // The turn ended or a new process took over: tell clients the pending effort changed.
    if (this.effortPending(session) !== Boolean(session.announcedEffortPending)) this.announceSettings(session);
  }

  /** A live turn runs with another effort than the chat has now. */
  private effortPending(session: ManagedSession): boolean {
    return session.status === 'running' && session.process !== null && session.effort !== session.processEffort;
  }

  private announceSettings(session: ManagedSession): void {
    const effortPending = this.effortPending(session);
    session.announcedEffortPending = effortPending;
    this.pushEvent(session, {
      type: 'session_settings',
      ...(session.model ? { model: session.model } : {}),
      ...(session.effort ? { effort: session.effort } : {}),
      effortPending,
    });
  }

  private warnKilledBackground(session: ManagedSession, reason: string): void {
    const count = session.subagents.filter(isRunningBackground).length;
    if (count > 0) {
      console.warn(`[sessions] ${session.sessionId}: ${reason}, killed ${count} running background task(s)`);
    }
  }

  /**
   * No process means no process-owned agent: clears non-external entries and preserves delegations.
   * Killed background tasks stay, marked as stopped, until the next user turn.
   */
  private clearSubagents(session: ManagedSession): void {
    const kept = session.subagents.flatMap((item) => {
      if (this.externalSubagentIds.has(item.id)) return [item];
      return isRunningBackground(item) || isStoppedBackground(item) ? [stopBackground(item)] : [];
    });
    if (kept.length === session.subagents.length && kept.every((item, i) => item === session.subagents[i])) return;
    session.subagents = kept;
    this.pushEvent(session, { type: 'subagents_updated', subagents: session.subagents.map(cloneSubagent) });
  }

  private cloneQueue(session: ManagedSession): QueuedMessage[] {
    return session.queue.map((item) => ({
      ...item,
      ...(item.images ? { images: item.images.map((img) => ({ ...img })) } : {}),
    }));
  }

  private dispatchNextQueued(session: ManagedSession): void {
    if (session.rewinding || session.status !== 'idle' || session.queue.length === 0) return;
    const next = session.queue.shift()!;
    this.pushEvent(session, { type: 'queue_updated', queue: this.cloneQueue(session) });
    try {
      this.sendMessage(session.sessionId, next.text, next.images, next.source);
    } catch (err) {
      session.queue.unshift(next);
      this.pushEvent(session, { type: 'queue_updated', queue: this.cloneQueue(session) });
      this.pushEvent(session, {
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Rejects attachments the agent cannot take before anything is emitted or persisted. */
  private precheckMessage(session: ManagedSession, images?: ImageAttachment[]): void {
    if (session.agent !== 'native') return;
    const checked = validateNativeImages(images);
    if (!checked.ok) throw new InvalidMessageError(checked.message);
  }

  enqueueMessage(
    sessionId: string,
    text: string,
    images?: ImageAttachment[],
    source: 'user' | 'supervisor' | 'handoff' | 'scheduler' = 'user',
  ): EnqueueMessageResponse {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (session.rewinding) throw new SessionBusyError();
    this.precheckMessage(session, images);
    if (session.status === 'idle' && session.queue.length === 0) {
      this.sendMessage(sessionId, text, images, source);
      return { queued: false, queue: [] };
    }
    const item: QueuedMessage = {
      id: crypto.randomUUID(),
      text,
      ...(images && images.length > 0 ? { images } : {}),
      ...(source !== 'user' ? { source } : {}),
      createdAt: new Date().toISOString(),
    };
    session.queue.push(item);
    const queue = this.cloneQueue(session);
    this.pushEvent(session, { type: 'queue_updated', queue });
    if (session.status === 'idle') {
      this.dispatchNextQueued(session);
      return { queued: true, item, queue: this.cloneQueue(session) };
    }
    return { queued: true, item, queue };
  }

  removeQueuedMessage(sessionId: string, queueId: string): RemoveQueuedResponse {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (session.rewinding) throw new SessionBusyError();
    const idx = session.queue.findIndex((item) => item.id === queueId);
    if (idx === -1) {
      return { removed: false, queue: this.cloneQueue(session) };
    }
    session.queue.splice(idx, 1);
    const queue = this.cloneQueue(session);
    this.pushEvent(session, { type: 'queue_updated', queue });
    return { removed: true, queue };
  }

  interruptAndSendNow(
    sessionId: string,
    text?: string,
    images?: ImageAttachment[],
  ): InterruptSendResponse {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (session.rewinding) throw new SessionBusyError();
    if (images && images.length > 0) this.precheckMessage(session, images);

    const hasDraftText = typeof text === 'string' && text.trim().length > 0;
    const hasDraftImages = Array.isArray(images) && images.length > 0;

    let targetText: string;
    let targetImages: ImageAttachment[] | undefined;
    let dequeued: QueuedMessage | undefined;

    if (hasDraftText || hasDraftImages) {
      targetText = text ?? '';
      targetImages = hasDraftImages ? images : undefined;
    } else if (session.queue.length > 0) {
      dequeued = session.queue.shift()!;
      this.pushEvent(session, { type: 'queue_updated', queue: this.cloneQueue(session) });
      targetText = dequeued.text;
      targetImages = dequeued.images;
    } else {
      return { sent: false, queue: [] };
    }

    if (session.status === 'running' || session.process !== null) {
      this.cancelTurn(sessionId);
    }
    try {
      this.sendMessage(sessionId, targetText, targetImages);
    } catch (err) {
      if (dequeued) {
        session.queue.unshift(dequeued);
        this.pushEvent(session, { type: 'queue_updated', queue: this.cloneQueue(session) });
      }
      throw err;
    }
    return { sent: true, queue: this.cloneQueue(session) };
  }

  private async snapshotBeforeTurn(session: ManagedSession, seq: number, token: number, prompt: string): Promise<void> {
    if (!this.checkpointTurnsEnabled) return;
    try {
      const label = [...prompt.trim()].slice(0, MAX_CHECKPOINT_LABEL_LENGTH).join('') || undefined;
      const checkpoint = await this.checkpoints.snapshot(session.cwd, session.checkpointKey, seq, label);
      if (!checkpoint) return;
      if (session.turnToken !== token || session.status !== 'running') {
        await this.checkpoints.remove(session.cwd, session.checkpointKey, seq);
        return;
      }
      session.turnCheckpoint = { seq, tree: checkpoint.tree, token };
    } catch (err) {
      console.warn(`[checkpoints] ${session.sessionId}: snapshot failed; continuing turn:`, (err as Error).message);
    }
  }

  private finishCheckpointTurn(session: ManagedSession, token?: number): void {
    const checkpoint = session.turnCheckpoint;
    if (!checkpoint || (token !== undefined && checkpoint.token !== token)) return;
    session.turnCheckpoint = undefined;
    void this.checkpoints.dropIfUnchanged(session.cwd, session.checkpointKey, checkpoint.seq, checkpoint.tree).catch((err) => {
      console.warn(`[checkpoints] ${session.sessionId}: could not finalize checkpoint:`, (err as Error).message);
    });
  }

  listCheckpoints(sessionId: string): Promise<CheckpointListItem[]> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    return this.checkpoints.list(session.cwd, session.checkpointKey).then((items) => items.map(({ seq, createdAt, label, filesChanged }) => ({ seq, createdAt, label, filesChanged })));
  }

  async createCheckpoint(sessionId: string, label?: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (session.rewinding) throw new SessionBusyError();
    if (label !== undefined && [...label].length > MAX_CHECKPOINT_LABEL_LENGTH) {
      throw new Error(`Checkpoint label must be ${MAX_CHECKPOINT_LABEL_LENGTH} characters or fewer`);
    }
    const seq = Math.max(0, session.nextSeq - 1);
    const checkpoint = await this.checkpoints.snapshot(
      session.cwd,
      session.checkpointKey,
      seq,
      label,
      `manual-${seq}-${crypto.randomUUID()}`,
    );
    if (!checkpoint) throw new Error('Checkpoint requires a Git repository');
    return { ref: checkpoint.ref, seq: checkpoint.seq };
  }

  async rewindSession(sessionId: string, seq: number): Promise<RewindSessionResponse | null> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (session.rewinding || session.status === 'running' || session.turnOpen) throw new SessionBusyError();
    session.rewinding = true;
    try {
      return await this.performRewind(session, seq);
    } finally {
      session.rewinding = false;
    }
  }

  private async resolveCheckpointLogContext(
    session: ManagedSession,
    seq: number,
  ): Promise<{
    sourceConversationId?: string;
    harnessSeq?: number;
    prompt: string;
    prompts: string[];
    targetPromptIndex: number;
  }> {
    if (session.harnessRehome) await session.harnessRehome.done;
    const sourceConversationId = session.harnessConversationId ?? session.conversationId;
    if (sourceConversationId && this.harnessLog?.read) {
      await this.harnessLog.flush?.();
      const records = await this.harnessLog.read(session.agent, sourceConversationId, { hydrateImages: false });
      const userRecords = records.filter((record) => record.event.type === 'user_message');
      const expectedPrompt = session.checkpointPrompts.get(seq);
      const chainId = session.checkpointKey.slice(session.checkpointKey.indexOf(':') + 1);
      const mapped = session.checkpointHarnessSeq.get(seq);
      const target = (mapped?.conversationId === sourceConversationId
        ? userRecords.find((record) => record.seq === mapped.seq)
        : undefined) ?? userRecords
        .filter((record) => {
          if (record.sessionSeq !== undefined) return record.sessionSeq === seq;
          return record.sessionId === chainId && (expectedPrompt === undefined || record.event.type === 'user_message' && record.event.text === expectedPrompt);
        })
        .sort((a, b) => b.seq - a.seq)[0] ?? userRecords
        .filter((record) => record.sessionSeq !== undefined && record.sessionSeq <= seq)
        .sort((a, b) => (b.sessionSeq ?? 0) - (a.sessionSeq ?? 0) || b.seq - a.seq)[0];
      if (target?.event.type === 'user_message') {
        const prompts = userRecords.map((record) => record.event.type === 'user_message' ? record.event.text : '');
        return {
          sourceConversationId,
          harnessSeq: target.seq,
          prompt: target.event.text,
          prompts,
          targetPromptIndex: userRecords.indexOf(target),
        };
      }
    }

    const localUsers = session.events
      .filter((entry) => entry.firstSeq <= seq && entry.event.event.type === 'user_message')
      .map((entry) => ({ seq: entry.firstSeq, text: (entry.event.event as Extract<StreamEventPayload, { type: 'user_message' }>).text }));
    const targetIndex = localUsers.findIndex((entry) => entry.seq === seq);
    const target = targetIndex >= 0 ? localUsers[targetIndex] : [...localUsers].reverse().find((entry) => entry.seq <= seq);
    return {
      sourceConversationId,
      prompt: target?.text ?? session.checkpointPrompts.get(seq) ?? '',
      prompts: localUsers.map((entry) => entry.text),
      targetPromptIndex: target ? localUsers.indexOf(target) : -1,
    };
  }

  private async performRewind(session: ManagedSession, seq: number): Promise<RewindSessionResponse | null> {
    const checkpoint = (await this.checkpoints.list(session.cwd, session.checkpointKey))
      .filter((item) => item.seq === seq)
      .sort((a, b) => Number(b.ref.includes('/manual-')) - Number(a.ref.includes('/manual-')) || b.createdAt.localeCompare(a.createdAt))[0];
    if (!checkpoint) return null;
    const isManualCheckpoint = checkpoint.ref.includes('/manual-');
    const logContext = isManualCheckpoint ? undefined : await this.resolveCheckpointLogContext(session, seq);
    const prompt = logContext?.prompt ?? '';

    // Side agents must not write while, or report on work done before, the files are rewound.
    await this.sideAgents?.cancelForRewind(session.sessionId);
    const restored = await this.checkpoints.restore(session.cwd, session.checkpointKey, seq);
    if (!restored) return null;
    // A turn checkpoint precedes its user message; a manual one includes the event it was taken at.
    const cut = isManualCheckpoint ? seq + 1 : seq;
    const after = (session.sideReports ?? []).filter((r) => (r.finishedSeq ?? 0) >= cut);
    session.sideReports = session.sideReports?.filter((r) => !after.includes(r));
    for (const report of session.sideReports ?? []) {
      report.wakes = false;
      if (!isManualCheckpoint && (report.deliveredSeq ?? -1) >= cut) report.deliveredSeq = undefined;
    }
    // A manual rewind leaves the log as is: record the dropped reports so a restart skips them.
    if (isManualCheckpoint && after.length > 0) {
      this.pushEvent(session, { type: 'side_reports_delivered', ids: after.map((r) => r.id) });
    }
    if (isManualCheckpoint) {
      return {
        restoredFiles: restored.restoredFiles,
        conversationRewound: false,
        prompt: '',
        safetyRef: restored.safetyRef,
      };
    }

    const turnLogContext = logContext!;
    const previousConversationId = session.conversationId;
    let nativeForked = false;
    if (turnLogContext.sourceConversationId && turnLogContext.harnessSeq !== undefined && this.harnessLog?.fork) {
      try {
        await this.harnessLog.flush?.();
        const forkId = crypto.randomUUID();
        await this.harnessLog.fork(
          session.agent,
          turnLogContext.sourceConversationId,
          Math.max(0, turnLogContext.harnessSeq - 1),
          forkId,
        );
        if (session.agent === 'native' && session.conversationId && this.harnessLog.setHead) {
          await this.harnessLog.setHead(
            session.agent,
            session.conversationId,
            forkId,
            session.checkpointKey.slice(session.checkpointKey.indexOf(':') + 1),
          );
        }
        session.harnessConversationId = forkId;
        // Native respawns from the forked log (historyConversationId), so its conversation is rewound too.
        if (session.agent === 'native') nativeForked = true;
      } catch (err) {
        console.warn(`[harness-log] ${session.sessionId}: could not fork event log:`, (err as Error).message);
      }
    }

    let conversationRewound = nativeForked;
    session.resumeAtMessageId = undefined;
    session.forkSession = undefined;
    session.resumeConversationId = undefined;
    if (session.agent === 'claude' && previousConversationId && turnLogContext.targetPromptIndex >= 0) {
      const resumePoint = await findClaudeResumeMessageId(
        previousConversationId,
        turnLogContext.prompts,
        turnLogContext.targetPromptIndex,
        this.claudeProjectsDir,
      );
      if (resumePoint?.firstPrompt) {
        session.conversationId = undefined;
        session.modelReset = false;
        conversationRewound = true;
      } else if (resumePoint?.messageId) {
        session.resumeAtMessageId = resumePoint.messageId;
        session.forkSession = true;
        session.resumeConversationId = previousConversationId;
        conversationRewound = true;
      }
    }

    if (session.process) {
      this.retired.add(session.process);
      session.process.kill();
      session.process = null;
      this.cancelSessionRequests(session.sessionId);
    }
    session.status = 'idle';
    session.turnOpen = false;
    session.events = [];
    session.queue = [];
    for (const turnSeq of session.checkpointPrompts.keys()) {
      if (turnSeq > seq) session.checkpointPrompts.delete(turnSeq);
    }
    for (const turnSeq of session.checkpointHarnessSeq.keys()) {
      if (turnSeq > seq) session.checkpointHarnessSeq.delete(turnSeq);
    }
    this.pushEvent(session, { type: 'rewound', seq, conversationRewound });
    this.clearSubagents(session);
    return {
      restoredFiles: restored.restoredFiles,
      conversationRewound,
      prompt,
      safetyRef: restored.safetyRef,
    };
  }

  sendMessage(
    sessionId: string,
    text: string,
    images?: ImageAttachment[],
    source: MessageSource = 'user',
    automatic = false,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (session.rewinding) throw new SessionBusyError();
    this.precheckMessage(session, images);
    // Opening a chat does not make it tillr's; sending a message in it does.
    this.registerTillrChat(session.conversationId);
    const proc = this.ensureProcess(session);
    if (session.status === 'running') {
      console.warn(`[stream] ${session.sessionId}: user_message sent while turn is still running`);
    }
    this.pruneCompletedSubagents(session);
    session.currentTurnStartSeq = session.nextSeq;
    session.status = 'running';
    const turnToken = ++session.turnToken;
    // A handoff note turn keeps an earlier user stop in place.
    if (!automatic && source !== 'handoff') session.autoHeld = false;
    session.handoffHeld = source === 'handoff';
    this.beginTurn(session);
    session.warnedIdleEventTypes.clear();
    this.pushEvent(session, {
      type: 'user_message',
      text,
      ...(images && images.length > 0 ? { images } : {}),
      ...(source !== 'user' ? { source } : {}),
    });
    session.checkpointPrompts.set(session.currentTurnStartSeq, text);
    this.pushEvent(session, { type: 'status_change', status: 'running' });
    const userMessageSeq = session.currentTurnStartSeq;
    if (this.checkpointTurnsEnabled) {
      void this.snapshotBeforeTurn(session, userMessageSeq, turnToken, text).then(() => {
        if (session.process === proc && session.status === 'running' && session.turnToken === turnToken) {
          try {
            this.deliver(session, proc, text, images, source, automatic);
          } catch (err) {
            if (!automatic) throw err;
            this.failAutoTurn(session, true, err);
          }
        } else {
          this.finishCheckpointTurn(session, turnToken);
        }
      });
    } else {
      this.deliver(session, proc, text, images, source, automatic);
    }
  }

  getSupervisorContext(sessionId: string): { cwd: string; projectCwd: string; agent: AgentType; rewinding: boolean; lastActivityAt: number; running: boolean } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    return { cwd: session.cwd, projectCwd: session.projectCwd, agent: session.agent, rewinding: session.rewinding, lastActivityAt: session.lastActivityAt, running: session.status === 'running' };
  }

  async getCompletedTurnChanges(sessionId: string): Promise<string[] | undefined> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (!this.checkpointTurnsEnabled) return undefined;
    // No snapshot for this turn (non-git cwd or failed snapshot): change tracking is unavailable.
    if (!session.lastCompletedCheckpoint) return undefined;
    return this.checkpoints.changedFilesSinceTree(session.cwd, session.lastCompletedCheckpoint.tree);
  }

  getHandoffInfo(sessionId: string): { agent: AgentType; cwd: string; projectCwd: string; model?: string; effort?: EffortLevel; billingMode?: NativeBillingMode; requireApprovalForExternalGithub?: boolean } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    return {
      agent: session.agent,
      cwd: session.cwd,
      projectCwd: session.projectCwd,
      model: session.model,
      effort: session.effort,
      billingMode: session.billingMode,
      ...(isRestricted(session) ? { requireApprovals: true } : {}),
      ...(session.externalGithubGated ? { requireApprovalForExternalGithub: true } : {}),
    };
  }

  getLaunchSettings(sessionId: string): Pick<ManagedSession, 'agent' | 'model' | 'effort'> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    return { agent: session.agent, model: session.model, effort: session.effort };
  }

  updateSession(sessionId: string, changes: UpdateSessionRequest): SessionSettingsResponse {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    // Effort alone may change mid-turn: the running process is replaced before the next turn.
    const running = session.status === 'running';
    const effortOnly = changes.effort !== undefined &&
      Object.entries(changes).every(([key, value]) => key === 'effort' || value === undefined);
    if (session.rewinding || (running && !effortOnly)) throw new SessionBusyError();

    const model = changes.model === undefined ? session.model : changes.model ?? undefined;
    const chrome = changes.chrome ?? session.chrome;
    const effort = changes.effort === undefined ? session.effort : changes.effort ?? undefined;
    const disableSkills = changes.disableSkills ?? session.disableSkills;
    const safeMode = changes.safeMode ?? session.safeMode;
    const enabledMcps =
      changes.enabledMcps === undefined
        ? session.enabledMcps
        : changes.enabledMcps === null
          ? undefined
          : [...changes.enabledMcps];

    const mcpsChanged =
      JSON.stringify(enabledMcps ?? null) !== JSON.stringify(session.enabledMcps ?? null);
    const disabledSkillIds =
      changes.disabledSkillIds === undefined
        ? session.disabledSkillIds
        : changes.disabledSkillIds?.length
          ? [...changes.disabledSkillIds]
          : undefined;
    const skillsChanged =
      JSON.stringify(disabledSkillIds ?? null) !== JSON.stringify(session.disabledSkillIds ?? null);

    if (
      model !== session.model ||
      chrome !== session.chrome ||
      effort !== session.effort ||
      disableSkills !== session.disableSkills ||
      safeMode !== session.safeMode ||
      mcpsChanged ||
      skillsChanged
    ) {
      const announce = model !== session.model || effort !== session.effort;
      if (model !== session.model) {
        // Without a conversation there is no previous model to override.
        session.modelReset =
          model === undefined && session.conversationId !== undefined && MODEL_RESET_AGENTS.has(session.agent);
        session.model = model;
        this.syncModelReset(session, true);
      }
      const chromeChanged = chrome !== session.chrome;
      session.chrome = chrome;
      session.effort = effort;
      session.disableSkills = disableSkills;
      session.safeMode = safeMode;
      session.enabledMcps = enabledMcps;
      session.disabledSkillIds = disabledSkillIds;
      if (chromeChanged) this.syncChrome(session, true);
      session.lastActivityAt = Date.now();
      // These are launch flags: the next message respawns the agent and resumes the conversation.
      if (!running) this.retireProcess(session, 'settings changed');
      if (announce) this.announceSettings(session);
    }
    return { model, chrome, effort, effortPending: this.effortPending(session), disableSkills, safeMode, enabledMcps, disabledSkillIds };
  }

  /** Remembers that tillr owns this conversation, so it is never mistaken for an automated one. */
  private registerTillrChat(conversationId: string | undefined): void {
    if (!this.tillrChats || !conversationId) return;
    this.tillrChats.add(conversationId).catch((err) => {
      console.warn('[tillr-chats] could not save conversation id:', (err as Error).message);
    });
  }

  /** Registry of tillr-owned conversation ids; an empty one when none is configured. */
  async getTillrChats(): Promise<{ since: number | null; ids: Set<string> }> {
    if (!this.tillrChats) return { since: null, ids: new Set() };
    try {
      return await this.tillrChats.snapshot();
    } catch (err) {
      console.warn('[tillr-chats] could not read registry:', (err as Error).message);
      return { since: null, ids: new Set() };
    }
  }

  /** Persists the Chrome flag by conversation id; writes only when something changed. */
  private syncChrome(session: ManagedSession, forceWrite = false): void {
    const store = this.chromeStore;
    const id = session.conversationId;
    if (!store || session.agent !== 'claude' || !id) return;
    if (session.chrome) {
      if (!forceWrite && session.chromePersistedId === id) return;
      session.chromePersistedId = id;
    } else {
      if (!forceWrite && session.chromePersistedId !== id) return;
      session.chromePersistedId = undefined;
    }
    store.set(id, session.chrome).catch((err) => {
      console.warn('[chrome] could not save setting:', (err as Error).message);
    });
  }

  /** Persists the model reset flag by conversation id; writes only when something changed. */
  private syncModelReset(session: ManagedSession, forceWrite = false): void {
    const store = this.modelResetStore;
    const id = session.conversationId;
    if (!store || !MODEL_RESET_AGENTS.has(session.agent) || !id) return;
    const on = Boolean(session.modelReset);
    if (!forceWrite && (on ? session.modelResetPersistedId === id : session.modelResetPersistedId !== id)) return;
    session.modelResetPersistedId = on ? id : undefined;
    store.set(session.agent, id, on).catch((err) => {
      console.warn('[model-reset] could not save setting:', (err as Error).message);
    });
  }

  cancelTurn(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (session.rewinding) throw new SessionBusyError();
    if (!session.process) return false;

    const targetProc = session.process;
    // Retire and detach immediately so late error/turn_complete events from the cancelled process
    // cannot leak into the next turn, and any subsequent sendMessage spawns a fresh process via --resume
    this.retired.add(targetProc);
    session.process = null;
    targetProc.cancel();
    this.warnKilledBackground(session, 'turn cancelled');
    this.cancelSessionRequests(sessionId);
    this.clearSubagents(session);
    if (session.status === 'running') session.autoHeld = true;
    session.status = 'idle';
    this.endTurn(session);
    this.pushEvent(session, { type: 'status_change', status: 'idle' });

    this.killTimers.set(
      targetProc,
      setTimeout(() => {
        this.killTimers.delete(targetProc);
        targetProc.kill();
      }, this.cancelGraceMs),
    );
    return true;
  }

  subscribe(
    sessionId: string,
    sinceSeq: number,
    listener: (ev: SequencedEvent) => void,
  ): () => void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);

    const oldest = session.events[0]?.firstSeq;
    if (oldest !== undefined && sinceSeq < oldest - 1) {
      console.warn(
        `[stream] ${sessionId}: replay gap, client sinceSeq=${sinceSeq} but buffer starts at ${oldest}`,
      );
    }
    for (const entry of session.events) {
      if (entry.event.seq <= sinceSeq) continue;
      if (entry.endOffsets && sinceSeq >= entry.firstSeq) {
        const startOffset = entry.endOffsets[sinceSeq - entry.firstSeq];
        const ev = entry.event.event;
        if (ev.type === 'text_delta' || ev.type === 'thinking_delta') {
          const remaining = ev.text.slice(startOffset);
          if (remaining.length > 0) {
            listener({
              seq: entry.event.seq,
              timestamp: entry.event.timestamp,
              event: { type: ev.type, text: remaining },
            });
          }
        } else {
          listener(entry.event);
        }
      } else {
        listener(entry.event);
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

  /** Returns true if any managed session for the given agent is currently running a turn. */
  hasRunningAgent(agent: AgentType): boolean {
    for (const s of this.sessions.values()) {
      if (s.agent === agent && s.status === 'running') {
        return true;
      }
    }
    return false;
  }

  /** Number of running background subagents per conversation id (only non-zero counts). */
  getRunningSubagentCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const s of this.sessions.values()) {
      if (!s.conversationId) continue;
      const n = s.subagents.filter((a) => a.status === 'running' && a.kind !== 'background').length;
      if (n > 0) counts.set(s.conversationId, (counts.get(s.conversationId) ?? 0) + n);
    }
    return counts;
  }

  /** Number of running background shell tasks per conversation id (only non-zero counts). */
  getBackgroundTaskCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const s of this.sessions.values()) {
      if (!s.conversationId) continue;
      const n = s.subagents.filter(isRunningBackground).length;
      if (n > 0) counts.set(s.conversationId, (counts.get(s.conversationId) ?? 0) + n);
    }
    return counts;
  }

  shutdownAll(): void {
    // Exits caused by the shutdown are not interruptions: turns stay recorded as in flight.
    this.shuttingDown = true;
    clearInterval(this.pruneTimer);
    this.sideAgents?.shutdown();
    for (const s of this.sessions.values()) {
      clearTimeout(s.autoTurnTimer);
      s.process?.kill();
      s.process = null;
    }
    for (const [proc, timer] of this.killTimers) {
      clearTimeout(timer);
      proc.kill();
    }
    this.killTimers.clear();
    for (const id of this.sessions.keys()) this.tillrMcp?.unregisterSession(id);
  }
}
