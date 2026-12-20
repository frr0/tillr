import type { SubagentInfo } from '@shellgui/shared';

/** Minimum gap between two activity-only updates. */
export const SUBAGENT_ACTIVITY_THROTTLE_MS = 1000;

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
const iso = (ms: unknown): string =>
  new Date(typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now()).toISOString();

/**
 * Tracks the background subagents (task_type "local_agent") of one Claude process from its
 * `system` stream-json events. Background shells are never tracked. Every change calls `onChange`
 * with a full copy of the list; activity-only changes are throttled (trailing edge).
 */
export class SubagentTracker {
  private list: SubagentInfo[] = [];
  /** Agents seen in background_tasks_changed. Foreground agents never appear there. */
  private readonly backgroundIds = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private lastEmitAt = 0;

  constructor(private readonly onChange: (subagents: SubagentInfo[]) => void) {}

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
        this.onFinal(obj.task_id, isObj(obj.patch) ? obj.patch.status : undefined, isObj(obj.patch) ? obj.patch.end_time : undefined);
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
        if (isObj(t) && t.task_type === 'local_agent' && typeof t.task_id === 'string') {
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
      if (!this.list.some((a) => a.id === id)) {
        this.list.push(this.fromTask(id, t));
        changed = true;
      }
    }
    if (changed) this.flush();
  }

  /** A new user turn starts: forget finished agents, keep the running ones. */
  startTurn(): void {
    const kept = this.list.filter((a) => a.status === 'running');
    if (kept.length === this.list.length) return;
    this.list = kept;
    this.flush();
  }

  /** The process is gone: no agent can be running. Clears timers. */
  clear(): void {
    this.cancelTimer();
    this.backgroundIds.clear();
    if (this.list.length === 0) return;
    this.list = [];
    this.flush();
  }

  private fromTask(id: string, t: Obj): SubagentInfo {
    return {
      id,
      name: str(t.description) ?? str(t.subagent_type) ?? 'Subagent',
      status: 'running',
      startedAt: iso(t.start_time),
    };
  }

  private onStarted(obj: Obj): void {
    if (obj.task_type !== 'local_agent' || typeof obj.task_id !== 'string') return;
    const info = this.fromTask(obj.task_id, obj);
    const i = this.list.findIndex((a) => a.id === info.id);
    // Usually already added by background_tasks_changed, which is the one that has the start time.
    if (i >= 0 && this.list[i].status === 'running') return;
    if (i >= 0) this.list[i] = info;
    else this.list.push(info);
    this.flush();
  }

  private onProgress(obj: Obj): void {
    const a = this.list.find((x) => x.id === obj.task_id);
    const desc = str(obj.description);
    if (!a || a.status !== 'running' || !desc || a.activity === desc) return;
    a.activity = desc;
    const wait = this.lastEmitAt + SUBAGENT_ACTIVITY_THROTTLE_MS - Date.now();
    if (wait <= 0) {
      this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), wait);
    }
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

  private cancelTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private flush(): void {
    this.cancelTimer();
    this.lastEmitAt = Date.now();
    this.onChange(this.list.map((a) => ({ ...a })));
  }
}
