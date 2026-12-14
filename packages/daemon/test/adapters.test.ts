import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { StreamEventPayload } from '@shellgui/shared';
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
});

describe('AgentAdapter argument building', () => {
  it('builds agy args with sandbox and dangerously-skip-permissions', () => {
    const adapter = new AgyAdapter();
    expect(adapter.buildArgs({ cwd: '/tmp' })).toEqual([
      '--sandbox',
      '--dangerously-skip-permissions',
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
    ]);

    expect(adapter.buildArgs({ cwd: '/tmp', conversationId: 'conv-42', model: 'pro' })).toEqual([
      '--sandbox',
      '--dangerously-skip-permissions',
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--conversation',
      'conv-42',
      '--model',
      'pro',
    ]);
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
      'auto',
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
    ]);
  });
});

describe('AgentAdapter live streaming with fake CLI', () => {
  let tmpDir: string;
  let fakeScript: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-fake-cli-'));
    fakeScript = path.join(tmpDir, 'fake-agent.mjs');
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
  const delta1 = JSON.stringify({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Echo: ' + text } },
  });
  // Deliberately split JSON across two writes
  process.stdout.write(delta1.slice(0, 20));
  setTimeout(() => {
    process.stdout.write(delta1.slice(20) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }],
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
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('streams normalized events across split chunks and ignores non-JSON noise', async () => {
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
      { type: 'text_delta', text: 'Echo: hello world' },
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } },
      { type: 'tool_result', id: 't1', output: 'file body', isError: false },
      { type: 'turn_complete', conversationId: 'conv-123', costUsd: 0.01 },
    ]);
  });
});
