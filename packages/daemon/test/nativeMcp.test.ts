import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { ManagedMcpServer, ManagedMcpServers, StreamEventPayload } from '@tillr/shared';
import type { SpawnOptions } from '../src/adapters/types.js';
import { MAX_MCP_OUTPUT_CHARS, McpClientManager, type McpTimeouts } from '../src/native/mcpClients.js';
import type { ModelProvider } from '../src/native/modelProvider.js';
import { NativeAdapter } from '../src/native/nativeAdapter.js';
import type { TillrMcpHost } from '../src/tillrMcp/host.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-mcp-server.mjs', import.meta.url));
const fake = (mode = 'ok', env: Record<string, string> = {}): ManagedMcpServer => ({
  type: 'stdio',
  command: process.execPath,
  args: [FIXTURE, mode],
  env,
});
const sig = () => new AbortController().signal;
const PATIENT = { connectWaitMs: 30_000 };

let dir: string;
const managers: McpClientManager[] = [];
const authorize = vi.fn(async () => ({ allowed: true }) as { allowed: boolean; reason?: string });

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-mcp-')));
  authorize.mockClear();
});
afterEach(async () => {
  for (const m of managers.splice(0)) m.close();
  // Async on purpose: on Windows the tree kill needs the event loop, and the child's cwd locks `dir` until it is gone.
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}, 30_000);

