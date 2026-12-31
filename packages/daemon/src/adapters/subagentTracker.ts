import type { ActivityKind, ActivityToolSummary, SubagentInfo } from '@tillr/shared';

/** Minimum gap between two activity-only updates. */
export const SUBAGENT_ACTIVITY_THROTTLE_MS = 1000;

/** Maximum number of recent child tool summaries kept per tracked activity. */
export const MAX_RECENT_TOOLS = 20;

const MAX_PENDING_PARENTS = 64;

/** Claude's result for a command that runs in the background. */
const OUTPUT_FILE_RE = /\bOutput is being written to: ([^\r\n]+?\.output)\b/;

type Obj = Record<string, unknown>;

interface PendingChildTools {
  toolCount: number;
  recentTools: ActivityToolSummary[];
  activity?: string;
}

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
const iso = (ms: unknown): string =>
  new Date(typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now()).toISOString();

function classifyTaskKind(taskType: unknown): ActivityKind {
  return taskType === 'local_agent' ? 'subagent' : 'background';
}

function truncateOneLine(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

export function summarizeToolInput(input: unknown): string | undefined {
  if (!isObj(input)) return undefined;
  const keys = ['command', 'file_path', 'path', 'pattern', 'description', 'query', 'url', 'prompt'];
  for (const key of keys) {
    const val = str(input[key]);
    if (val) return truncateOneLine(val, 80);
  }
  return undefined;
}

function cloneSubagent(a: SubagentInfo): SubagentInfo {
  return {
    ...a,
    ...(a.recentTools ? { recentTools: a.recentTools.map((t) => ({ ...t })) } : {}),
    ...(a.changedFiles ? { changedFiles: [...a.changedFiles] } : {}),
  };
}

function applyToolUse(
  target: { toolCount?: number; recentTools?: ActivityToolSummary[]; activity?: string },
  tool: { id: string; name: string; input: unknown },
): boolean {
  const summary = summarizeToolInput(tool.input);
  const activity = (summary ? `${tool.name}: ${summary}` : tool.name).slice(0, 120);
  const recent = target.recentTools ?? (target.recentTools = []);
  const existing = recent.find((t) => t.id === tool.id);
  if (existing) {
    existing.name = tool.name;
    if (summary) existing.summary = summary;
    existing.status = 'running';
  } else {
    target.toolCount = (target.toolCount ?? 0) + 1;
    recent.push({
      id: tool.id,
      name: tool.name,
      ...(summary ? { summary } : {}),
      status: 'running',
    });
    if (recent.length > MAX_RECENT_TOOLS) {
      recent.splice(0, recent.length - MAX_RECENT_TOOLS);
    }
  }
  target.activity = activity;
  return true;
}

function applyToolResult(
  target: { recentTools?: ActivityToolSummary[] },
  toolId: string,
  isError: boolean,
): boolean {
  const existing = target.recentTools?.find((t) => t.id === toolId);
  if (!existing) return false;
  const next: ActivityToolSummary['status'] = isError ? 'error' : 'done';
  if (existing.status === next) return false;
  existing.status = next;
  return true;
}

/**
 * Tracks the subagents (`task_type: "local_agent"`, `kind: "subagent"`) and background tasks
 * (e.g. `local_bash`, `kind: "background"`) of one Claude process from its `system` stream-json
 * events. Every change calls `onChange` with a full copy of the list; activity-only changes are
 * throttled (trailing edge).
 */
export class SubagentTracker {
  private list: SubagentInfo[] = [];
  /** Tasks seen in background_tasks_changed. Foreground tasks never appear there. */
  private readonly backgroundIds = new Set<string>();
  /** Child tool calls seen before their parent's task_started/sync attached `toolUseId`. */
  private readonly pendingChildTools = new Map<string, PendingChildTools>();
  /** Output files reported before their task was listed, by tool use id. */
  private readonly pendingOutputFiles = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private lastEmitAt = 0;

  constructor(private readonly onChange: (subagents: SubagentInfo[]) => void) {}

  /** True when at least one `kind: 'subagent'` (`local_agent`) task is still running. */
  hasRunningAgents(): boolean {
    return this.list.some((a) => a.status === 'running' && (a.kind ?? 'subagent') === 'subagent');
  }

  /** Number of running `kind: 'subagent'` (`local_agent`) tasks. */
  get runningSubagentCount(): number {
    return this.list.filter((a) => a.status === 'running' && (a.kind ?? 'subagent') === 'subagent').length;
  }

  /** True when `taskId` has been seen in `background_tasks_changed`. */
  isBackgroundTask(taskId: unknown): boolean {
    return typeof taskId === 'string' && this.backgroundIds.has(taskId);
  }

  /** Handles task_* system events. Returns true when the event was consumed. */
  handle(obj: Obj): boolean {
    if (obj.type !== 'system') return false;
    switch (obj.subtype) {
      case 'task_started':
        this.onStarted(obj);
        return true;
      case 'task_progress':
        this.onProgress(obj);
        return true;
      case 'task_updated':
        this.onFinal(
          obj.task_id,
          isObj(obj.patch) ? obj.patch.status : undefined,
          isObj(obj.patch) ? obj.patch.end_time : undefined,
        );
        return true;
      case 'task_notification':
        this.onFinal(obj.task_id, obj.status, undefined);
        return true;
      default:
        return false;
    }
  }

  /** Syncs with the full list of live background tasks (background_tasks_changed). */
  sync(tasks: unknown): void {
    const live = new Map<string, Obj>();
    if (Array.isArray(tasks)) {
      for (const t of tasks) {
        if (isObj(t) && typeof t.task_id === 'string') {
          live.set(t.task_id, t);
        }
      }
    }
    let changed = false;
    for (const a of this.list) {
      // Gone without a final status: not running anymore. A later notification may correct it.
      if (a.status === 'running' && this.backgroundIds.has(a.id) && !live.has(a.id)) {
        a.status = 'done';
        a.endedAt = new Date().toISOString();
        changed = true;
      }
    }
    for (const [id, t] of live) {
      this.backgroundIds.add(id);
      const existing = this.list.find((a) => a.id === id);
      if (!existing) {
        this.list.push(this.fromTask(id, t));
        changed = true;
      } else {
        const toolUseId = str(t.tool_use_id);
        if (toolUseId && !existing.toolUseId) {
          existing.toolUseId = toolUseId;
          this.attachPending(existing, toolUseId);
          changed = true;
        }
      }
    }
    if (changed) this.flush();
  }

  /** Records a child tool_use belonging to the tracked entry with `toolUseId === parentToolUseId`. */
  recordChildToolUse(
    parentToolUseId: string,
    tool: { id: string; name: string; input: unknown },
  ): void {
    if (!parentToolUseId) return;
    const a = this.list.find((x) => x.toolUseId === parentToolUseId);
    if (a) {
      applyToolUse(a, tool);
      this.scheduleFlush();
      return;
    }
    let pending = this.pendingChildTools.get(parentToolUseId);
    if (!pending) {
      if (this.pendingChildTools.size >= MAX_PENDING_PARENTS) {
        const oldest = this.pendingChildTools.keys().next().value;
        if (oldest !== undefined) this.pendingChildTools.delete(oldest);
      }
      pending = { toolCount: 0, recentTools: [] };
      this.pendingChildTools.set(parentToolUseId, pending);
    }
    applyToolUse(pending, tool);
  }

  /** Records a child tool_result belonging to the tracked entry with `toolUseId === parentToolUseId`. */
  recordChildToolResult(parentToolUseId: string, toolId: string, isError = false): void {
    if (!parentToolUseId || !toolId) return;
    const a = this.list.find((x) => x.toolUseId === parentToolUseId);
    if (a) {
      if (applyToolResult(a, toolId, isError)) {
        this.scheduleFlush();
      }
      return;
    }
    const pending = this.pendingChildTools.get(parentToolUseId);
    if (pending) {
      applyToolResult(pending, toolId, isError);
    }
  }

  /** Reads the output file of a background command from the result of the tool call that started it. */
  recordOutputFile(toolUseId: string, result: string): void {
    const file = OUTPUT_FILE_RE.exec(result)?.[1];
    if (!file) return;
    const a = this.list.find((x) => x.toolUseId === toolUseId);
    if (!a) {
      if (this.pendingOutputFiles.size >= MAX_PENDING_PARENTS) {
        const oldest = this.pendingOutputFiles.keys().next().value;
        if (oldest !== undefined) this.pendingOutputFiles.delete(oldest);
      }
      this.pendingOutputFiles.set(toolUseId, file);
      return;
    }
    if (a.kind !== 'background' || a.outputFile === file) return;
    a.outputFile = file;
    this.flush();
  }

  /** Drops non-running entries when a new turn starts, keeping running ones. */
  clearCompleted(): void {
    const kept = this.list.filter((a) => a.status === 'running');
    if (kept.length === this.list.length) return;
    this.list = kept;
    this.flush();
  }

  /** A new user turn starts: forget finished tasks, keep the running ones. */
  startTurn(): void {
    this.clearCompleted();
  }

  /** The process is gone: no task can be running. Clears timers. */
  clear(): void {
    this.cancelTimer();
    this.backgroundIds.clear();
    this.pendingChildTools.clear();
    this.pendingOutputFiles.clear();
    if (this.list.length === 0) return;
    this.list = [];
    this.flush();
  }

  private attachPending(target: SubagentInfo, toolUseId: string): void {
    const outputFile = this.pendingOutputFiles.get(toolUseId);
    if (outputFile) {
      this.pendingOutputFiles.delete(toolUseId);
      if (target.kind === 'background') target.outputFile = outputFile;
    }
    const pending = this.pendingChildTools.get(toolUseId);
    if (!pending) return;
    this.pendingChildTools.delete(toolUseId);
    target.toolCount = (target.toolCount ?? 0) + pending.toolCount;
    const merged = [...(target.recentTools ?? []), ...pending.recentTools];
    if (merged.length > 0) {
      target.recentTools = merged.slice(-MAX_RECENT_TOOLS);
    }
    if (pending.activity) {
      target.activity = pending.activity;
    }
  }

  private fromTask(id: string, t: Obj): SubagentInfo {
    const kind = classifyTaskKind(t.task_type);
    const toolUseId = str(t.tool_use_id);
    const fallbackName = kind === 'subagent' ? (str(t.subagent_type) ?? 'Subagent') : (str(t.command) ? truncateOneLine(str(t.command)!, 60) : 'Background task');
    const info: SubagentInfo = {
      id,
      name: str(t.description) ?? fallbackName,
      status: 'running',
      kind,
      ...(toolUseId ? { toolUseId } : {}),
      startedAt: iso(t.start_time),
    };
    if (toolUseId) this.attachPending(info, toolUseId);
    return info;
  }

  private onStarted(obj: Obj): void {
    if (typeof obj.task_id !== 'string') return;
    const i = this.list.findIndex((a) => a.id === obj.task_id);
    // Usually already added by background_tasks_changed, which is the one that has the start time.
    if (i >= 0 && this.list[i].status === 'running') {
      const existing = this.list[i];
      const toolUseId = str(obj.tool_use_id);
      if (toolUseId && !existing.toolUseId) {
        existing.toolUseId = toolUseId;
        this.attachPending(existing, toolUseId);
        this.flush();
      }
      return;
    }
    const info = this.fromTask(obj.task_id, obj);
    if (i >= 0) this.list[i] = info;
    else this.list.push(info);
    this.flush();
  }

  private onProgress(obj: Obj): void {
    const a = this.list.find((x) => x.id === obj.task_id);
    const desc = str(obj.description);
    if (!a || a.status !== 'running' || !desc || a.activity === desc) return;
    a.activity = desc;
    this.scheduleFlush();
  }

  private onFinal(id: unknown, status: unknown, endTime: unknown): void {
    const a = this.list.find((x) => x.id === id);
    if (!a || typeof status !== 'string') return;
    if (status === 'running' || status === 'pending') return;
    const next: SubagentInfo['status'] = status === 'completed' ? 'done' : 'error';
    if (a.status === next && a.endedAt) return;
    a.status = next;
    a.endedAt ??= iso(endTime);
    this.flush();
  }

  private scheduleFlush(): void {
    const wait = this.lastEmitAt + SUBAGENT_ACTIVITY_THROTTLE_MS - Date.now();
    if (wait <= 0) {
      this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), wait);
    }
  }

  private cancelTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private flush(): void {
    this.cancelTimer();
    this.lastEmitAt = Date.now();
    this.onChange(this.list.map(cloneSubagent));
  }
}
