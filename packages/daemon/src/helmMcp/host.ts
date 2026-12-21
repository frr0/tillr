import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { PermissionPolicy, StreamEventPayload } from '@shellgui/shared';
import { DEFAULT_PERMISSION_POLICY } from '@shellgui/shared';
import { normalizeClaudeCall, evaluate, SessionGrants } from '../permissions/index.js';
import { PendingRequestRegistry, type McpResolution } from './requestRegistry.js';
import { removeHelmMcpConfig } from './config.js';

export const HELM_MCP_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Resolves a named git remote to all its URLs (push URLs for `git push`) so
 * network rules can match `git push origin`.
 */
function resolveGitRemote(remote: string, cwd: string, push: boolean): string[] {
  try {
    const args = ['-C', cwd, 'remote', 'get-url', '--all', ...(push ? ['--push'] : []), '--', remote];
    return execFileSync('git', args, {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).split('\n').map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export interface HelmMcpHostOptions {
  /** Pushes an event into a session (logged and broadcast). */
  emit: (sessionId: string, event: StreamEventPayload) => void;
  requestTimeoutMs?: number;
  interactiveApprovals?: boolean;
  checkpoint?: (sessionId: string, label?: string) => Promise<{ ref: string; seq: number }>;
  delegate?: (sessionId: string, agent: 'claude' | 'codex' | 'agy', task: string, signal: AbortSignal) => Promise<{
    delegationId: string;
    status: 'done' | 'failed' | 'cancelled';
    summary?: string;
    error?: string;
    branch: string;
    worktreePath: string;
    changedFiles: string[];
  }>;
}

export interface HelmMcpRegistration {
  url: string;
  token: string;
}

/**
 * Loopback-only MCP server (`helm`) injected into Claude sessions. Each session gets its own
 * bearer token; the token identifies the session the tools act on.
 */
export class HelmMcpHost {
  readonly registry = new PendingRequestRegistry();
  private readonly tokens = new Map<string, string>(); // sessionId -> token
  private readonly bySessionToken = new Map<string, string>(); // sha256(token) hex -> sessionId
  private readonly timeoutMs: number;
  private readonly interactiveApprovals: boolean;
  private readonly policies = new Map<string, PermissionPolicy>();
  private readonly workspaces = new Map<string, string>();
  private readonly grants = new SessionGrants();
  /** Sessions whose MCP server must not expose `delegate` (delegated children: no nesting). */
  private readonly noDelegate = new Set<string>();
  /** child session id -> parent session id: requests of a child surface on its parent. */
  private readonly parents = new Map<string, string>();
  private readonly childRequests = new Map<string, Set<string>>();
  private server: http.Server | null = null;
  private port = 0;

  constructor(private readonly opts: HelmMcpHostOptions) {
    this.timeoutMs = opts.requestTimeoutMs ?? HELM_MCP_TIMEOUT_MS;
    this.interactiveApprovals = opts.interactiveApprovals ?? false;
  }

  async start(): Promise<void> {
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        console.warn('[helm-mcp] request failed:', (err as Error).message);
        if (!res.headersSent) res.writeHead(500).end();
        else res.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    this.registry.cancelAll();
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  get url(): string {
    if (!this.port) throw new Error('HelmMcpHost is not started');
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  get hookUrl(): string {
    if (!this.port) throw new Error('HelmMcpHost is not started');
    return `http://127.0.0.1:${this.port}/hooks/pre-tool-use`;
  }

  /** Idempotent: a session keeps its token across respawns. */
  registerSession(
    sessionId: string,
    options?: { policy?: PermissionPolicy; workspace?: string; allowDelegate?: boolean; parentSessionId?: string },
  ): HelmMcpRegistration {
    if (!this.port) throw new Error('HelmMcpHost is not started');
    if (options?.allowDelegate === false) this.noDelegate.add(sessionId);
    if (options?.parentSessionId) this.parents.set(sessionId, options.parentSessionId);
    if (options?.policy) this.policies.set(sessionId, options.policy);
    if (options?.workspace) this.workspaces.set(sessionId, options.workspace);
    let token = this.tokens.get(sessionId);
    if (!token) {
      token = crypto.randomBytes(32).toString('hex');
      this.tokens.set(sessionId, token);
      this.bySessionToken.set(this.digest(token), sessionId);
    }
    return { url: this.url, token };
  }

  /** Cancels pending requests for a session without dropping its token or config. */
  cancelPending(sessionId: string): void {
    this.registry.cancelSession(sessionId);
  }

  unregisterSession(sessionId: string): void {
    const token = this.tokens.get(sessionId);
    if (token) {
      this.tokens.delete(sessionId);
      this.bySessionToken.delete(this.digest(token));
    }
    this.policies.delete(sessionId);
    this.workspaces.delete(sessionId);
    this.grants.clear(sessionId);
    const owner = this.owner(sessionId);
    if (owner === sessionId) {
      this.registry.cancelSession(sessionId);
    } else {
      // A child shares its parent's registry key: cancel only the child's own requests.
      for (const requestId of this.childRequests.get(sessionId) ?? []) this.registry.cancelRequest(owner, requestId);
    }
    this.childRequests.delete(sessionId);
    this.noDelegate.delete(sessionId);
    this.parents.delete(sessionId);
    try {
      removeHelmMcpConfig(sessionId);
    } catch {
      // best effort
    }
  }

  /** Session whose UI and request registry serve this session: itself, or the parent of a delegated child. */
  private owner(sessionId: string): string {
    return this.parents.get(sessionId) ?? sessionId;
  }

  private digest(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /** Constant-time lookup: compares digests, never the raw tokens, against every registered one. */
  private authenticate(header: string | undefined): string | null {
    const m = /^Bearer (.+)$/.exec(header ?? '');
    if (!m) return null;
    const given = Buffer.from(this.digest(m[1]), 'hex');
    let found: string | null = null;
    for (const [digest, sessionId] of this.bySessionToken) {
      if (crypto.timingSafeEqual(given, Buffer.from(digest, 'hex'))) found = sessionId;
    }
    return found;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname !== '/mcp' && pathname !== '/hooks/pre-tool-use') {
      res.writeHead(404).end();
      return;
    }
    const sessionId = this.authenticate(req.headers.authorization);
    if (!sessionId) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    if (pathname === '/hooks/pre-tool-use') {
      await this.handlePreToolUse(sessionId, req, res);
      return;
    }
    const server = this.createMcpServer(sessionId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }

  private evaluateSession(sessionId: string, toolName: string, input: unknown, cwd?: string) {
    const policy = this.policies.get(sessionId) ?? DEFAULT_PERMISSION_POLICY;
    const workspace = this.workspaces.get(sessionId) ?? cwd ?? process.cwd();
    const home = os.homedir();
    const call = normalizeClaudeCall(toolName, input, cwd ?? workspace, home, { resolveGitRemote });
    return evaluate(policy, call, { workspace, home, sessionId }, this.grants);
  }

  private emitPermissionDecision(sessionId: string, tool: string, effect: 'ask' | 'deny', reason: string, source: 'policy' | 'user' | 'fallback') {
    this.opts.emit(this.owner(sessionId), { type: 'permission_decided', tool, effect, reason, source });
  }

  private async handlePreToolUse(sessionId: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid JSON' }));
      return;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid request body' }));
      return;
    }
    const data = body as Record<string, unknown>;
    const toolName = typeof data.tool_name === 'string' ? data.tool_name : '';
    if (!toolName.trim()) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'tool_name is required' }));
      return;
    }
    const input = data.tool_input && typeof data.tool_input === 'object' ? data.tool_input : {};
    const cwd = typeof data.cwd === 'string' ? data.cwd : undefined;
    const decision = this.evaluateSession(sessionId, toolName, input, cwd);
    if (decision.effect !== 'allow') {
      this.emitPermissionDecision(sessionId, toolName, decision.effect, decision.reason, 'policy');
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision.effect,
        permissionDecisionReason: decision.reason,
      },
    }));
  }

  private async ask(
    sessionId: string,
    kind: 'approval' | 'question',
    event: StreamEventPayload & { requestId: string },
    signal: AbortSignal,
  ): Promise<McpResolution> {
    const owner = this.owner(sessionId);
    const pending = this.registry.create(owner, event.requestId, kind, this.timeoutMs, signal);
    if (owner !== sessionId) {
      const ids = this.childRequests.get(sessionId) ?? new Set<string>();
      ids.add(event.requestId);
      this.childRequests.set(sessionId, ids);
    }
    this.opts.emit(owner, event);
    let r: McpResolution;
    try {
      r = await pending;
    } finally {
      this.childRequests.get(sessionId)?.delete(event.requestId);
    }
    const scope =
      event.type === 'approval_requested' && event.sessionGrantable && r.scope === 'session' ? 'session' : 'once';
    this.opts.emit(owner, {
      type: 'mcp_request_resolved',
      requestId: event.requestId,
      outcome: r.outcome,
      ...(r.answer !== undefined ? { answer: r.answer } : {}),
      ...(r.reason !== undefined ? { reason: r.reason } : {}),
      ...(r.outcome === 'approved' ? { scope } : {}),
    });
    return r;
  }

  private createMcpServer(sessionId: string): McpServer {
    const server = new McpServer({ name: 'helm', version: '0.1.0' });

    server.registerTool(
      'approve',
      {
        description: 'Resolve a Claude tool permission decision through Helm policy.',
        inputSchema: {
          tool_name: z.string(),
          input: z.record(z.string(), z.unknown()),
          tool_use_id: z.string().optional(),
        },
      },
      async ({ tool_name, input }, extra): Promise<CallToolResult> => {
        const decision = this.evaluateSession(sessionId, tool_name, input);
        if (decision.effect === 'allow') {
          return { content: [{ type: 'text', text: JSON.stringify({ behavior: 'allow', updatedInput: input }) }] };
        }
        if (decision.effect === 'deny') {
          this.emitPermissionDecision(sessionId, tool_name, 'deny', decision.reason, 'policy');
          return { content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message: decision.reason }) }] };
        }
        if (!this.interactiveApprovals) {
          const reason = `Helm policy requires approval for ${tool_name}: ${decision.reason}. Interactive approvals are not available yet.`;
          this.emitPermissionDecision(sessionId, tool_name, 'deny', reason, 'fallback');
          return { content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message: reason }) }] };
        }
        const r = await this.ask(
          sessionId,
          'approval',
          {
            type: 'approval_requested',
            requestId: crypto.randomUUID(),
            action: `Approve ${tool_name}`,
            details: decision.reason,
            tool: tool_name,
            sessionGrantable: !!decision.sessionGrantKey,
          },
          extra.signal,
        );
        if (r.outcome === 'approved') {
          if (r.scope === 'session' && decision.sessionGrantKey) {
            this.grants.add(sessionId, decision.sessionGrantKey);
          }
          return { content: [{ type: 'text', text: JSON.stringify({ behavior: 'allow', updatedInput: input }) }] };
        }
        const reason = r.reason ?? (r.outcome === 'cancelled' ? 'cancelled' : 'Denied by the user');
        this.emitPermissionDecision(sessionId, tool_name, 'deny', reason, 'user');
        return { content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message: reason }) }] };
      },
    );

    server.registerTool(
      'request_approval',
      {
        description:
          'Ask the user to approve an action before performing it. Blocks until the user decides.',
        inputSchema: { action: z.string(), details: z.string().optional() },
      },
      async ({ action, details }, extra): Promise<CallToolResult> => {
        const r = await this.ask(
          sessionId,
          'approval',
          {
            type: 'approval_requested',
            requestId: crypto.randomUUID(),
            action,
            sessionGrantable: false,
            ...(details !== undefined ? { details } : {}),
          },
          extra.signal,
        );
        if (r.outcome === 'approved') return { content: [{ type: 'text', text: 'approved' }] };
        const reason = r.reason ?? (r.outcome === 'cancelled' ? 'cancelled' : undefined);
        return {
          content: [{ type: 'text', text: reason ? `denied: ${reason}` : 'denied' }],
        };
      },
    );

    server.registerTool(
      'ask_user',
      {
        description: 'Ask the user a question and wait for the answer.',
        inputSchema: { question: z.string(), options: z.array(z.string()).optional() },
      },
      async ({ question, options }, extra): Promise<CallToolResult> => {
        const r = await this.ask(
          sessionId,
          'question',
          {
            type: 'user_question',
            requestId: crypto.randomUUID(),
            question,
            ...(options !== undefined ? { options } : {}),
          },
          extra.signal,
        );
        if (r.outcome === 'answered') return { content: [{ type: 'text', text: r.answer ?? '' }] };
        return { isError: true, content: [{ type: 'text', text: `no answer (${r.outcome})` }] };
      },
    );

    server.registerTool(
      'checkpoint',
      { description: 'Create a checkpoint of the workspace.', inputSchema: { label: z.string().max(200).optional() } },
      async ({ label }) => {
        if (!this.opts.checkpoint) {
          return { isError: true, content: [{ type: 'text', text: 'Checkpointing is unavailable.' }] };
        }
        try {
          const checkpoint = await this.opts.checkpoint(sessionId, label);
          return { content: [{ type: 'text', text: `Created checkpoint ${checkpoint.ref} at seq ${checkpoint.seq}.` }] };
        } catch (err) {
          return { isError: true, content: [{ type: 'text', text: (err as Error).message }] };
        }
      },
    );

    if (!this.noDelegate.has(sessionId)) server.registerTool(
      'delegate',
      {
        description: 'Delegate a task to another agent.',
        inputSchema: { agent: z.enum(['claude', 'codex', 'agy']), task: z.string().min(1) },
      },
      async ({ agent, task }, extra): Promise<CallToolResult> => {
        if (!this.opts.delegate) {
          return { isError: true, content: [{ type: 'text', text: 'Delegation is unavailable.' }] };
        }
        try {
          const result = await this.opts.delegate(sessionId, agent, task, extra.signal);
          const toolResult = {
            status: result.status,
            ...(result.summary ? { summary: result.summary } : {}),
            ...(result.error ? { error: result.error } : {}),
            branch: result.branch,
            worktreePath: result.worktreePath,
            changedFiles: result.changedFiles,
          };
          return { content: [{ type: 'text', text: JSON.stringify(toolResult) }] };
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: (error as Error).message }] };
        }
      },
    );

    return server;
  }
}
