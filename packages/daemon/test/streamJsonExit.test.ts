import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { StreamEventPayload } from '@tillr/shared';
import { spawnStreamJsonProcess } from '../src/adapters/streamJsonProcess.js';

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  synthetic: boolean | undefined;
}

describe('spawnStreamJsonProcess exit handling', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-exit-'));
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  async function run(body: string): Promise<{ events: StreamEventPayload[]; exit: Exit }> {
    const script = path.join(dir, 'fake-agent.mjs');
    await fs.writeFile(script, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
    const proc = spawnStreamJsonProcess(script, [], dir, 'claude');
    const events: StreamEventPayload[] = [];
    proc.onEvent((ev) => events.push(ev));
    const exit = await new Promise<Exit>((resolve) =>
      proc.onExit((code, signal, synthetic) => resolve({ code, signal, synthetic })),
    );
    return { events, exit };
  }

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('reports a signal kill without any error event', async () => {
    const { events, exit } = await run("process.kill(process.pid, 'SIGKILL');");
    expect(exit.signal).toBe('SIGKILL');
    expect(exit.synthetic).toBe(false);
    expect(events.some((e) => e.type === 'error' || e.type === 'turn_complete')).toBe(false);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('flags the exit error it synthesizes for a non-zero exit', async () => {
    const { events, exit } = await run("console.error('boom'); process.exit(3);");
    expect(exit.code).toBe(3);
    expect(exit.synthetic).toBe(true);
    expect(events).toEqual([{ type: 'error', message: 'boom' }]);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('completes the turn before a clean exit', async () => {
    const { events, exit } = await run(
      `console.log(JSON.stringify({ type: 'result', session_id: 'c1', is_error: false }));`,
    );
    expect(exit).toMatchObject({ code: 0, signal: null, synthetic: false });
    expect(events.map((e) => e.type)).toEqual(['turn_complete']);
  });
});
