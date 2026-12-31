import crypto from 'node:crypto';
import path from 'node:path';
import type { ActivityToolSummary, AgentType, ClaudePermissionMode, PermissionPolicy, StreamEventPayload, SubagentInfo } from '@tillr/shared';
import { MAX_RECENT_TOOLS } from '../adapters/subagentTracker.js';
import type { AgentAdapter, AgentProcess } from '../adapters/types.js';
import {
  createSessionWorktree, defaultWorktreesRoot, delegationChangedFiles, delegationDiff, removeDelegationWorktree, worktreeHeadSha,
} from '../checkpoints.js';
import type { TillrMcpHost } from '../tillrMcp/host.js';
import type { QuotaService } from '../quota.js';
import { FinalText, spawnChildAgent } from './childAgent.js';

function summarizeTask(task: string): string {
  const clean = task.replace(/\s+/g, ' ').trim();
  return clean.length > 60 ? `${clean.slice(0, 57)}...` : clean;
}

export type DelegationAgent = 'claude' | 'codex' | 'agy';
export type DelegationStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface DelegationInfo {
  delegationId: string;
  parentSessionId: string;
  agent: DelegationAgent;
  task: string;
  status: DelegationStatus;
  branch: string;
  worktreePath: string;
  baseSha: string;
  startedAt: string;
  endedAt?: string;
  summary?: string;
  error?: string;
  changedFiles: string[];
}

interface DelegationLogEntry {
  timestamp: string;
  event: StreamEventPayload;
}

interface DelegationRecord {
  info: DelegationInfo;
  log: DelegationLogEntry[];
  process?: AgentProcess;
  cancel?: (reason: string) => void;
  settled: boolean;
  releaseProcess?: () => void;
}

export interface DelegationManagerOptions {
  adapters: Record<AgentType, AgentAdapter>;
  quota: Pick<QuotaService, 'getQuota'>;
  worktreesRoot?: string;
  getParentCwd: (sessionId: string) => string | null;
  getParentPermissions?: (
    sessionId: string,
    forAgent: AgentType,
  ) => {
    permissionMode?: ClaudePermissionMode;
    safeMode: boolean;
    disableSkills?: boolean;
    chatDisabledSkillIds?: string[];
    permissionPolicy?: PermissionPolicy;
  } | null;
  /** Children are registered here like a normal session of their agent, but without `delegate`. */
  tillrMcp?: Pick<TillrMcpHost, 'registerSession' | 'unregisterSession' | 'hookUrl' | 'agyHookUrl'>;
  reserveProcess: () => (() => void) | null;
  emit: (sessionId: string, event: StreamEventPayload) => void;
  updateSubagent: (sessionId: string, id: string, subagent: SubagentInfo | null) => void;
  /** What parallel side agents resolved in the parent chat, prepended to the task. */
  getSideContext?: (sessionId: string) => Promise<string>;
  /** Rules the child must get in its task because it has no runtime gate (GitHub approvals). */
  getTaskGuardrail?: (parentSessionId: string) => Promise<string | undefined>;
  /** A parallel "Send now" agy process is running or starting. */
  isAgySideBusy?: () => boolean;
  timeoutMs?: number;
  progressThrottleMs?: number;
  maxLogEntries?: number;
  maxFinishedRecords?: number;
}

export class DelegationManager {
  private readonly records = new Map<string, DelegationRecord>();
  private readonly activeByParent = new Map<string, string>();
  private readonly root: string;
  private readonly timeoutMs: number;
  private readonly progressThrottleMs: number;
  private readonly maxLogEntries: number;
  private readonly maxFinishedRecords: number;
  // Note: serializes delegated agy calls only; interactive agy sessions are out of scope for this brake.
  private agyActive = false;

  constructor(private readonly options: DelegationManagerOptions) {
    this.root = options.worktreesRoot ?? defaultWorktreesRoot();
    this.timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
    this.progressThrottleMs = options.progressThrottleMs ?? 1000;
    this.maxLogEntries = options.maxLogEntries ?? 500;
    this.maxFinishedRecords = options.maxFinishedRecords ?? 50;
  }

