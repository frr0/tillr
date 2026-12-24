import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runAgyHook } from '../src/tillrMcp/agyHook.js';

function captureStdout() {
  let text = '';
  return {
    stdout: { write: (chunk: string) => { text += chunk; return true; } },
    read: () => text,
  };
}

describe('runAgyHook', () => {
  it('writes {} and does not fetch when env vars are missing or blank', async () => {
    const out = captureStdout();
    const fetchFn = vi.fn();
    await runAgyHook({ env: {}, stdin: '{}', stdout: out.stdout, fetchFn: fetchFn as unknown as typeof fetch });
    expect(out.read()).toBe('{}');
    expect(fetchFn).not.toHaveBeenCalled();

    const out2 = captureStdout();
    await runAgyHook({
      env: { TILLR_HOOK_URL: '   ', TILLR_HOOK_TOKEN: 'tok' },
      stdin: '{}',
      stdout: out2.stdout,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(out2.read()).toBe('{}');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('forwards stdin via POST with Bearer token and writes valid JSON object response', async () => {
    const out = captureStdout();
    const payload = JSON.stringify({ toolCall: { name: 'ask_question', args: {} } });
    const responseBody = JSON.stringify({ decision: 'deny', reason: 'Answered via tillr' });
    const fetchFn = vi.fn().mockResolvedValue(new Response(responseBody, { status: 200 }));
    await runAgyHook({
      env: { TILLR_HOOK_URL: 'http://127.0.0.1:9999/hooks/agy-pre-tool-use', TILLR_HOOK_TOKEN: 'secret-tok' },
      stdin: payload,
      stdout: out.stdout,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(fetchFn).toHaveBeenCalledWith('http://127.0.0.1:9999/hooks/agy-pre-tool-use', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-tok',
        'content-type': 'application/json',
      },
      body: payload,
    });
    expect(out.read()).toBe(responseBody);
  });

  it('fails open with {} on HTTP error, invalid JSON, array response, or fetch rejection', async () => {
    const env = { TILLR_HOOK_URL: 'http://127.0.0.1:9999/hooks/agy-pre-tool-use', TILLR_HOOK_TOKEN: 'tok' };
    for (const fetchFn of [
      vi.fn().mockResolvedValue(new Response('err', { status: 500 })),
      vi.fn().mockResolvedValue(new Response('not-json', { status: 200 })),
      vi.fn().mockResolvedValue(new Response('[]', { status: 200 })),
      vi.fn().mockRejectedValue(new Error('network down')),
    ]) {
      const out = captureStdout();
      await runAgyHook({ env, stdin: '{}', stdout: out.stdout, fetchFn: fetchFn as unknown as typeof fetch });
      expect(out.read()).toBe('{}');
    }
  });

  it('does not auto-invoke runAgyHook when imported even if argv[1] matches module path', async () => {
    const prevArgv1 = process.argv[1];
    const modulePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/tillrMcp/agyHook.ts');
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      process.argv[1] = modulePath;
      vi.resetModules();
      const mod = await import('../src/tillrMcp/agyHook.js');
      expect(typeof mod.runAgyHook).toBe('function');
      await new Promise((r) => setTimeout(r, 10));
      expect(writeSpy).not.toHaveBeenCalled();
    } finally {
      process.argv[1] = prevArgv1;
      writeSpy.mockRestore();
    }
  });
});
