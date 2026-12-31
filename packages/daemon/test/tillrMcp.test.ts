import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { StreamEventPayload } from '@tillr/shared';
import { approvalPreview } from '../src/tillrMcp/tools.js';
import { TillrMcpHost } from '../src/tillrMcp/host.js';
import { tillrMcpConfigPath, writeTillrMcpConfig } from '../src/tillrMcp/config.js';
import { ClaudeAdapter } from '../src/adapters/claudeAdapter.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import { SystemMonitor } from '../src/systemMonitor.js';
import { buildServer } from '../src/server.js';

interface Ctx {
  host: TillrMcpHost;
  events: Array<{ sessionId: string; event: StreamEventPayload }>;
}

async function connect(url: string, token: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;

async function waitFor<T>(fn: () => T | undefined): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const v = fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out');
}

describe('TillrMcpHost', () => {
  let c: Ctx;
  let timeoutMs = 10 * 60 * 1000;

  beforeEach(async () => {
    timeoutMs = 10 * 60 * 1000;
    const events: Ctx['events'] = [];
    const host = new TillrMcpHost({
      emit: (sessionId, event) => events.push({ sessionId, event }),
      checkpoint: async (sessionId, label) => ({ ref: `refs/helm/checkpoints/${sessionId}/manual`, seq: label ? 8 : 7 }),
      delegate: async (_sessionId, agent, task) => ({
        delegationId: '0123456789ab', status: 'done', summary: `Completed: ${task}`, branch: `helm/delegate-0123456789ab`,
        worktreePath: '/tmp/worktree', changedFiles: [],
      }),
      requestTimeoutMs: timeoutMs,
    });
    await host.start();
    c = { host, events };
  });
  afterEach(async () => {
    await c.host.close();
  });

  const find = (type: string) => c.events.find((e) => e.event.type === type)?.event as never as Record<string, unknown>;

  it('rejects missing, wrong and unregistered tokens with 401', async () => {
    const { url, token } = c.host.registerSession('s1');
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const post = (auth?: string) =>
      fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(auth ? { authorization: auth } : {}),
        },
        body: '{}',
      });
    expect((await post()).status).toBe(401);
    expect((await post('Bearer nope')).status).toBe(401);
    expect((await post(`Bearer ${token}`)).status).not.toBe(401);
    c.host.unregisterSession('s1');
    expect((await post(`Bearer ${token}`)).status).toBe(401);
  });

  it('lists the tools', async () => {
    const { url, token } = c.host.registerSession('s1');
    const client = await connect(url, token);
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(['approve', 'ask_user', 'checkpoint', 'delegate', 'handoff', 'request_approval']);
    const cp = await client.callTool({ name: 'checkpoint', arguments: { label: 'manual' } });
    expect(cp.isError).toBeUndefined();
    expect(text(cp)).toContain('refs/helm/checkpoints/s1/manual');
    expect(text(cp)).toContain('seq 8');
    const oversized = await client.callTool({ name: 'checkpoint', arguments: { label: 'x'.repeat(201) } });
    expect(oversized.isError).toBe(true);
    const dg = await client.callTool({ name: 'delegate', arguments: { agent: 'claude', task: 't' } });
    expect(JSON.parse(text(dg))).toMatchObject({ status: 'done', summary: 'Completed: t' });
    expect(text(dg)).not.toContain('delegationId');
    const invalidAgent = await client.callTool({ name: 'delegate', arguments: { agent: 'opencode', task: 't' } });
    expect(invalidAgent.isError).toBe(true);
    await client.close();
  });

  it('approve returns text-only allow/deny JSON and fallback-denies ask', async () => {
    const { url, token } = c.host.registerSession('s1', {
      policy: { preset: 'standard' },
      workspace: '/tmp/workspace',
    });
    const client = await connect(url, token);

    const allow = await client.callTool({
      name: 'approve',
      arguments: { tool_name: 'Read', input: { file_path: '/tmp/workspace/read.txt' } },
    });
    expect(text(allow)).toBe('{"behavior":"allow","updatedInput":{"file_path":"/tmp/workspace/read.txt"}}');
    expect('structuredContent' in allow).toBe(false);

    const deny = await client.callTool({
      name: 'approve',
      arguments: { tool_name: 'Read', input: { file_path: '/tmp/workspace/.env' } },
    });
    expect(JSON.parse(text(deny))).toMatchObject({ behavior: 'deny', message: expect.any(String) });

    const ask = await client.callTool({
      name: 'approve',
      arguments: { tool_name: 'Bash', input: { command: 'git push origin main' } },
    });
    const askJson = JSON.parse(text(ask));
    expect(askJson.behavior).toBe('deny');
    expect(askJson.message).toContain('Interactive approvals are not available yet');
    expect(c.events).toContainEqual(expect.objectContaining({
      sessionId: 's1',
      event: expect.objectContaining({ type: 'permission_decided', effect: 'deny', source: 'fallback' }),
    }));
    await client.close();
  });

  it('bridges AskUserQuestion hook calls to user_question cards', async () => {
    const { token } = c.host.registerSession('s1');
    const post = (body: unknown) => fetch(c.host.hookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const resp = post({
      tool_name: 'AskUserQuestion',
      tool_input: {
        questions: [
          { question: 'Which DB?', header: 'DB', options: [{ label: 'pg', description: 'x' }, { label: 'sqlite', description: 'y' }] },
          { question: 'Which features?', header: 'Feat', multiSelect: true, options: [{ label: 'a', description: '' }, { label: 'b', description: '' }] },
        ],
      },
    });
    const q1 = await waitFor(() => find('user_question'));
    expect(q1).toMatchObject({ options: ['pg', 'sqlite'] });
    expect(String(q1.question)).toContain('Which DB?');
    c.host.registry.resolve('s1', q1.requestId as string, { outcome: 'answered', answer: 'pg' });
    const q2 = await waitFor(() => {
      const all = c.events.filter((e) => e.event.type === 'user_question').map((e) => e.event as never as Record<string, unknown>);
      return all[1];
    });
    expect(q2.multiSelect).toBe(true);
    expect(String(q2.question)).not.toContain('multiple choice allowed');
    expect(q1.multiSelect).toBeUndefined();
    c.host.registry.resolve('s1', q2.requestId as string, { outcome: 'answered', answer: 'a, b' });
    const out = (await (await resp).json()).hookSpecificOutput;
    expect(out.permissionDecision).toBe('allow');
    expect(out.updatedInput.answers).toEqual({ 'Which DB?': 'pg', 'Which features?': 'a, b' });
    expect(out.updatedInput.questions).toHaveLength(2);
  });

  it('denies AskUserQuestion when cancelled or malformed', async () => {
    const { token } = c.host.registerSession('s1');
    const post = (body: unknown) => fetch(c.host.hookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const bad = await (await post({ tool_name: 'AskUserQuestion', tool_input: {} })).json();
    expect(bad.hookSpecificOutput.permissionDecision).toBe('deny');
    const resp = post({
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Q?', header: 'H', options: [{ label: 'a', description: '' }] }] },
    });
    const q = await waitFor(() => find('user_question'));
    c.host.registry.cancelRequest('s1', q.requestId as string);
    const out = (await (await resp).json()).hookSpecificOutput;
    expect(out.permissionDecision).toBe('deny');
    expect(out.permissionDecisionReason).toContain('did not answer');
  });

  it('cancels the pending question when the hook request is aborted', async () => {
    const { token } = c.host.registerSession('s1');
    const ac = new AbortController();
    const resp = fetch(c.host.hookUrl, {
      method: 'POST',
      signal: ac.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        tool_name: 'AskUserQuestion',
        tool_input: { questions: [{ question: 'Q?', header: 'H', options: [{ label: 'a', description: '' }] }] },
      }),
    }).catch(() => undefined);
    const q = await waitFor(() => find('user_question'));
    ac.abort();
    await resp;
    const resolved = await waitFor(() => find('mcp_request_resolved'));
    expect(resolved).toMatchObject({ requestId: q.requestId, outcome: 'cancelled' });
    expect(c.host.registry.kindOf('s1', q.requestId as string)).toBeUndefined();
  });

  it('denies AskUserQuestion with duplicate question text', async () => {
    const { token } = c.host.registerSession('s1');
    const r = await fetch(c.host.hookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Q?', options: [] }, { question: 'Q?', options: [] }] } }),
    });
    expect((await r.json()).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(find('user_question')).toBeUndefined();
  });

  it('authenticates hook route and returns allow, deny, and ask decisions', async () => {
    const { token } = c.host.registerSession('s1', {
      policy: { preset: 'standard' },
      workspace: '/tmp/workspace',
    });
    const post = (auth: string | undefined, body: unknown) =>
      fetch(c.host.hookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
        body: JSON.stringify(body),
      });
    expect((await post(undefined, {})).status).toBe(401);
    expect((await post('Bearer nope', {})).status).toBe(401);

    const allow = await post(`Bearer ${token}`, {
      tool_name: 'Read', tool_input: { file_path: '/tmp/workspace/read.txt' }, cwd: '/tmp/workspace',
    });
    expect(allow.status).toBe(200);
    expect((await allow.json()).hookSpecificOutput.permissionDecision).toBe('allow');

    const deny = await post(`Bearer ${token}`, {
      tool_name: 'Read', tool_input: { file_path: '/tmp/workspace/.env' }, cwd: '/tmp/workspace',
    });
    expect((await deny.json()).hookSpecificOutput.permissionDecision).toBe('deny');

    const previousHome = process.env.HOME;
    delete process.env.HOME;
    try {
      const secret = await post(`Bearer ${token}`, {
        tool_name: 'Read', tool_input: { file_path: path.join(os.homedir(), '.ssh', 'id_rsa') },
      });
      expect((await secret.json()).hookSpecificOutput.permissionDecision).toBe('deny');
    } finally {
      if (previousHome !== undefined) process.env.HOME = previousHome;
    }

    const ask = await post(`Bearer ${token}`, {
      tool_name: 'Bash', tool_input: { command: 'git push origin main' }, cwd: '/tmp/workspace',
    });
    expect((await ask.json()).hookSpecificOutput.permissionDecision).toBe('ask');

    for (const body of [null, [], {}, { tool_name: '' }]) {
      const invalid = await post(`Bearer ${token}`, body);
      expect(invalid.status).toBe(400);
    }
  });

  it('child registrations omit delegate and route requests to the parent session', async () => {
    c.host.registerSession('parent');
    const { url, token } = c.host.registerSession('child', { allowDelegate: false, parentSessionId: 'parent' });
    const client = await connect(url, token);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).not.toContain('delegate');
    const call = await client.callTool({ name: 'delegate', arguments: { agent: 'claude', task: 't' } });
    expect(call.isError).toBe(true);
    const pending = client.callTool({ name: 'request_approval', arguments: { action: 'rm x' } });
    const req = await waitFor(() => find('approval_requested'));
    expect(c.events.find((e) => e.event.type === 'approval_requested')?.sessionId).toBe('parent');
    expect(c.host.registry.resolve('parent', req.requestId as string, { outcome: 'approved' })).toBe('ok');
    expect(text(await pending)).toBe('approved');
    expect(c.events.find((e) => e.event.type === 'mcp_request_resolved')?.sessionId).toBe('parent');
    // Parent cancellation also cancels the child's pending request.
    const second = client.callTool({ name: 'ask_user', arguments: { question: 'q' } });
    await waitFor(() => c.events.find((e) => e.event.type === 'user_question'));
    c.host.cancelPending('parent');
    expect((await second).isError).toBe(true);
    // Unregistering the child cancels only its own requests.
    const third = client.callTool({ name: 'ask_user', arguments: { question: 'q2' } });
    await waitFor(() => c.events.filter((e) => e.event.type === 'user_question')[1]);
    c.host.unregisterSession('child');
    expect((await third).isError).toBe(true);
    await client.close();
  });

  it('round-trips request_approval through the registry', async () => {
    const { url, token } = c.host.registerSession('s1');
    const client = await connect(url, token);
    const call = client.callTool({ name: 'request_approval', arguments: { action: 'rm -rf x', details: 'd' } });
    const req = await waitFor(() => find('approval_requested'));
    expect(req).toMatchObject({ action: 'rm -rf x', details: 'd' });
    expect(c.events[0].sessionId).toBe('s1');
    expect(c.host.registry.resolve('other', req.requestId as string, { outcome: 'approved' })).toBe('unknown');
    expect(c.host.registry.resolve('s1', req.requestId as string, { outcome: 'approved' })).toBe('ok');
    expect(text(await call)).toBe('approved');
    expect(find('mcp_request_resolved')).toMatchObject({ outcome: 'approved' });
    expect(c.host.registry.resolve('s1', req.requestId as string, { outcome: 'denied' })).toBe('unknown');
    await client.close();
  });

  it('returns the denial reason', async () => {
    const { url, token } = c.host.registerSession('s1');
    const client = await connect(url, token);
    const call = client.callTool({ name: 'request_approval', arguments: { action: 'x' } });
    const req = await waitFor(() => find('approval_requested'));
    c.host.registry.resolve('s1', req.requestId as string, { outcome: 'denied', reason: 'too risky' });
    expect(text(await call)).toBe('denied: too risky');
    await client.close();
  });

  it('round-trips ask_user', async () => {
    const { url, token } = c.host.registerSession('s1');
    const client = await connect(url, token);
    const call = client.callTool({ name: 'ask_user', arguments: { question: 'Which?', options: ['a', 'b'] } });
    const req = await waitFor(() => find('user_question'));
    expect(req).toMatchObject({ question: 'Which?', options: ['a', 'b'] });
    c.host.registry.resolve('s1', req.requestId as string, { outcome: 'answered', answer: 'b' });
    expect(text(await call)).toBe('b');
    expect(find('mcp_request_resolved')).toMatchObject({ outcome: 'answered', answer: 'b' });
    await client.close();
  });

  it('times out (approval denied, question error)', async () => {
    await c.host.close();
    const events: Ctx['events'] = [];
    const host = new TillrMcpHost({ emit: (s, e) => events.push({ sessionId: s, event: e }), requestTimeoutMs: 50 });
    await host.start();
    c = { host, events };
    const { url, token } = host.registerSession('s1');
    const client = await connect(url, token);
    expect(text(await client.callTool({ name: 'request_approval', arguments: { action: 'x' } }))).toBe(
      'denied: timeout',
    );
    const q = await client.callTool({ name: 'ask_user', arguments: { question: 'q' } });
    expect(q.isError).toBe(true);
    expect(text(q)).toBe('no answer (timeout)');
    expect(events.filter((e) => e.event.type === 'mcp_request_resolved')).toHaveLength(2);
    await client.close();
  });

  it('cancelPending cancels requests but keeps the token', async () => {
    const { url, token } = c.host.registerSession('s1');
    const client = await connect(url, token);
    const call = client.callTool({ name: 'ask_user', arguments: { question: 'q' } });
    await waitFor(() => find('user_question'));
    c.host.cancelPending('s1');
    expect((await call).isError).toBe(true);
    expect(find('mcp_request_resolved')).toMatchObject({ outcome: 'cancelled' });
    expect(c.host.registerSession('s1').token).toBe(token);
    await client.close();
  });

  it('rejects wrong-kind resolutions and unstarted hosts', async () => {
    const { url, token } = c.host.registerSession('s1');
    const client = await connect(url, token);
    const call = client.callTool({ name: 'ask_user', arguments: { question: 'q' } });
    const req = await waitFor(() => find('user_question'));
    expect(c.host.registry.resolve('s1', req.requestId as string, { outcome: 'approved' })).toBe('wrong_kind');
    expect(c.host.registry.resolve('s1', req.requestId as string, { outcome: 'answered', answer: 'x' })).toBe('ok');
    await call;
    await client.close();
    const idle = new TillrMcpHost({ emit: () => {} });
    expect(() => idle.registerSession('s1')).toThrow(/not started/);
    expect(() => idle.url).toThrow(/not started/);
  });

  it('distinguishes one-time approval from session grants', async () => {
    await c.host.close();
    const events = c.events;
    const host = new TillrMcpHost({
      emit: (sessionId, event) => events.push({ sessionId, event }),
      interactiveApprovals: true,
    });
    await host.start();
    c = { host, events };
    const { url, token } = host.registerSession('s1', {
      policy: {
        preset: 'bypass',
        rules: [{ effect: 'allow_session', tool: 'Bash', command: 'npm test*' }],
      },
      workspace: '/tmp/workspace',
    });
    const client = await connect(url, token);
    const args = { tool_name: 'Bash', input: { command: 'npm test -- --run' } };

    const onceCall = client.callTool({ name: 'approve', arguments: args });
    const firstRequest = await waitFor(() => events.find(
      (entry) => entry.event.type === 'approval_requested',
    )?.event as Record<string, unknown> | undefined);
    expect(firstRequest).toMatchObject({ tool: 'Bash', sessionGrantable: true, preview: 'npm test -- --run' });
    host.registry.resolve('s1', firstRequest.requestId as string, { outcome: 'approved', scope: 'once' });
    expect(JSON.parse(text(await onceCall)).behavior).toBe('allow');
    expect(events.find((entry) => entry.event.type === 'mcp_request_resolved')?.event).toMatchObject({
      outcome: 'approved',
      scope: 'once',
    });

    const sessionCall = client.callTool({ name: 'approve', arguments: args });
    const secondRequest = await waitFor(() => events.filter(
      (entry) => entry.event.type === 'approval_requested',
    )[1]?.event as Record<string, unknown> | undefined);
    host.registry.resolve('s1', secondRequest.requestId as string, { outcome: 'approved', scope: 'session' });
    expect(JSON.parse(text(await sessionCall)).behavior).toBe('allow');
    expect(events.filter((entry) => entry.event.type === 'mcp_request_resolved')[1].event).toMatchObject({
      outcome: 'approved',
      scope: 'session',
    });

    const granted = await client.callTool({ name: 'approve', arguments: args });
    expect(JSON.parse(text(granted)).behavior).toBe('allow');
    expect(events.filter((entry) => entry.event.type === 'approval_requested')).toHaveLength(2);
    await client.close();
  });

  it('treats approve_session as one-time for request_approval', async () => {
    const { url, token } = c.host.registerSession('s1');
    const client = await connect(url, token);
    const call = client.callTool({ name: 'request_approval', arguments: { action: 'x' } });
    const req = await waitFor(() => find('approval_requested'));
    expect(req.sessionGrantable).toBe(false);
    c.host.registry.resolve('s1', req.requestId as string, { outcome: 'approved', scope: 'session' });
    expect(text(await call)).toBe('approved');
    expect(find('mcp_request_resolved')).toMatchObject({ outcome: 'approved', scope: 'once' });
    await client.close();
  });

  it('clears policy and grants on unregister', async () => {
    await c.host.close();
    const events = c.events;
    const host = new TillrMcpHost({
      emit: (sessionId, event) => events.push({ sessionId, event }),
      interactiveApprovals: true,
    });
    await host.start();
    c = { host, events };
    const policy = {
      preset: 'bypass' as const,
      rules: [
        { effect: 'allow_session' as const, tool: 'Bash', command: 'npm test*' },
        { effect: 'deny' as const, tool: 'UnknownTool' },
      ],
    };
    let registration = host.registerSession('s1', { policy, workspace: '/tmp/workspace' });
    let client = await connect(registration.url, registration.token);
    const approvalCall = client.callTool({
      name: 'approve',
      arguments: { tool_name: 'Bash', input: { command: 'npm test -- --run' } },
    });
    const approval = await waitFor(() => find('approval_requested'));
    host.registry.resolve('s1', approval.requestId as string, { outcome: 'approved', scope: 'session' });
    expect(JSON.parse(text(await approvalCall)).behavior).toBe('allow');
    const granted = await client.callTool({
      name: 'approve',
      arguments: { tool_name: 'Bash', input: { command: 'npm test -- --run' } },
    });
    expect(JSON.parse(text(granted)).behavior).toBe('allow');
    await client.close();

    host.unregisterSession('s1');
    registration = host.registerSession('s1', { policy, workspace: '/tmp/workspace' });
    const hook = (token: string, body: unknown) => fetch(host.hookUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const noGrant = await hook(registration.token, {
      tool_name: 'Bash', tool_input: { command: 'npm test -- --run' },
    });
    expect((await noGrant.json()).hookSpecificOutput.permissionDecision).toBe('ask');

    host.unregisterSession('s1');
    registration = host.registerSession('s1', { workspace: '/tmp/workspace' });
    const clearedPolicy = await hook(registration.token, { tool_name: 'UnknownTool', tool_input: {} });
    expect((await clearedPolicy.json()).hookSpecificOutput.permissionDecision).toBe('ask');
  });

  it('cancels pending requests on unregister', async () => {
    const { url, token } = c.host.registerSession('s1');
    const client = await connect(url, token);
    const call = client.callTool({ name: 'ask_user', arguments: { question: 'q' } });
    await waitFor(() => find('user_question'));
    c.host.unregisterSession('s1');
    const r = await call;
    expect(r.isError).toBe(true);
    expect(find('mcp_request_resolved')).toMatchObject({ outcome: 'cancelled' });
    await client.close();
  });
});