  async delegate(parentSessionId: string, agent: DelegationAgent, task: string, signal: AbortSignal) {
    if (!task.trim()) throw new Error('Delegation task must not be empty');
    const cwd = this.options.getParentCwd(parentSessionId);
    if (!cwd) throw new Error('Parent session not found');
    if (this.activeByParent.has(parentSessionId)) throw new Error('This session already has an active delegation');
    if (agent === 'agy' && this.agyActive) throw new Error('An agy delegation is already active');

    if (agent === 'agy' && this.options.isAgySideBusy?.()) {
      throw new Error('A parallel agy agent is running: agy cannot run another delegation until it finishes');
    }
    const delegationId = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
    this.activeByParent.set(parentSessionId, delegationId);
    if (agent === 'agy') this.agyActive = true;
    try {
      if (agent !== 'codex') {
        const quotas = await this.options.quota.getQuota();
        const quota = quotas[agent];
        const exhausted = [quota.fiveHourRemaining, quota.weeklyRemaining].some(
          (remaining) => remaining !== null && remaining < 10,
        );
        if (exhausted) throw new Error(`${agent} quota is below the 10% delegation threshold`);
      }
      if (signal.aborted) throw new Error('Delegation cancelled');
      const releaseProcess = this.options.reserveProcess();
      if (!releaseProcess) throw new Error('Maximum concurrent agent processes reached');

      const branch = `helm/delegate-${delegationId}`;
      const worktreePath = path.join(this.root, `delegate-${delegationId}`);
      let createdPath: string | null;
      try {
        createdPath = await createSessionWorktree(cwd, worktreePath, branch);
      } catch (error) {
        releaseProcess();
        throw error;
      }
      if (!createdPath) {
        releaseProcess();
        throw new Error('Delegation requires a Git repository with a commit');
      }
      if (signal.aborted) {
        releaseProcess();
        await removeDelegationWorktree(createdPath, branch);
        throw new Error('Delegation cancelled');
      }

      let baseSha: string;
      try {
        baseSha = await worktreeHeadSha(createdPath);
      } catch (error) {
        releaseProcess();
        await removeDelegationWorktree(createdPath, branch).catch(() => undefined);
        throw error;
      }

      const info: DelegationInfo = {
        delegationId,
        parentSessionId,
        agent,
        task,
        status: 'running',
        branch,
        worktreePath: createdPath,
        baseSha,
        startedAt: new Date().toISOString(),
        changedFiles: [],
      };
      const record: DelegationRecord = { info, log: [], settled: false, releaseProcess };
      this.records.set(delegationId, record);
      const taskName = summarizeTask(task);
      let toolCount = 0;
      const recentTools: ActivityToolSummary[] = [];
      const buildSubagentInfo = (
        overrides: Partial<SubagentInfo> & Pick<SubagentInfo, 'status'>,
      ): SubagentInfo => ({
        id: delegationId,
        name: taskName,
        kind: 'delegation',
        engine: agent,
        branch,
        ...(toolCount > 0 ? { toolCount } : {}),
        ...(recentTools.length > 0 ? { recentTools: recentTools.map((t) => ({ ...t })) } : {}),
        startedAt: info.startedAt,
        ...overrides,
      });

      // Running siblings get nothing live: no adapter can inject input mid-turn.
      const sideContext = (await this.options.getSideContext?.(parentSessionId).catch(() => '')) ?? '';
      // Not caught: a gated chat must not delegate without its rules.
      const guardrail = await this.options.getTaskGuardrail?.(parentSessionId);
      const prompt = [guardrail, sideContext, task].filter(Boolean).join('\n\n');

      this.options.emit(parentSessionId, {
        type: 'delegation_started', delegationId, agent, task, branch, worktreePath: createdPath, startedAt: info.startedAt,
      });
      this.options.updateSubagent(
        parentSessionId,
        delegationId,
        buildSubagentInfo({ status: 'running', activity: 'Starting delegated task' }),
      );

      return await new Promise<{
        delegationId: string; status: 'done' | 'failed' | 'cancelled'; summary?: string; error?: string;
        branch: string; worktreePath: string; changedFiles: string[];
      }>((resolve) => {
        const summary = new FinalText();
        let lastError: string | undefined;
        let lastProgressAt = 0;
        let currentActivity = 'Starting delegated task';
        let pendingProgressEmit = false;
        let progressTimer: ReturnType<typeof setTimeout> | null = null;
        let timeout: ReturnType<typeof setTimeout>;
        let process: AgentProcess;
        const cancelProgressTimer = () => {
          if (progressTimer) clearTimeout(progressTimer);
          progressTimer = null;
        };
        const flushProgress = () => {
          cancelProgressTimer();
          if (record.settled) return;
          lastProgressAt = Date.now();
          if (pendingProgressEmit) {
            pendingProgressEmit = false;
            this.options.emit(parentSessionId, { type: 'delegation_progress', delegationId, activity: currentActivity });
          }
          this.options.updateSubagent(
            parentSessionId,
            delegationId,
            buildSubagentInfo({ status: 'running', activity: currentActivity }),
          );
        };
        const scheduleProgress = () => {
          const wait = lastProgressAt + this.progressThrottleMs - Date.now();
          if (wait <= 0) {
            flushProgress();
          } else if (!progressTimer) {
            progressTimer = setTimeout(flushProgress, wait);
            progressTimer.unref?.();
          }
        };
        const finish = async (status: 'done' | 'failed' | 'cancelled', error?: string) => {
          if (record.settled) return;
          record.settled = true;
          clearTimeout(timeout);
          cancelProgressTimer();
          signal.removeEventListener('abort', onAbort);
          // Always stop the child: adapters keep it alive after a turn completes.
          try { record.process?.kill(); } catch { /* already gone */ }
          this.options.tillrMcp?.unregisterSession(childSessionId);
          record.cancel = undefined;
          record.releaseProcess?.();
          record.releaseProcess = undefined;
          const finalError = status === 'cancelled' ? (error ?? 'Cancelled') : error;
          info.status = status;
          info.endedAt = new Date().toISOString();
          info.summary = summary.value || undefined;
          info.error = finalError;
          try { info.changedFiles = await delegationChangedFiles(createdPath, baseSha); } catch { info.changedFiles = []; }
          this.options.emit(parentSessionId, {
            type: 'delegation_finished', delegationId, status, ...(info.summary ? { summary: info.summary } : {}),
            ...(finalError ? { error: finalError } : {}), changedFiles: info.changedFiles, endedAt: info.endedAt,
          });
          this.options.updateSubagent(
            parentSessionId,
            delegationId,
            buildSubagentInfo({
              status: status === 'done' ? 'done' : 'error',
              changedFiles: [...info.changedFiles],
              ...(info.summary ? { summary: info.summary } : {}),
              ...(finalError ? { error: finalError } : {}),
              endedAt: info.endedAt,
            }),
          );
          this.activeByParent.delete(parentSessionId);
          if (agent === 'agy') this.agyActive = false;
          const result: {
            delegationId: string; status: 'done' | 'failed' | 'cancelled'; summary?: string; error?: string;
            branch: string; worktreePath: string; changedFiles: string[];
          } = {
            delegationId, status, ...(info.summary ? { summary: info.summary } : {}), ...(finalError ? { error: finalError } : {}),
            branch, worktreePath: createdPath, changedFiles: [...info.changedFiles],
          };
          this.evictFinished();
          resolve(result);
        };
        const onAbort = () => { void finish('cancelled', 'Delegation cancelled'); };
        record.cancel = (reason) => { void finish(reason === 'Delegation timeout' ? 'failed' : 'cancelled', reason); };
        record.process = undefined;
        const adapter = this.options.adapters[agent];
        const childSessionId = `delegation-${delegationId}`;
        try {
          const parent = this.options.getParentPermissions?.(parentSessionId, agent);
          if (this.options.getParentPermissions && !parent) throw new Error('Parent session not found');
          process = spawnChildAgent({
            adapter, agent, childSessionId, parentSessionId, cwd: createdPath, parent, mcp: this.options.tillrMcp,
          });
        } catch (error) {
          void finish('failed', (error as Error).message);
          return;
        }
        record.process = process;
        process.onEvent((event) => {
          if (record.settled) return;
          record.log.push({ timestamp: new Date().toISOString(), event });
          if (record.log.length > this.maxLogEntries) record.log.splice(0, record.log.length - this.maxLogEntries);
          if (event.type === 'text_delta') summary.add(event.text);
          else if (event.type === 'tool_use' || event.type === 'tool_result') summary.toolActivity();
          if (event.type === 'error') lastError = event.message;
          if (event.type === 'turn_complete') {
            void finish(lastError ? 'failed' : 'done', lastError);
            return;
          }
          if (event.type === 'tool_use') {
            const existing = recentTools.find((t) => t.id === event.id);
            if (existing) {
              existing.name = event.name;
              existing.status = 'running';
            } else {
              toolCount++;
              recentTools.push({ id: event.id, name: event.name, status: 'running' });
              if (recentTools.length > MAX_RECENT_TOOLS) {
                recentTools.splice(0, recentTools.length - MAX_RECENT_TOOLS);
              }
            }
            currentActivity = `Using ${event.name}`.slice(0, 120);
            pendingProgressEmit = true;
            scheduleProgress();
          } else if (event.type === 'tool_result') {
            const existing = recentTools.find((t) => t.id === event.id);
            if (existing) {
              existing.status = event.isError ? 'error' : 'done';
              scheduleProgress();
            }
          }
        });
        process.onExit((code, signalName) => {
          if (record.settled) return;
          // Exiting before turn_complete is never a success.
          void finish('failed', lastError ?? `Delegated ${agent} process exited ${signalName ? `with ${signalName}` : `with code ${code}`}`);
        });
        timeout = setTimeout(() => record.cancel?.('Delegation timeout'), this.timeoutMs);
        timeout.unref?.();
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        try {
          if (!record.settled) process.sendUserMessage(prompt);
        } catch (error) {
          void finish('failed', (error as Error).message);
        }
      });
    } catch (error) {
      this.activeByParent.delete(parentSessionId);
      if (agent === 'agy') this.agyActive = false;
      throw error;
    }
  }

