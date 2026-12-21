import crypto from 'node:crypto';
import path from 'node:path';
import type { AgentType, StreamEventPayload, SubagentInfo } from '@shellgui/shared';
import type { AgentAdapter, AgentProcess } from '../adapters/types.js';
import { createSessionWorktree, delegationChangedFiles, delegationDiff, defaultWorktreesRoot, removeDelegationWorktree } from '../checkpoints.js';
import type { QuotaService } from '../quota.js';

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
  reserveProcess: () => (() => void) | null;
  emit: (sessionId: string, event: StreamEventPayload) => void;
  updateSubagent: (sessionId: string, subagent: SubagentInfo | null) => void;
  timeoutMs?: number;
  progressThrottleMs?: number;
}

export class DelegationManager {
  private readonly records = new Map<string, DelegationRecord>();
  private readonly activeByParent = new Map<string, string>();
  private readonly root: string;
  private readonly timeoutMs: number;
  private readonly progressThrottleMs: number;
  private agyActive = false;

  constructor(private readonly options: DelegationManagerOptions) {
    this.root = options.worktreesRoot ?? defaultWorktreesRoot();
    this.timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
    this.progressThrottleMs = options.progressThrottleMs ?? 1000;
  }

  async delegate(parentSessionId: string, agent: DelegationAgent, task: string, signal: AbortSignal) {
    if (!task.trim()) throw new Error('Delegation task must not be empty');
    const cwd = this.options.getParentCwd(parentSessionId);
    if (!cwd) throw new Error('Parent session not found');
    if (this.activeByParent.has(parentSessionId)) throw new Error('This session already has an active delegation');
    if (agent === 'agy' && this.agyActive) throw new Error('An agy delegation is already active');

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

      const info: DelegationInfo = {
        delegationId,
        parentSessionId,
        agent,
        task,
        status: 'running',
        branch,
        worktreePath: createdPath,
        startedAt: new Date().toISOString(),
        changedFiles: [],
      };
      const record: DelegationRecord = { info, log: [], settled: false, releaseProcess };
      this.records.set(delegationId, record);
      this.options.emit(parentSessionId, {
        type: 'delegation_started', delegationId, agent, task, branch, worktreePath: createdPath, startedAt: info.startedAt,
      });
      this.options.updateSubagent(parentSessionId, {
        id: delegationId, name: `delegate ${agent}`, status: 'running', activity: 'Starting delegated task', startedAt: info.startedAt,
      });

      return await new Promise<{
        delegationId: string; status: 'done' | 'failed' | 'cancelled'; summary?: string; error?: string;
        branch: string; worktreePath: string; changedFiles: string[];
      }>((resolve, reject) => {
        let summary = '';
        let afterBreak = false;
        let lastProgressAt = 0;
        let timeout: ReturnType<typeof setTimeout>;
        let process: AgentProcess;
        const finish = async (status: 'done' | 'failed' | 'cancelled', error?: string) => {
          if (record.settled) return;
          record.settled = true;
          clearTimeout(timeout);
          signal.removeEventListener('abort', onAbort);
          if (record.process && status !== 'done') record.process.kill();
          record.cancel = undefined;
          record.releaseProcess?.();
          record.releaseProcess = undefined;
          info.status = status;
          info.endedAt = new Date().toISOString();
          info.summary = summary.trim() || undefined;
          info.error = error;
          try { info.changedFiles = await delegationChangedFiles(createdPath); } catch { info.changedFiles = []; }
          this.options.emit(parentSessionId, {
            type: 'delegation_finished', delegationId, status, ...(info.summary ? { summary: info.summary } : {}),
            ...(error ? { error } : {}), changedFiles: info.changedFiles, endedAt: info.endedAt,
          });
          this.options.updateSubagent(parentSessionId, {
            id: delegationId, name: `delegate ${agent}`, status: status === 'done' ? 'done' : 'error',
            ...(error ? { activity: error.slice(0, 120) } : {}), startedAt: info.startedAt, endedAt: info.endedAt,
          });
          this.activeByParent.delete(parentSessionId);
          if (agent === 'agy') this.agyActive = false;
          const result: {
            delegationId: string; status: 'done' | 'failed' | 'cancelled'; summary?: string; error?: string;
            branch: string; worktreePath: string; changedFiles: string[];
          } = {
            delegationId, status, ...(info.summary ? { summary: info.summary } : {}), ...(error ? { error } : {}),
            branch, worktreePath: createdPath, changedFiles: [...info.changedFiles],
          };
          resolve(result);
        };
        const onAbort = () => { void finish('cancelled', 'Delegation cancelled'); };
        record.cancel = (reason) => { void finish(reason === 'Delegation timeout' ? 'failed' : 'cancelled', reason); };
        record.process = undefined;
        const adapter = this.options.adapters[agent];
        try {
          process = adapter.spawn({ cwd: createdPath });
        } catch (error) {
          void finish('failed', (error as Error).message);
          return;
        }
        record.process = process;
        process.onEvent((event) => {
          if (record.settled) return;
          record.log.push({ timestamp: new Date().toISOString(), event });
          // Only the last assistant message is the summary: restart after any non-text activity.
          if (event.type === 'text_delta') {
            if (afterBreak) summary = '';
            afterBreak = false;
            summary += event.text;
          } else if (event.type !== 'thinking_delta') {
            afterBreak = true;
          }
          if (event.type === 'tool_use') {
            const activity = `Using ${event.name}`.slice(0, 120);
            const now = Date.now();
            if (now - lastProgressAt >= this.progressThrottleMs) {
              lastProgressAt = now;
              this.options.emit(parentSessionId, { type: 'delegation_progress', delegationId, activity });
              this.options.updateSubagent(parentSessionId, {
                id: delegationId, name: `delegate ${agent}`, status: 'running', activity, startedAt: info.startedAt,
              });
            }
          }
        });
        process.onExit((code, signalName) => {
          if (record.settled) return;
          if (code === 0 && !signalName) void finish('done');
          else void finish('failed', `Delegated ${agent} process exited ${signalName ? `with ${signalName}` : `with code ${code}`}`);
        });
        timeout = setTimeout(() => record.cancel?.('Delegation timeout'), this.timeoutMs);
        timeout.unref?.();
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        try {
          if (!record.settled) process.sendUserMessage(task);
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

  async log(parentSessionId: string, delegationId: string): Promise<DelegationLogEntry[] | null> {
    const record = this.records.get(delegationId);
    return !record || record.info.parentSessionId !== parentSessionId
      ? null
      : record.log.map((entry) => ({ ...entry }));
  }

  async diff(parentSessionId: string, delegationId: string): Promise<string | null> {
    const record = this.records.get(delegationId);
    if (!record || record.info.parentSessionId !== parentSessionId) return null;
    return delegationDiff(record.info.worktreePath);
  }

  async discard(parentSessionId: string, delegationId: string): Promise<boolean> {
    const record = this.records.get(delegationId);
    if (!record || record.info.parentSessionId !== parentSessionId || record.info.status === 'running') return false;
    await removeDelegationWorktree(record.info.worktreePath, record.info.branch);
    this.records.delete(delegationId);
    return true;
  }
}