describe('REST /api/sessions/:id/mcp-requests/:requestId', () => {
  let tmp: string;
  let host: TillrMcpHost;
  let app: ReturnType<typeof buildServer>;
  const token = 'tok-1234';
  const headers = { authorization: `Bearer ${token}` };

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-'));
    host = new TillrMcpHost({ emit: () => {} });
    app = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: tmp },
      configPath: path.join(tmp, 'config.json'),
      sessionManager: new SessionManager({} as never),
      systemMonitor: new SystemMonitor({ statePath: path.join(tmp, 'energy.json') }),
      tillrMcp: host,
    });
  });
  afterEach(async () => {
    await app.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const post = (id: string, rid: string, payload: unknown) =>
    app.inject({ method: 'POST', url: `/api/sessions/${id}/mcp-requests/${rid}`, headers, payload: payload as never });

  it('resolves approvals and answers, with 400/404 handling', async () => {
    const approval = host.registry.create('s1', 'r1', 'approval', 60_000);
    const sessionApproval = host.registry.create('s1', 'r3', 'approval', 60_000);
    const question = host.registry.create('s1', 'r2', 'question', 60_000);
    expect((await post('s1', 'r1', { bogus: 1 })).statusCode).toBe(400);
    expect((await post('s1', 'r1', { decision: 'maybe' })).statusCode).toBe(400);
    expect((await post('s1', 'r1', { answer: 'x' })).statusCode).toBe(400);
    expect((await post('s1', 'nope', { decision: 'approve' })).statusCode).toBe(404);
    expect((await post('s2', 'r1', { decision: 'approve' })).statusCode).toBe(404);
    const ok = await post('s1', 'r1', { decision: 'deny', reason: 'no' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true });
    expect(await approval).toEqual({ outcome: 'denied', reason: 'no' });
    expect((await post('s1', 'r1', { decision: 'approve' })).statusCode).toBe(404);
    expect((await post('s1', 'r3', { decision: 'approve_session' })).statusCode).toBe(200);
    expect(await sessionApproval).toEqual({ outcome: 'approved', scope: 'session' });
    expect((await post('s1', 'r2', { answer: 'yes' })).statusCode).toBe(200);
    expect(await question).toEqual({ outcome: 'answered', answer: 'yes' });
  });
});

