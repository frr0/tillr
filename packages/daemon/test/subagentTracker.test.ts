import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { SubagentInfo } from '@tillr/shared';
import { MAX_RECENT_TOOLS, SubagentTracker } from '../src/adapters/subagentTracker.js';

const sys = (subtype: string, rest: Record<string, unknown>) => ({ type: 'system', subtype, ...rest });
const started = (id: string, extra: Record<string, unknown> = {}) =>
  sys('task_started', { task_id: id, task_type: 'local_agent', description: `Agent ${id}`, ...extra });
const progress = (id: string, description: string) => sys('task_progress', { task_id: id, description });
const live = (...ids: string[]) =>
  ids.map((task_id) => ({ task_id, task_type: 'local_agent', description: `Agent ${task_id}` }));

describe('SubagentTracker', () => {
  let emitted: SubagentInfo[][];
  let t: SubagentTracker;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    emitted = [];
    t = new SubagentTracker((l) => emitted.push(l));
  });
  afterEach(() => vi.useRealTimers());

  it('emits immediately when an agent starts, with name fallbacks', () => {
    t.handle(started('a', { start_time: Date.parse('2026-01-01T00:00:00Z') }));
    t.handle(sys('task_started', { task_id: 'b', task_type: 'local_agent', subagent_type: 'Explore' }));
    t.handle(sys('task_started', { task_id: 'c', task_type: 'local_agent' }));
    expect(emitted).toHaveLength(3);
    expect(emitted[0]).toEqual([
      { id: 'a', name: 'Agent a', status: 'running', kind: 'subagent', startedAt: '2026-01-01T00:00:00.000Z' },
    ]);
    expect(emitted[2].map((a) => a.name)).toEqual(['Agent a', 'Explore', 'Subagent']);
  });

  it('tracks background shells as kind background and excludes them from hasRunningAgents', () => {
    t.handle(sys('task_started', { task_id: 'sh', task_type: 'local_bash', description: 'sleep 10' }));
    expect(t.hasRunningAgents()).toBe(false);
    expect(t.runningSubagentCount).toBe(0);
    expect(emitted.at(-1)).toEqual([
      { id: 'sh', name: 'sleep 10', status: 'running', kind: 'background', startedAt: '2026-01-01T00:00:00.000Z' },
    ]);
    t.handle(progress('sh', 'Running sleep'));
    vi.advanceTimersByTime(1000);
    expect(emitted.at(-1)![0].activity).toBe('Running sleep');
    t.handle(sys('task_notification', { task_id: 'sh', status: 'completed' }));
    expect(emitted.at(-1)![0].status).toBe('done');
    t.sync([{ task_id: 'sh2', task_type: 'local_bash', command: 'npm run dev' }]);
    expect(emitted.at(-1)!.find((a) => a.id === 'sh2')).toMatchObject({
      id: 'sh2',
      name: 'npm run dev',
      kind: 'background',
      status: 'running',
    });
    expect(t.hasRunningAgents()).toBe(false);
  });

  it('captures tool_use_id and tracks child toolCount, capped recentTools, and tool_result status', () => {
    t.recordChildToolUse('toolu_parent', { id: 'early', name: 'Read', input: { file_path: 'src/ui.rs' } });
    t.recordChildToolResult('toolu_parent', 'early', false);
    t.handle(started('a', { tool_use_id: 'toolu_parent' }));
    expect(t.hasRunningAgents()).toBe(true);
    expect(emitted.at(-1)![0]).toMatchObject({
      id: 'a',
      kind: 'subagent',
      toolUseId: 'toolu_parent',
      toolCount: 1,
      activity: 'Read: src/ui.rs',
      recentTools: [{ id: 'early', name: 'Read', summary: 'src/ui.rs', status: 'done' }],
    });

    vi.advanceTimersByTime(1500);
    t.recordChildToolUse('toolu_parent', { id: 't2', name: 'Bash', input: { command: 'git status' } });
    expect(emitted.at(-1)![0]).toMatchObject({
      toolCount: 2,
      activity: 'Bash: git status',
    });
    t.recordChildToolResult('toolu_parent', 't2', true);
    vi.advanceTimersByTime(1000);
    expect(emitted.at(-1)![0].recentTools?.find((tool) => tool.id === 't2')?.status).toBe('error');

    for (let i = 0; i < MAX_RECENT_TOOLS + 5; i++) {
      t.recordChildToolUse('toolu_parent', { id: `bulk-${i}`, name: 'Grep', input: { pattern: `p${i}` } });
    }
    vi.advanceTimersByTime(1000);
    const updated = emitted.at(-1)![0];
    expect(updated.toolCount).toBe(2 + MAX_RECENT_TOOLS + 5);
    expect(updated.recentTools).toHaveLength(MAX_RECENT_TOOLS);
    expect(updated.recentTools![0].id).toBe('bulk-5');
    expect(updated.recentTools!.at(-1)!.id).toBe(`bulk-${MAX_RECENT_TOOLS + 4}`);
  });

  it('attaches tool_use_id and pending child tools when task_started follows sync', () => {
    t.sync(live('a'));
    t.recordChildToolUse('toolu_late', { id: 'c1', name: 'Read', input: { file_path: 'a.ts' } });
    t.handle(started('a', { tool_use_id: 'toolu_late' }));
    expect(emitted.at(-1)![0]).toMatchObject({
      id: 'a',
      toolUseId: 'toolu_late',
      toolCount: 1,
      recentTools: [{ id: 'c1', name: 'Read', summary: 'a.ts', status: 'running' }],
    });
  });

  it('throttles activity updates to one per second, keeping the last one', () => {
    t.handle(started('a'));
    vi.advanceTimersByTime(1500);
    t.handle(progress('a', 'one'));
    expect(emitted).toHaveLength(2); // immediate: nothing was sent for a while
    vi.advanceTimersByTime(100);
    t.handle(progress('a', 'two'));
    vi.advanceTimersByTime(100);
    t.handle(progress('a', 'three'));
    expect(emitted).toHaveLength(2);
    vi.advanceTimersByTime(800);
    expect(emitted).toHaveLength(3);
    expect(emitted[2][0].activity).toBe('three');
    vi.advanceTimersByTime(5000);
    expect(emitted).toHaveLength(3);
  });

  it('a status change flushes the pending activity at once', () => {
    t.handle(started('a'));
    t.handle(progress('a', 'working'));
    expect(emitted).toHaveLength(1);
    t.handle(sys('task_updated', { task_id: 'a', patch: { status: 'completed', end_time: 1767225601000 } }));
    expect(emitted).toHaveLength(2);
    expect(emitted[1][0]).toMatchObject({
      status: 'done',
      activity: 'working',
      endedAt: '2026-01-01T00:00:01.000Z',
    });
    vi.advanceTimersByTime(5000);
    expect(emitted).toHaveLength(2);
  });

  it('maps final statuses to done or error, and a notification can correct a vanished agent', () => {
    t.handle(started('a'));
    t.handle(started('b'));
    t.handle(sys('task_notification', { task_id: 'a', status: 'completed' }));
    t.handle(sys('task_notification', { task_id: 'b', status: 'failed' }));
    expect(emitted.at(-1)!.map((a) => a.status)).toEqual(['done', 'error']);

    t.handle(started('c'));
    t.sync(live('c'));
    t.sync([]);
    expect(emitted.at(-1)!.find((a) => a.id === 'c')!.status).toBe('done');
    t.handle(sys('task_notification', { task_id: 'c', status: 'killed' }));
    expect(emitted.at(-1)!.find((a) => a.id === 'c')!.status).toBe('error');
  });

  it('marks an agent that vanishes from the live list as done, and adopts unknown live agents', () => {
    t.sync(live('x'));
    expect(emitted.at(-1)).toMatchObject([{ id: 'x', status: 'running' }]);
    const n = emitted.length;
    t.sync(live('x'));
    expect(emitted).toHaveLength(n);
    t.sync([]);
    expect(emitted.at(-1)).toMatchObject([{ id: 'x', status: 'done' }]);
  });

  it('keeps finished agents until a new turn, which keeps the running ones', () => {
    t.handle(started('a'));
    t.handle(started('b'));
    t.handle(sys('task_notification', { task_id: 'a', status: 'completed' }));
    const n = emitted.length;
    t.startTurn();
    expect(emitted).toHaveLength(n + 1);
    expect(emitted.at(-1)!.map((a) => a.id)).toEqual(['b']);
    t.startTurn();
    expect(emitted).toHaveLength(n + 1);
    t.handle(sys('task_notification', { task_id: 'b', status: 'completed' }));
    t.clearCompleted();
    expect(emitted.at(-1)).toEqual([]);
  });

  it('clear empties the list once and cancels pending updates', () => {
    t.handle(started('a'));
    t.handle(progress('a', 'busy'));
    t.clear();
    expect(emitted.at(-1)).toEqual([]);
    const n = emitted.length;
    vi.advanceTimersByTime(5000);
    t.clear();
    expect(emitted).toHaveLength(n);
  });

  it('keeps the start time when task_started follows background_tasks_changed', () => {
    const start = Date.now() - 5000;
    t.sync([{ ...live('a')[0], start_time: start }]);
    t.handle(started('a'));
    expect(emitted.at(-1)![0].startedAt).toBe(new Date(start).toISOString());
  });

  it('keeps a foreground agent running when the background list changes', () => {
    t.handle(started('fg', { is_backgrounded: false }));
    t.sync(live('bg'));
    t.sync([]);
    expect(emitted.at(-1)!.map((a) => [a.id, a.status])).toEqual([['fg', 'running'], ['bg', 'done']]);
  });

  it('records the output file of a background command, in either order', () => {
    const result = (id: string) => `Command running in background with ID: ${id}. Output is being written to: /tmp/my dir/${id}.output. You will be notified when it completes.`;
    t.handle(sys('task_started', { task_id: 'x', task_type: 'local_bash', description: 'X', tool_use_id: 'tx' }));
    t.recordOutputFile('tx', result('x'));
    t.recordOutputFile('ty', result('y'));
    t.recordOutputFile('tx', 'unrelated output');
    t.handle(sys('task_started', { task_id: 'y', task_type: 'local_bash', description: 'Y', tool_use_id: 'ty' }));
    expect(emitted.at(-1)!.map((a) => a.outputFile)).toEqual(['/tmp/my dir/x.output', '/tmp/my dir/y.output']);
  });

  it('does not consume unrelated events', () => {
    expect(t.handle({ type: 'system', subtype: 'init', session_id: 's' })).toBe(false);
    expect(t.handle({ type: 'assistant' })).toBe(false);
  });
});
