import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { StreamEventPayload } from '@tillr/shared';
import { NdjsonLineSplitter } from '../src/adapters/ndjsonLineSplitter.js';
import { AgyAdapter } from '../src/adapters/agyAdapter.js';
import { ClaudeAdapter } from '../src/adapters/claudeAdapter.js';

describe('NdjsonLineSplitter', () => {
  it('handles JSON split across chunks and multiple lines in one chunk', () => {
    const splitter = new NdjsonLineSplitter();
    const lines: string[] = [];

    lines.push(...splitter.push('{"a":1}\n{"b":'));
    expect(lines).toEqual(['{"a":1}']);

    lines.push(...splitter.push('2}\n{"c":3}\n'));
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('preserves multi-byte UTF-8 characters split across Buffer chunks', () => {
    const splitter = new NdjsonLineSplitter();
    const full = Buffer.from('{"text":"ciao 🚀 — è"}\n', 'utf8');
    // Split right in the middle of the 4-byte rocket emoji
    const splitIdx = full.indexOf(0xf0) + 2;
    const part1 = full.subarray(0, splitIdx);
    const part2 = full.subarray(splitIdx);

    expect(splitter.push(part1)).toEqual([]);
    const lines = splitter.push(part2);
    expect(lines).toEqual(['{"text":"ciao 🚀 — è"}']);
  });
});

describe('AgentAdapter argument building', () => {
  it('builds agy args with sandbox, dangerously-skip-permissions, and --print= after stream-json flags', () => {
    const adapter = new AgyAdapter();
    expect(adapter.buildArgs({ cwd: '/tmp' })).toEqual([
      '--sandbox',
      '--dangerously-skip-permissions',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--print=',
    ]);

    expect(adapter.buildArgs({ cwd: '/tmp', conversationId: 'conv-42', model: 'pro' })).toEqual([
      '--sandbox',
      '--dangerously-skip-permissions',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--print=',
      '--conversation',
      'conv-42',
      '--model',
      'pro',
    ]);
  });

  it('adds Claude resume-at and fork flags when rewinding a conversation', () => {
    const args = new ClaudeAdapter().buildArgs({
      cwd: '/tmp',
      conversationId: 'conv-42',
      resumeAtMessageId: 'message-7',
      forkSession: true,
    });
    expect(args).toContain('--resume-session-at');
    expect(args).toContain('message-7');
    expect(args).toContain('--fork-session');
  });

  it('adds --chrome to claude args only when enabled', () => {
    const adapter = new ClaudeAdapter();
    expect(adapter.buildArgs({ cwd: '/tmp' })).not.toContain('--chrome');
    expect(adapter.buildArgs({ cwd: '/tmp', chrome: true })).toContain('--chrome');
  });

  it('builds claude args with auto default mode and resume flag', () => {
    const adapter = new ClaudeAdapter();
    expect(adapter.buildArgs({ cwd: '/tmp' })).toEqual([
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--verbose',
      '--permission-mode',
      'default',
      '--settings',
      expect.any(String),
    ]);

    expect(
      adapter.buildArgs({ cwd: '/tmp', conversationId: 'sess-9', permissionMode: 'plan' }),
    ).toEqual([
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--verbose',
      '--permission-mode',
      'plan',
      '--resume',
      'sess-9',
      '--settings',
      expect.any(String),
    ]);
  });
});

describe('AgentAdapter live streaming with fake CLIs', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-fake-cli-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('streams claude events across split chunks without duplicating thinking or crashing on noise', async () => {
    const fakeScript = path.join(tmpDir, 'fake-claude.mjs');
    await fs.writeFile(
      fakeScript,
      `#!/usr/bin/env node
import readline from 'node:readline';

process.stdout.write('WARNING: non-json noise line\\n');
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'conv-123' }) + '\\n');

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  const text = msg.message?.content ?? '';
  process.stdout.write(JSON.stringify({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } },
  }) + '\\n');
  const delta1 = JSON.stringify({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Echo: ' + text } },
  });
  process.stdout.write(delta1.slice(0, 20));
  setTimeout(() => {
    process.stdout.write(delta1.slice(20) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'hmm' },
          { type: 'text', text: 'Echo: ' + text },
          { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } },
        ],
      },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body' }],
      },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'success',
      session_id: 'conv-123',
      total_cost_usd: 0.01,
    }) + '\\n');
  }, 10);
});
`,
      { mode: 0o755 },
    );

    const adapter = new ClaudeAdapter();
    const proc = adapter.spawn({ cwd: tmpDir, binary: fakeScript });
    const events: StreamEventPayload[] = [];

    const done = new Promise<void>((resolve) => {
      proc.onEvent((ev) => {
        events.push(ev);
        if (ev.type === 'turn_complete') resolve();
      });
    });

    proc.sendUserMessage('hello world');
    await done;
    proc.kill();

    expect(events).toEqual([
      { type: 'session_started', sessionId: 'conv-123', conversationId: 'conv-123' },
      { type: 'thinking_delta', text: 'hmm' },
      { type: 'text_delta', text: 'Echo: hello world' },
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } },
      { type: 'tool_result', id: 't1', output: 'file body', isError: false },
      { type: 'turn_complete', conversationId: 'conv-123', costUsd: 0.01 },
    ]);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('inserts paragraph breaks between consecutive Claude text steps in the same turn', async () => {
    const fakeScript = path.join(tmpDir, 'fake-claude-multistep.mjs');
    await fs.writeFile(
      fakeScript,
      `#!/usr/bin/env node
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', () => {
  process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'message_start' } }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Step one done.' } },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'assistant',
    message: {
      content: [
        { type: 'text', text: 'Step one done.' },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo 1' } },
      ],
    },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '1' }] },
  }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'message_start' } }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Step two done.' } },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'Step two done.' }] },
  }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'conv-ms' }) + '\\n');
});
`,
      { mode: 0o755 },
    );

    const adapter = new ClaudeAdapter();
    const proc = adapter.spawn({ cwd: tmpDir, binary: fakeScript });
    const events: StreamEventPayload[] = [];
    const done = new Promise<void>((resolve) => {
      proc.onEvent((ev) => {
        events.push(ev);
        if (ev.type === 'turn_complete') resolve();
      });
    });

    proc.sendUserMessage('do both steps');
    await done;
    proc.kill();

    const fullText = events
      .filter((e): e is Extract<StreamEventPayload, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(fullText).toBe('Step one done.\n\nStep two done.');
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('reports running for main-thread Claude messages but not for subagent ones', async () => {
    const fakeScript = path.join(tmpDir, 'fake-claude-resume.mjs');
    await fs.writeFile(
      fakeScript,
      `#!/usr/bin/env node
import readline from 'node:readline';

const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const start = { type: 'message_start' };
readline.createInterface({ input: process.stdin }).on('line', () => {
  out({ type: 'stream_event', event: start, parent_tool_use_id: 'toolu_agent' });
  out({ type: 'stream_event', event: start, parent_tool_use_id: null });
  out({ type: 'result', subtype: 'success', session_id: 'conv-r' });
});
`,
      { mode: 0o755 },
    );

    const proc = new ClaudeAdapter().spawn({ cwd: tmpDir, binary: fakeScript });
    const events: StreamEventPayload[] = [];
    const done = new Promise<void>((resolve) => {
      proc.onEvent((ev) => {
        events.push(ev);
        if (ev.type === 'turn_complete') resolve();
      });
    });
    proc.sendUserMessage('go');
    await done;
    proc.kill();

    expect(events.filter((e) => e.type === 'status_change')).toEqual([
      { type: 'status_change', status: 'running' },
    ]);
  });

  /** Spawns a fake Claude that writes `steps` ([delayMs, event]) after the first user message. */
  async function playClaude(name: string, steps: [number, unknown][], exit = false) {
    const fakeScript = path.join(tmpDir, name);
    await fs.writeFile(
      fakeScript,
      `#!/usr/bin/env node
import readline from 'node:readline';
const steps = ${JSON.stringify(steps)};
readline.createInterface({ input: process.stdin }).on('line', async () => {
  for (const [ms, ev] of steps) {
    if (ms) await new Promise((r) => setTimeout(r, ms));
    process.stdout.write(JSON.stringify(ev) + '\\n');
  }
  ${exit ? 'process.exit(0);' : ''}
});
`,
      { mode: 0o755 },
    );
    const proc = new ClaudeAdapter().spawn({ cwd: tmpDir, binary: fakeScript });
    const events: StreamEventPayload[] = [];
    const done = new Promise<void>((resolve) => {
      proc.onEvent((ev) => {
        events.push(ev);
        if (ev.type === 'turn_complete') resolve();
      });
    });
    proc.sendUserMessage('go');
    try {
      await done;
    } finally {
      proc.kill();
    }
    const text = events.map((e) => (e.type === 'text_delta' ? e.text : '')).join('');
    return { events, text, completions: events.filter((e) => e.type === 'turn_complete').length };
  }

  const tasks = (...types: string[]) => ({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: types.map((task_type, i) => ({ task_id: `t${i}`, task_type })),
  });
  const say = (text: string, parent: string | null = null) => ({
    type: 'assistant',
    parent_tool_use_id: parent,
    message: { content: [{ type: 'text', text }] },
  });
  const init = { type: 'system', subtype: 'init', session_id: 'c' };
  const result = { type: 'result', subtype: 'success', session_id: 'c' };

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('retires legacy question options when the turn continues with another tool', async () => {
    const tool = (name: string, input: unknown) => ({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: `t-${name}`, name, input }] },
    });
    const { events } = await playClaude('fake-claude-q.mjs', [
      [0, tool('ask_question', { questions: [{ options: ['a', 'b'] }] })],
      [0, tool('Bash', { command: 'ls' })],
      [0, tool('Bash', { command: 'pwd' })],
      [0, result],
    ]);
    const opts = events.filter((e) => e.type === 'question_options');
    expect(opts).toEqual([
      { type: 'question_options', options: [{ label: 'a', value: 'a' }, { label: 'b', value: 'b' }] },
      { type: 'question_options', options: [] },
    ]);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('does not derive quick replies from Claude AskUserQuestion (answered via question cards)', async () => {
    const tool = (name: string, input: unknown) => ({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: `t-${name}`, name, input }] },
    });
    const { events } = await playClaude('fake-claude-q.mjs', [
      [0, tool('AskUserQuestion', { questions: [{ options: [{ label: 'Rosso' }, { label: 'Verde' }] }] })],
      [0, tool('Bash', { command: 'ls' })],
      [0, say('done')],
      [0, result],
    ]);
    expect(events.filter((e) => e.type === 'question_options')).toEqual([]);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('completes the turn only after background agents have reported', async () => {
    const { text, completions } = await playClaude('fake-claude-bg.mjs', [
      [0, tasks('local_agent', 'local_agent')],
      [0, say('Started.')],
      [0, result],
      [50, say('internal report', 'toolu_agent')],
      [0, tasks('local_agent')],
      [50, init],
      [0, say('First done.')],
      // The second agent ends during this turn: its report starts another one after `result`.
      [0, tasks()],
      [0, result],
      [50, init],
      [0, say('All done.')],
      [0, result],
    ]);
    expect(completions).toBe(1);
    expect(text).toBe('Started.\n\nFirst done.\n\nAll done.');
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('shows subagent tool calls without splitting the main text being streamed', async () => {
    const delta = (text: string, parent: string | null = null) => ({
      type: 'stream_event',
      parent_tool_use_id: parent,
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
    });
    const { events, text } = await playClaude('fake-claude-interleaved.mjs', [
      [0, { type: 'system', subtype: 'task_started', task_id: 'a1', task_type: 'local_agent', description: 'Helper', tool_use_id: 'toolu_agent' }],
      [0, delta('Hel')],
      [0, delta('hidden', 'toolu_agent')],
      [
        0,
        {
          type: 'assistant',
          parent_tool_use_id: 'toolu_agent',
          message: { content: [{ type: 'tool_use', id: 'sub', name: 'Bash', input: { command: 'echo hi' } }] },
        },
      ],
      [
        0,
        {
          type: 'user',
          parent_tool_use_id: 'toolu_agent',
          message: { content: [{ type: 'tool_result', tool_use_id: 'sub', content: 'hi', is_error: false }] },
        },
      ],
      [0, delta('lo')],
      [0, say('Hello')],
      [0, { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'main-t', name: 'Read', input: {} }] } }],
      [0, { type: 'system', subtype: 'task_notification', task_id: 'a1', status: 'completed' }],
      [0, result],
    ]);
    expect(text).toBe('Hello');
    expect(events.find((e) => e.type === 'tool_use' && e.id === 'sub')).toMatchObject({
      type: 'tool_use',
      id: 'sub',
      parentToolUseId: 'toolu_agent',
    });
    expect(events.find((e) => e.type === 'tool_result' && e.id === 'sub')).toMatchObject({
      type: 'tool_result',
      id: 'sub',
      parentToolUseId: 'toolu_agent',
      isError: false,
    });
    expect(events.find((e) => e.type === 'tool_use' && e.id === 'main-t')).not.toHaveProperty('parentToolUseId');
    const nonEmptySubs = events.flatMap((e) =>
      e.type === 'subagents_updated' && e.subagents.length > 0 ? [e.subagents] : [],
    );
    expect(nonEmptySubs.at(-1)?.[0]).toMatchObject({
      id: 'a1',
      kind: 'subagent',
      status: 'done',
      toolUseId: 'toolu_agent',
      toolCount: 1,
      recentTools: [{ id: 'sub', name: 'Bash', summary: 'echo hi', status: 'done' }],
    });
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('reports background subagents and clears them when the process exits', async () => {
    const agent = { task_id: 'a1', task_type: 'local_agent', description: 'Scan repo' };
    const { events } = await playClaude(
      'fake-claude-subagents.mjs',
      [
        [0, { type: 'system', subtype: 'task_started', session_id: 'c', ...agent }],
        [0, { type: 'system', subtype: 'task_started', session_id: 'c', task_id: 'sh', task_type: 'local_bash' }],
        [0, tasks('local_agent', 'local_bash')],
        [0, say('Started.')],
        [0, tasks()],
        [0, result],
      ],
      true,
    );
    const lists = events.flatMap((e) => (e.type === 'subagents_updated' ? [e.subagents] : []));
    expect(lists[0]).toMatchObject([{ id: 'a1', name: 'Scan repo', status: 'running', kind: 'subagent' }]);
    expect(lists.some((l) => l.some((a) => a.id === 'sh' && a.kind === 'background'))).toBe(true);
    expect(lists.at(-1)).toEqual([]);
    expect(events.filter((e) => e.type === 'session_started')).toHaveLength(0);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('does not wait for background shells', async () => {
    const { text, events } = await playClaude('fake-claude-shell.mjs', [
      [0, tasks('local_bash')],
      [0, say('Server up.')],
      [0, result],
      [300, say('late')],
    ]);
    expect(text).toBe('Server up.');
    const lists = events.flatMap((e) => (e.type === 'subagents_updated' ? [e.subagents] : []));
    expect(lists[0]).toMatchObject([{ id: 't0', kind: 'background', status: 'running' }]);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('completes a held turn when Claude does not resume or exits', async () => {
    const stopped: [number, unknown][] = [
      [0, tasks('local_agent')],
      [0, say('Started.')],
      [0, result],
      [0, tasks()],
    ];
    const [idle, exited] = await Promise.all([
      playClaude('fake-claude-stopped.mjs', stopped),
      playClaude('fake-claude-exit.mjs', stopped.slice(0, 3), true),
    ]);
    expect(idle.completions).toBe(1);
    expect(exited.completions).toBe(1);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('releases held turn_complete when task_notification finishes the last subagent without background_tasks_changed', async () => {
    const { events, completions } = await playClaude('fake-claude-task-notif.mjs', [
      [0, { type: 'system', subtype: 'task_started', task_id: 'a1', task_type: 'local_agent', description: 'BG helper' }],
      [0, say('Launched.')],
      [0, result],
      [100, { type: 'system', subtype: 'task_notification', task_id: 'a1', status: 'completed' }],
    ]);
    expect(completions).toBe(1);
    const subs = events.flatMap((e) => (e.type === 'subagents_updated' ? [e.subagents] : []));
    expect(subs.some((list) => list.some((s) => s.id === 'a1' && s.status === 'done'))).toBe(true);
  }, 8000);

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('does not hold turn_complete for 3s on foreground Claude task_notification before result', async () => {
    const started = Date.now();
    const { completions } = await playClaude('fake-claude-fg-notif.mjs', [
      [0, { type: 'system', subtype: 'task_started', task_id: 'fg1', task_type: 'local_agent', description: 'FG helper' }],
      [0, { type: 'system', subtype: 'task_notification', task_id: 'fg1', status: 'completed' }],
      [0, say('Done.')],
      [0, result],
    ]);
    const elapsedMs = Date.now() - started;
    expect(completions).toBe(1);
    expect(elapsedMs).toBeLessThan(1500);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('speaks agy 1.5.30 event-keyed stream-json protocol on stdin and stdout', async () => {
    const fakeAgy = path.join(tmpDir, 'fake-agy.mjs');
    await fs.writeFile(
      fakeAgy,
      `#!/usr/bin/env node
import readline from 'node:readline';

if (process.argv.includes('--print') && process.argv.includes('/usage')) {
  process.stdout.write('Quota:\\nGemini Models  72%\\n');
  process.exit(0);
}

process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'agy-99', init: { cwd: '/tmp' } }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.event !== 'user') {
    process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'error', error: 'missing event field' } }) + '\\n');
    return;
  }
  const text = msg.message?.content ?? '';
  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'x.ts' } } } }) + '\\n');
  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'x.ts' }, output: 'file content' } } }) + '\\n');
  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'Agy: ' + text } }) + '\\n');
  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'agy-99' } }) + '\\n');
});
`,
      { mode: 0o755 },
    );

    const adapter = new AgyAdapter();
    const proc = adapter.spawn({ cwd: tmpDir, binary: fakeAgy });
    const events: StreamEventPayload[] = [];
    const done = new Promise<void>((resolve) => {
      proc.onEvent((ev) => {
        events.push(ev);
        if (ev.type === 'turn_complete') resolve();
      });
    });

    proc.sendUserMessage('ping');
    await done;
    const firstTurnEvents = [...events];

    // CLI-only slash command like /usage runs one-shot --print /usage and streams output
    const usageEvents: StreamEventPayload[] = [];
    const usageDone = new Promise<void>((resolve) => {
      proc.onEvent((ev) => {
        usageEvents.push(ev);
        if (ev.type === 'turn_complete') resolve();
      });
    });
    proc.sendUserMessage('/usage');
    await usageDone;
    proc.kill();

    expect(firstTurnEvents).toEqual([
      { type: 'session_started', sessionId: 'agy-99', conversationId: 'agy-99' },
      { type: 'tool_use', id: 'agy-step-1', name: 'read_file', input: { Path: 'x.ts' } },
      { type: 'tool_result', id: 'agy-step-1', output: 'file content', isError: false },
      { type: 'text_delta', text: 'Agy: ping' },
      { type: 'turn_complete', conversationId: 'agy-99', costUsd: undefined },
    ]);
    expect(usageEvents).toEqual([
      { type: 'text_delta', text: '```text\nQuota:\nGemini Models  72%\n```' },
      { type: 'turn_complete', conversationId: undefined, costUsd: undefined },
    ]);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('escalates from SIGINT to SIGTERM when child ignores SIGINT and handles ENOENT without crashing', async () => {
    const stubborn = path.join(tmpDir, 'stubborn.mjs');
    await fs.writeFile(
      stubborn,
      `#!/usr/bin/env node
process.on('SIGINT', () => {});
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'ready' }) + '\\n');
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    const adapter = new ClaudeAdapter();
    const proc = adapter.spawn({ cwd: tmpDir, binary: stubborn });
    const ready = new Promise<void>((resolve) => {
      proc.onEvent((ev) => {
        if (ev.type === 'session_started') resolve();
      });
    });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => {
      proc.onExit((_code, signal) => resolve(signal));
    });

    await ready;
    proc.cancel(); // sends SIGINT (ignored)
    await new Promise((r) => setTimeout(r, 30));
    proc.kill(); // MUST still send SIGTERM despite SIGINT already sent

    expect(await exited).toBe('SIGTERM');

    // ENOENT binary should fire onExit and not throw EPIPE on sendUserMessage
    const missingProc = adapter.spawn({ cwd: tmpDir, binary: path.join(tmpDir, 'does-not-exist-bin') });
    const missingClosed = new Promise<void>((resolve) => {
      missingProc.onExit(() => resolve());
    });
    missingProc.sendUserMessage('should not crash');
    await missingClosed;

    // Non-zero exit emits stderr as an error event
    const failing = path.join(tmpDir, 'failing.mjs');
    await fs.writeFile(
      failing,
      `#!/usr/bin/env node
process.stderr.write('Error: bad flag combination\\n');
process.exit(2);
`,
      { mode: 0o755 },
    );
    const failProc = adapter.spawn({ cwd: tmpDir, binary: failing });
    const failEvents: StreamEventPayload[] = [];
    const failClosed = new Promise<void>((resolve) => {
      failProc.onEvent((ev) => failEvents.push(ev));
      failProc.onExit(() => resolve());
    });
    await failClosed;
    expect(failEvents).toContainEqual({
      type: 'error',
      message: 'Error: bad flag combination',
    });
  });
});