describe('ClaudeAdapter helm MCP injection', () => {
  const tillrMcp = { sessionId: 'sess-1', url: 'http://127.0.0.1:1/mcp', token: 'abc' };

  it('adds the config and allowedTools only when tillrMcp is set', () => {
    const adapter = new ClaudeAdapter();
    const base = adapter.buildArgs({ cwd: '/x' });
    expect(base).not.toContain('--allowedTools');
    const args = adapter.buildArgs({ cwd: '/x', tillrMcp });
    expect(args.slice(0, base.length)).toEqual(base);
    expect(args.slice(base.length)).toEqual([
      '--mcp-config',
      tillrMcpConfigPath('sess-1'),
      '--allowedTools',
      'mcp__tillr',
      '--permission-prompt-tool',
      'mcp__tillr__approve',
    ]);
  });

  it('is kept with strict-mcp-config and safe mode', () => {
    const adapter = new ClaudeAdapter();
    const strict = adapter.buildArgs({ cwd: '/x', enabledMcps: [], tillrMcp });
    expect(strict).toContain('--strict-mcp-config');
    expect(strict).toContain('mcp__tillr');
    expect(adapter.buildArgs({ cwd: '/x', safeMode: true, tillrMcp })).toContain(tillrMcpConfigPath('sess-1'));
  });

  it('uses hooks-only settings in safe mode', () => {
    const safeTillrMcp = { ...tillrMcp, hookUrl: 'http://127.0.0.1/hooks/pre-tool-use' };
    const args = new ClaudeAdapter().buildArgs({ cwd: '/x', safeMode: true, tillrMcp: safeTillrMcp });
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    expect(settings).toEqual({
      hooks: {
        PreToolUse: [{
          matcher: '^(?!(AskUserQuestion|Bash)$|mcp__).*',
          hooks: [{
            type: 'http',
            url: safeTillrMcp.hookUrl,
            timeout: 30,
            onFailure: 'block',
            headers: { Authorization: 'Bearer $TILLR_HOOK_TOKEN' },
            allowedEnvVars: ['TILLR_HOOK_TOKEN'],
          }],
        }, {
          matcher: '^(Bash$|mcp__)',
          hooks: [{
            type: 'http',
            url: safeTillrMcp.hookUrl,
            timeout: 3600,
            onFailure: 'block',
            headers: { Authorization: 'Bearer $TILLR_HOOK_TOKEN' },
            allowedEnvVars: ['TILLR_HOOK_TOKEN'],
          }],
        }, {
          matcher: 'AskUserQuestion',
          hooks: [{
            type: 'http',
            url: safeTillrMcp.hookUrl,
            timeout: 3600,
            onFailure: 'block',
            headers: { Authorization: 'Bearer $TILLR_HOOK_TOKEN' },
            allowedEnvVars: ['TILLR_HOOK_TOKEN'],
          }],
        }],
      },
      httpHookAllowedEnvVars: ['TILLR_HOOK_TOKEN'],
    });
  });

  // POSIX-only by nature: asserts 0600 mode bits
  it.skipIf(process.platform === 'win32')('writes a 0600 config file', async () => {
    const file = writeTillrMcpConfig('sess-test-cfg', tillrMcp.url, tillrMcp.token);
    try {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({
        mcpServers: { tillr: { type: 'http', url: tillrMcp.url, headers: { Authorization: 'Bearer abc' } } },
      });
    } finally {
      await fs.rm(file, { force: true });
    }
  });
});

