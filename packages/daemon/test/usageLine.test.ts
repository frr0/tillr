import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { StreamEventPayload } from '@tillr/shared';
import { spawnStreamJsonProcess } from '../src/adapters/streamJsonProcess.js';
import { readClaudeConversation } from '../src/history/claudeHistory.js';
import { parseStopHookUsage, recordClaudeLimits } from '../src/usageLine.js';

const LINE = 'opus 100% | 12K eq | 5h +1% (57%) · 7d +0% (31%)';

describe('usage line', () => {
  let tmp: string;
  const saved = { bin: process.env.USAGE_LINE_BIN, cache: process.env.XDG_CACHE_HOME };

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-usage-'));
    process.env.XDG_CACHE_HOME = tmp;
    process.env.USAGE_LINE_BIN = path.join(tmp, 'usage-line');
    await fs.writeFile(
      process.env.USAGE_LINE_BIN,
      `#!/bin/sh\ncat > "${tmp}/$1.json"\necho 'agy neon 100% | 15K eq | agy 5h (24%)'\n`,
      { mode: 0o755 },
    );
  });

  afterEach(async () => {
    for (const [key, value] of [
      ['USAGE_LINE_BIN', saved.bin],
      ['XDG_CACHE_HOME', saved.cache],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(tmp, { recursive: true, force: true });
  });

  async function runTurn(protocol: 'claude' | 'agy', out: unknown[]) {
    const bin = path.join(tmp, 'fake-cli.mjs');
    await fs.writeFile(
      bin,
      `#!/usr/bin/env node
process.stdin.once('data', () => {
  process.stdout.write(${JSON.stringify(out.map((o) => JSON.stringify(o)).join('\n') + '\n')}, () => process.exit(0));
});
`,
      { mode: 0o755 },
    );
    const proc = spawnStreamJsonProcess(bin, [], tmp, protocol);
    const seen: (StreamEventPayload | 'exit')[] = [];
    proc.onEvent((ev) => seen.push(ev));
    const exited = new Promise<void>((resolve) =>
      proc.onExit(() => {
        seen.push('exit');
        resolve();
      }),
    );
    proc.sendUserMessage('hi');
    await exited;
    return seen;
  }

  it('ignores notices of other Stop hooks', () => {
    expect(parseStopHookUsage(`Stop says: ${LINE}`)).toBe(LINE);
    expect(parseStopHookUsage('Stop says: remember to commit')).toBeUndefined();
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('attaches the Claude Stop hook line to turn_complete', async () => {
    const seen = await runTurn('claude', [
      { type: 'system', subtype: 'informational', content: `Stop says: ${LINE}` },
      { type: 'result', subtype: 'success', session_id: 'c1' },
    ]);
    expect(seen).toEqual([
      { type: 'turn_complete', conversationId: 'c1', costUsd: undefined, usage: LINE },
      'exit',
    ]);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('records Claude limits as percentages', async () => {
    await recordClaudeLimits({ unifiedWindows: { five_hour: { utilization: 0.57, resetsAt: 9 } } });
    expect(JSON.parse(await fs.readFile(path.join(tmp, 'statusline.json'), 'utf8'))).toEqual({
      rate_limits: { five_hour: { used_percentage: 57, resets_at: 9 } },
    });
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32').each([
    ['fresh', 60_000, 'agy neon 100% | 15K eq | agy 5h (24%)'],
    ['stale', -60_000, undefined],
  ])('handles a %s agy line, always before exit', async (_name, offsetMs, usage) => {
    const dir = path.join(tmp, 'usage-line.d');
    process.env.XDG_CACHE_HOME = dir;
    const file = path.join(dir, 'usage-line', 'agy', 'a1.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{}');
    const when = new Date(Date.now() + offsetMs);
    await fs.utimes(file, when, when);
    const seen = await runTurn('agy', [
      { event: 'result', result: { conversation_id: 'a1', status: 'SUCCESS', response: 'ok' } },
    ]);
    expect(seen).toEqual([
      { type: 'text_delta', text: 'ok' },
      { type: 'turn_complete', conversationId: 'a1', costUsd: undefined, ...(usage ? { usage } : {}) },
      'exit',
    ]);
  });

  it('restores the line from the Claude transcript', async () => {
    await fs.mkdir(path.join(tmp, 'proj'));
    const rows = [
      { type: 'user', message: { content: 'hi' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } },
      { type: 'attachment', attachment: { type: 'hook_system_message', content: LINE } },
    ];
    await fs.writeFile(
      path.join(tmp, 'proj', 'c1.jsonl'),
      rows.map((r) => JSON.stringify(r)).join('\n'),
    );
    const messages = await readClaudeConversation('c1', tmp);
    expect(messages.map((m) => m.usage)).toEqual([undefined, LINE]);
  });
});