function manager(servers: ManagedMcpServers, timeouts: McpTimeouts = PATIENT): McpClientManager {
  const m = new McpClientManager({ servers, cwd: dir, sessionId: 's', host: { authorizeTool: authorize }, ...timeouts });
  managers.push(m);
  return m;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const readPids = (file: string) =>
  vi.waitFor(() => JSON.parse(fs.readFileSync(file, 'utf8')) as number[], { timeout: 20_000 });
const expectDead = (pids: number[]) =>
  vi.waitFor(() => expect(pids.filter(alive)).toEqual([]), { timeout: 20_000 });

const outputs = (events: StreamEventPayload[]) =>
  events.flatMap((e) => (e.type === 'tool_result' ? [e.output] : []));

describe('McpClientManager', () => {
  it('lists every page with API-safe, collision-free names and calls the right tool', async () => {
    const m = manager({ fake: fake() });
    expect(await m.beforeTurn(sig())).toEqual([]);
    const names = m.specs().map((s) => s.name);
    expect(names).toHaveLength(10);
    expect(new Set(names).size).toBe(10);
    for (const n of names) expect(n).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(names).toContain('mcp__fake__echo');
    expect(m.specs().map((s) => s.name)).toEqual(names);

    expect(await m.call('mcp__fake__echo', { value: 'hi' }, sig())).toEqual({ output: 'echo:hi', isError: false });
    expect(authorize).toHaveBeenLastCalledWith('s', 'mcp__fake__echo', { value: 'hi' }, expect.anything());

    const [dotted, underscored] = names.slice(7, 9);
    expect((await m.call(dotted!, {}, sig())).output).toBe('do.it now:');
    expect(authorize).toHaveBeenLastCalledWith('s', 'mcp__fake__do.it now', {}, expect.anything());
    expect((await m.call(underscored!, {}, sig())).output).toBe('do_it now:');
    expect((await m.call(names[9]!, {}, sig())).output).toBe(`${'x'.repeat(80)}:`);
  });

  it('keeps a sanitized name distinct from another server tool', async () => {
    const m = manager({ 'a-b': fake(), a_b: fake() });
    await m.beforeTurn(sig());
    const names = m.specs().map((s) => s.name);
    expect(new Set(names).size).toBe(20);
  });

  it('maps errors and non-text content, and caps the output', async () => {
    const m = manager({ fake: fake() });
    await m.beforeTurn(sig());
    m.specs();
    expect(await m.call('mcp__fake__fail', {}, sig())).toEqual({ output: 'nope', isError: true });
    expect((await m.call('mcp__fake__image', {}, sig())).output).toBe('[image image/png content omitted]');
    const big = (await m.call('mcp__fake__big', {}, sig())).output;
    expect(big.length).toBeLessThan(MAX_MCP_OUTPUT_CHARS + 100);
    expect(big).toContain('characters truncated');
  });

  it('does not reach the server when permission is denied', async () => {
    const calls = path.join(dir, 'calls');
    const m = manager({ fake: fake('ok', { FAKE_CALL_FILE: calls }) });
    await m.beforeTurn(sig());
    m.specs();
    authorize.mockResolvedValueOnce({ allowed: false, reason: 'no' });
    expect(await m.call('mcp__fake__echo', {}, sig())).toEqual({ output: 'Permission denied: no', isError: true });
    expect(fs.existsSync(calls)).toBe(false);
  });

  it('honours abort before and during a call', async () => {
    const calls = path.join(dir, 'calls');
    const m = manager({ fake: fake('ok', { FAKE_CALL_FILE: calls }) });
    await m.beforeTurn(sig());
    m.specs();
    const early = new AbortController();
    early.abort();
    expect((await m.call('mcp__fake__echo', {}, early.signal)).isError).toBe(true);
    expect(fs.existsSync(calls)).toBe(false);
    const during = new AbortController();
    const pending = m.call('mcp__fake__slow', {}, during.signal);
    await vi.waitFor(() => expect(fs.existsSync(calls)).toBe(true), { timeout: 20_000 });
    during.abort();
    expect(await pending).toEqual({ output: 'Cancelled.', isError: true });
  });

  it('uses the session cwd and never leaks the daemon environment', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-daemon-secret');
    vi.stubEnv('TILLR_NATIVE_API_KEY', 'sk-tillr-secret');
    try {
      const m = manager({ fake: fake('ok', { CONFIGURED: 'yes' }) });
      await m.beforeTurn(sig());
      m.specs();
      const { output } = await m.call('mcp__fake__env', {}, sig());
      expect(output).not.toContain('secret');
      const seen = JSON.parse(output) as { env: Record<string, string>; cwd: string };
      expect(seen.env.CONFIGURED).toBe('yes');
      expect(fs.realpathSync(seen.cwd)).toBe(dir);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('returns an error after a server dies and reconnects at the next turn', async () => {
    const m = manager({ fake: fake() });
    await m.beforeTurn(sig());
    m.specs();
    expect((await m.call('mcp__fake__die', {}, sig())).isError).toBe(true);
    expect((await m.call('mcp__fake__echo', {}, sig())).isError).toBe(true);
    expect(await m.beforeTurn(sig())).toEqual([]);
    m.specs();
    expect((await m.call('mcp__fake__echo', { value: 'back' }, sig())).output).toBe('echo:back');
  });

  it('reports a failing server once without leaking its configuration', async () => {
    const m = manager({
      broken: { type: 'stdio', command: path.join(dir, 'missing'), env: { TOKEN: 'sk-leak' } },
      down: { type: 'http', url: 'http://user:sk-leak@127.0.0.1:1/mcp', headers: { Authorization: 'sk-leak' } },
      fake: fake(),
    });
    const events = await m.beforeTurn(sig());
    expect(outputs(events).sort()).toEqual([
      'MCP server "broken" failed to connect; its tools are unavailable.',
      'MCP server "down" failed to connect; its tools are unavailable.',
    ]);
    expect(JSON.stringify(events)).not.toContain('sk-leak');
    expect(m.specs()).toHaveLength(10);
    expect(await m.beforeTurn(sig())).toEqual([]);
  });

  it('does not hold the turn for a hanging server beyond the bound', async () => {
    const m = manager({ slow: fake('hang') }, { connectWaitMs: 20, connectTimeoutMs: 600_000 });
    expect(await m.beforeTurn(sig())).toEqual([]);
    expect(m.specs()).toEqual([]);
  });

  it('reports a server that exceeds the connection timeout and kills it', async () => {
    const file = path.join(dir, 'pids');
    const m = manager({ slow: fake('hang', { FAKE_PID_FILE: file }) }, { connectWaitMs: 60_000, connectTimeoutMs: 3000 });
    expect(outputs(await m.beforeTurn(sig()))).toEqual([
      'MCP server "slow" timed out while connecting; its tools are unavailable.',
    ]);
    if (fs.existsSync(file)) await expectDead(await readPids(file));
  });

  it.each(['ok', 'hang'])('close() kills the server and its child (%s)', async (mode) => {
    const file = path.join(dir, 'pids');
    const m = manager({ fake: fake(mode, { FAKE_PID_FILE: file }) }, { connectWaitMs: 20 });
    const pids = await readPids(file);
    expect(pids.every(alive)).toBe(true);
    m.close();
    await expectDead(pids);
  });

  it('talks to an http server with the configured headers', async () => {
    const seen: (string | undefined)[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization);
      const mcp = new McpServer({ name: 'h', version: '1' });
      mcp.registerTool('ping', { description: 'ping' }, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      void mcp.connect(transport).then(() => transport.handleRequest(req, res));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
      const m = manager({ web: { type: 'http', url, headers: { Authorization: 'Bearer t' } } });
      expect(await m.beforeTurn(sig())).toEqual([]);
      expect(m.specs().map((s) => s.name)).toEqual(['mcp__web__ping']);
      expect(await m.call('mcp__web__ping', {}, sig())).toEqual({ output: 'pong', isError: false });
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((h) => h === 'Bearer t')).toBe(true);
      m.close();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('NativeAdapter with managed MCP servers', () => {
  async function runTurn(extra: Partial<SpawnOptions>) {
    const offered: string[] = [];
    let step = 0;
    const provider: ModelProvider = {
      id: 'fake',
      async *stream(req) {
        if (step++ === 0) {
          offered.push(...(req.tools ?? []).map((t) => t.name));
          yield { type: 'tool_call', call: { id: 'c1', name: 'mcp__fake__echo', arguments: { value: 'e2e' } } };
        }
        yield { type: 'done', stopReason: 'end' };
      },
    };
    const host = { listToolSpecs: () => [], authorizeTool: authorize, checkPolicy: () => 'allow' };
    const adapter = new NativeAdapter(
      () => ({ native: { billingMode: 'local' } }),
      () => host as unknown as TillrMcpHost,
      () => provider,
      () => undefined,
      PATIENT,
    );
    const proc = adapter.spawn({
      cwd: dir,
      tillrMcp: { sessionId: 's', url: 'http://127.0.0.1:1/mcp', token: 't' },
      ...extra,
    });
    const events: StreamEventPayload[] = [];
    try {
      await new Promise<void>((resolve) => {
        proc.onEvent((ev) => {
          events.push(ev);
          if (ev.type === 'turn_complete') resolve();
        });
        proc.sendUserMessage('go');
      });
    } finally {
      proc.kill();
    }
    return { offered, events };
  }

  it('offers and runs managed tools, reporting broken servers without an error event', async () => {
    const { offered, events } = await runTurn({
      managedMcp: { fake: fake(), broken: { type: 'stdio', command: path.join(dir, 'missing') } },
    });
    expect(offered).toContain('Bash');
    expect(offered).toContain('mcp__fake__echo');
    expect(outputs(events)).toContain('echo:e2e');
    expect(outputs(events).some((o) => o.includes('"broken" failed to connect'))).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('starts no managed server in safe mode', async () => {
    const file = path.join(dir, 'pids');
    const { offered } = await runTurn({ safeMode: true, managedMcp: { fake: fake('ok', { FAKE_PID_FILE: file }) } });
    expect(offered.filter((n) => n.startsWith('mcp__'))).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
  });
});