describe('approvalPreview', () => {
  it('previews the relevant input per tool', () => {
    expect(approvalPreview('Bash', { command: '  ls -la \n' })).toBe('ls -la');
    expect(approvalPreview('Edit', { file_path: '/a/b.ts' })).toBe('/a/b.ts');
    expect(approvalPreview('NotebookEdit', { notebook_path: '/n.ipynb' })).toBe('/n.ipynb');
    expect(approvalPreview('WebFetch', { url: 'https://x.dev' })).toBe('https://x.dev');
    expect(approvalPreview('WebSearch', { query: 'q' })).toBe('q');
    expect(approvalPreview('Grep', { pattern: 'x' })).toBeUndefined();
    expect(approvalPreview('Bash', {})).toBeUndefined();
    expect(approvalPreview('Bash', { command: '   ' })).toBeUndefined();
  });

  it('caps long previews on a character boundary', () => {
    const out = approvalPreview('Bash', { command: '😀'.repeat(400) }) as string;
    expect([...out]).toHaveLength(301);
    expect(out.endsWith('😀…')).toBe(true);
  });
});

describe('unified questions (agy hook + ask_user)', () => {
  let c: Ctx;

  beforeEach(async () => {
    const events: Ctx['events'] = [];
    const host = new TillrMcpHost({
      emit: (sessionId, event) => events.push({ sessionId, event }),
      requestTimeoutMs: 10 * 60 * 1000,
    });
    await host.start();
    c = { host, events };
  });

  afterEach(async () => {
    await c.host.close();
  });

  const allQuestions = () =>
    c.events
      .filter((e) => e.event.type === 'user_question')
      .map((e) => e.event as never as Record<string, unknown>);

  it('handles agy PreToolUse batch with is_multi_select and questionIndex/questionTotal', async () => {
    const { token } = c.host.registerSession('s1');
    const post = (body: unknown) =>
      fetch(c.host.agyHookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });

    // Non-question tool returns empty protojson object.
    const other = await post({ toolCall: { name: 'read_file', args: { path: 'a.ts' } } });
    expect(other.status).toBe(200);
    expect(await other.json()).toEqual({});

    // Invalid input denies with error.
    const invalid = await post({ toolCall: { name: 'ask_question', args: {} } });
    expect(invalid.status).toBe(200);
    const invalidBody = await invalid.json();
    expect(invalidBody.decision).toBe('deny');
    expect(invalidBody.reason).toContain('non-empty "questions" array');

    // Valid batch using full verified agy acp PreToolUse stdin payload shape.
    const resp = post({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-123',
      stepIdx: 4,
      workspacePaths: ['/tmp/workspace'],
      toolCall: {
        id: 'call-1',
        name: 'ask_question',
        args: {
          questions: [
            { question: 'DB?', header: 'Storage', options: [{ label: 'pg' }, 'sqlite'] },
            { question: 'Extras?', is_multi_select: true, options: ['cache', 'metrics'] },
          ],
        },
      },
    });
    const q1 = await waitFor(() => allQuestions()[0]);
    expect(q1).toMatchObject({
      question: 'Storage: DB?',
      options: ['pg', 'sqlite'],
      questionIndex: 1,
      questionTotal: 2,
    });
    c.host.registry.resolve('s1', q1.requestId as string, { outcome: 'answered', answer: 'pg' });

    const q2 = await waitFor(() => allQuestions()[1]);
    expect(q2).toMatchObject({
      question: 'Extras?',
      options: ['cache', 'metrics'],
      multiSelect: true,
      questionIndex: 2,
      questionTotal: 2,
    });
    c.host.registry.resolve('s1', q2.requestId as string, { outcome: 'answered', answer: 'cache, metrics' });

    const body = await (await resp).json();
    expect(body.decision).toBe('deny');
    expect(body.reason).toContain('Answered via tillr');
    expect(body.reason).toContain('- DB?: pg');
    expect(body.reason).toContain('- Extras?: cache, metrics');
  });

  it('handles agy PreToolUse single question and cancellation', async () => {
    const { token } = c.host.registerSession('s1');
    const post = (body: unknown) =>
      fetch(c.host.agyHookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });

    const resp = post({
      toolCall: {
        name: 'ask_user_question',
        args: { questions: [{ question: 'Proceed?', options: ['yes', 'no'] }] },
      },
    });
    const q = await waitFor(() => allQuestions()[0]);
    expect(q.questionIndex).toBeUndefined();
    expect(q.questionTotal).toBeUndefined();
    c.host.registry.cancelRequest('s1', q.requestId as string);
    const out = await (await resp).json();
    expect(out.decision).toBe('deny');
    expect(out.reason).toContain('User did not answer the question (cancelled)');
  });

  it('supports ask_user single (multiSelect, header) and batch modes over MCP', async () => {
    const { url, token } = c.host.registerSession('s1');
    const client = await connect(url, token);

    // Invalid args.
    const invalid = await client.callTool({ name: 'ask_user', arguments: {} });
    expect(invalid.isError).toBe(true);
    expect(text(invalid)).toContain('non-empty "question" string');

    // Batch cap (max 6 questions).
    const tooManyQuestions = Array.from({ length: 7 }, (_, i) => ({ question: `Q${i + 1}?`, options: ['a'] }));
    const tooManyMcp = await client.callTool({ name: 'ask_user', arguments: { questions: tooManyQuestions } });
    expect(tooManyMcp.isError).toBe(true);
    expect(text(tooManyMcp)).toContain('at most 6 questions');
    const tooManyHook = await (await fetch(c.host.agyHookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ toolCall: { name: 'ask_question', args: { questions: tooManyQuestions } } }),
    })).json();
    expect(tooManyHook.decision).toBe('deny');
    expect(tooManyHook.reason).toContain('at most 6 questions');

    // Single with header + multiSelect + object options.
    const singleCall = client.callTool({
      name: 'ask_user',
      arguments: {
        question: 'Features?',
        header: 'Scope',
        multiSelect: true,
        options: [{ label: 'auth', description: 'login' }, 'billing'],
      },
    });
    const sq = await waitFor(() => allQuestions()[0]);
    expect(sq).toMatchObject({
      question: 'Scope: Features?',
      multiSelect: true,
      options: ['auth', 'billing'],
    });
    expect(sq.questionIndex).toBeUndefined();
    c.host.registry.resolve('s1', sq.requestId as string, { outcome: 'answered', answer: 'auth' });
    expect(text(await singleCall)).toBe('auth');

    // Batch mode.
    const batchCall = client.callTool({
      name: 'ask_user',
      arguments: {
        questions: [
          { question: 'Q1?', options: ['a', 'b'] },
          { question: 'Q2?', is_multi_select: true, options: [{ label: 'x' }, { label: 'y' }] },
        ],
      },
    });
    const bq1 = await waitFor(() => allQuestions()[1]);
    expect(bq1).toMatchObject({ question: 'Q1?', questionIndex: 1, questionTotal: 2 });
    c.host.registry.resolve('s1', bq1.requestId as string, { outcome: 'answered', answer: 'a' });
    const bq2 = await waitFor(() => allQuestions()[2]);
    expect(bq2).toMatchObject({ question: 'Q2?', multiSelect: true, questionIndex: 2, questionTotal: 2 });
    c.host.registry.resolve('s1', bq2.requestId as string, { outcome: 'answered', answer: 'x, y' });
    expect(JSON.parse(text(await batchCall))).toEqual({ answers: { 'Q1?': 'a', 'Q2?': 'x, y' } });
    await client.close();
  });
});