  get agyBusy(): boolean {
    return this.agyActive;
  }

  list(parentSessionId: string): DelegationInfo[] {
    return [...this.records.values()]
      .filter((record) => record.info.parentSessionId === parentSessionId)
      .map(({ info }) => ({ ...info, changedFiles: [...info.changedFiles] }));
  }

  async cancel(parentSessionId: string, delegationId: string): Promise<boolean> {
    const record = this.records.get(delegationId);
    if (!record || record.info.parentSessionId !== parentSessionId || record.settled) return false;
    record.cancel?.('Delegation cancelled');
    return true;
  }

  /** Cancels every active delegation (daemon shutdown). */
  cancelAll(): void {
    for (const record of this.records.values()) if (!record.settled) record.cancel?.('Delegation cancelled');
  }

  /** The parent session is gone: stop its delegation and forget its records. Worktrees stay on disk. */
  forgetSession(parentSessionId: string): void {
    for (const [id, record] of this.records) {
      if (record.info.parentSessionId !== parentSessionId) continue;
      if (!record.settled) record.cancel?.('Parent session closed');
      this.records.delete(id);
    }
  }

  private evictFinished(): void {
    const finished = [...this.records.entries()].filter(([, record]) => record.settled);
    for (const [id] of finished.slice(0, Math.max(0, finished.length - this.maxFinishedRecords))) this.records.delete(id);
  }

  async log(parentSessionId: string, delegationId: string): Promise<DelegationLogEntry[] | null> {
    const record = this.records.get(delegationId);
    return !record || record.info.parentSessionId !== parentSessionId
      ? null
      : record.log.map((entry) => ({ ...entry }));
  }

  async diff(parentSessionId: string, delegationId: string): Promise<string | null> {
    const record = this.records.get(delegationId);
    if (!record || record.info.parentSessionId !== parentSessionId) return null;
    return delegationDiff(record.info.worktreePath, record.info.baseSha);
  }

  async discard(parentSessionId: string, delegationId: string): Promise<boolean> {
    const record = this.records.get(delegationId);
    if (!record || record.info.parentSessionId !== parentSessionId || record.info.status === 'running') return false;
    await removeDelegationWorktree(record.info.worktreePath, record.info.branch);
    this.records.delete(delegationId);
    return true;
  }
}
