import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { StreamEventPayload } from '@tillr/shared';
import {
  claudeContextTokens,
  claudeContextWindow,
  spawnStreamJsonProcess,
} from '../src/adapters/streamJsonProcess.js';

describe('claude context helpers', () => {
  it('sums input, cache read and cache creation tokens', () => {
    expect(
      claudeContextTokens({
        input_tokens: 10,
        cache_read_input_tokens: 40_000,
        cache_creation_input_tokens: 500,
        output_tokens: 99,
      }),
    ).toBe(40_510);
    expect(claudeContextTokens({})).toBeUndefined();
    expect(claudeContextTokens(undefined)).toBeUndefined();
  });

  it('takes the largest contextWindow from modelUsage', () => {
    expect(
      claudeContextWindow({ a: { contextWindow: 200_000 }, b: { contextWindow: 1_000_000 } }),
    ).toBe(1_000_000);
    expect(claudeContextWindow({ a: {} })).toBeUndefined();
    expect(claudeContextWindow(undefined)).toBeUndefined();
  });
});

describe('claude stream-json context tokens', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-ctx-'));
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('reports the last main-thread call, not the turn sum, plus the window', async () => {
    const lines = [
      { type: 'assistant', message: { content: [], usage: { input_tokens: 5, cache_read_input_tokens: 1000 } } },
      {
        type: 'assistant',
        parent_tool_use_id: 'sub1',
        message: { content: [], usage: { input_tokens: 999_999 } },
      },
      {
        type: 'assistant',
        message: {
          content: [],
          usage: { input_tokens: 7, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300 },
        },
      },
      {
        type: 'result',
        session_id: 'c1',
        is_error: false,
        modelUsage: { 'claude-x': { contextWindow: 200_000 } },
      },
    ];
    const script = path.join(dir, 'fake-agent.mjs');
    await fs.writeFile(
      script,
      `#!/usr/bin/env node\n${lines.map((l) => `console.log(${JSON.stringify(JSON.stringify(l))});`).join('\n')}\n`,
      { mode: 0o755 },
    );
    const proc = spawnStreamJsonProcess(script, [], dir, 'claude');
    const events: StreamEventPayload[] = [];
    proc.onEvent((ev) => events.push(ev));
    await new Promise<void>((resolve) => proc.onExit(() => resolve()));
    const done = events.find((e) => e.type === 'turn_complete');
    expect(done).toMatchObject({ contextTokens: 2307, contextWindow: 200_000 });
  });
});
