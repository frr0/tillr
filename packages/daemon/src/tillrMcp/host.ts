import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { BrowserConfirm, PermissionPolicy, StreamEventPayload } from '@tillr/shared';
import { DEFAULT_PERMISSION_POLICY } from '@tillr/shared';
import { normalizeClaudeCall, evaluate, SessionGrants } from '../permissions/index.js';
import { PendingRequestRegistry, type McpResolution } from './requestRegistry.js';
import { removeTillrMcpConfig } from './config.js';
import { TILLR_TOOLS, listNativeToolSpecs, runTillrTool, type DelegateAgent, type TillrToolDeps } from './tools.js';
import {
  askQuestionBatch,
  formatAgyHookAnswers,
  parseQuestionBatch,
} from './questions.js';
import type { ToolSpec } from '../native/modelProvider.js';
import { BrowserBridge, type BrowserConfirmation } from '../browserBridge.js';
import { BROWSER_TOOLS } from './browserTools.js';
import type { ExternalGithubGuard, GuardVerdict } from '../githubGuard/guard.js';

export const TILLR_MCP_TIMEOUT_MS = 10 * 60 * 1000;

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

export interface TillrMcpHostOptions {
  /** Pushes an event into a session (logged and broadcast). */
  emit: (sessionId: string, event: StreamEventPayload) => void;
  requestTimeoutMs?: number;
  interactiveApprovals?: boolean;
  /** Asks before a gated session changes a third-party issue or PR. */
  externalGithub?: {
    isGated: (sessionId: string) => boolean;
    guard: Pick<ExternalGithubGuard, 'check' | 'forgetSession'>;
  };
  checkpoint?: (sessionId: string, label?: string) => Promise<{ ref: string; seq: number }>;
  handoff?: (sessionId: string, note: string) => Promise<{ status: 'disabled' | 'pending' | 'scheduled' }>;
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

export interface TillrMcpRegistration {
  url: string;
  token: string;
}

/**
 * Loopback-only MCP server (`tillr`) injected into Claude sessions. Each session gets its own
 * bearer token; the token identifies the session the tools act on.
 */
export class TillrMcpHost {
  readonly registry = new PendingRequestRegistry();
  readonly browser = new BrowserBridge();
  private readonly browserSessions = new Set<string>();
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
  /** Children whose pending requests survive a cancel of their parent's turn. */
  private readonly detached = new Set<string>();
  private readonly childRequests = new Map<string, Set<string>>();
  private server: http.Server | null = null;
  private port = 0;

  constructor(private readonly opts: TillrMcpHostOptions) {
    this.timeoutMs = opts.requestTimeoutMs ?? TILLR_MCP_TIMEOUT_MS;
    this.interactiveApprovals = opts.interactiveApprovals ?? false;
    this.browser.setConfirmer((sessionId, confirm, signal) => this.confirmBrowser(sessionId, confirm, signal));
  }

  /**
   * A sensitive browser action, asked in the chat. It goes straight to the user: no policy, grant,
   * preset or supervisor can answer it, and "for the session" never reaches the permission engine.
   */
  private confirmBrowser(sessionId: string, confirm: BrowserConfirm, signal: AbortSignal): BrowserConfirmation {
    const requestId = crypto.randomUUID();
    const target = `"${confirm.name || confirm.role}"`;
    const details = [
      ...(confirm.destination !== undefined ? [`Destination: ${confirm.destination}`] : []),
      ...(confirm.text !== undefined ? [`Text: ${confirm.text}`] : []),
      `Submit: ${confirm.submit ? 'yes' : 'no'}`,
    ].join('\n');
    const result = this.ask(sessionId, 'approval', {
      type: 'approval_requested',
      requestId,
      action: `${confirm.verb === 'click' ? 'Press' : 'Type into'} ${target} on ${confirm.site}`,
      details,
      tool: confirm.verb === 'click' ? 'browser_click' : 'browser_type',
      sessionGrantable: confirm.grantable,
    }, signal).then((r) =>
      r.outcome !== 'approved' ? 'deny' : r.scope === 'session' && confirm.grantable ? 'site' : 'once');
    return {
      result,
      answer: (decision) => {
        this.registry.resolve(this.owner(sessionId), requestId, decision === 'deny'
          ? { outcome: 'denied' }
          : { outcome: 'approved', scope: decision === 'site' ? 'session' : 'once' });
      },
    };
  }

  async start(): Promise<void> {
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        console.warn('[tillr-mcp] request failed:', (err as Error).message);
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
    this.browser.close();
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  get url(): string {
    if (!this.port) throw new Error('TillrMcpHost is not started');
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  get hookUrl(): string {
    if (!this.port) throw new Error('TillrMcpHost is not started');
    return `http://127.0.0.1:${this.port}/hooks/pre-tool-use`;
  }

  get agyHookUrl(): string {
    if (!this.port) throw new Error('TillrMcpHost is not started');
    return `http://127.0.0.1:${this.port}/hooks/agy-pre-tool-use`;
  }

  /** Idempotent: a session keeps its token across respawns. */
  registerSession(
    sessionId: string,
    options?: { policy?: PermissionPolicy; workspace?: string; allowDelegate?: boolean; parentSessionId?: string; browserTools?: boolean; detached?: boolean },
  ): TillrMcpRegistration {
    if (!this.port) throw new Error('TillrMcpHost is not started');
    if (options?.allowDelegate === false) this.noDelegate.add(sessionId);
    if (options?.browserTools) this.browserSessions.add(sessionId);
    else this.browserSessions.delete(sessionId);
    if (options?.detached) this.detached.add(sessionId);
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
    const kept = new Set<string>();
    for (const child of this.detached) {
      if (this.parents.get(child) === sessionId) for (const id of this.childRequests.get(child) ?? []) kept.add(id);
    }
    this.registry.cancelSession(sessionId, kept);
    this.browser.cancelSession(sessionId);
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
    this.opts.externalGithub?.guard.forgetSession(sessionId);
    const owner = this.owner(sessionId);
    if (owner === sessionId) {
      this.registry.cancelSession(sessionId);
    } else {
      // A child shares its parent's registry key: cancel only the child's own requests.
      for (const requestId of this.childRequests.get(sessionId) ?? []) this.registry.cancelRequest(owner, requestId);
    }
    this.childRequests.delete(sessionId);
    this.noDelegate.delete(sessionId);
    this.browserSessions.delete(sessionId);
    this.browser.endSession(sessionId);
    this.parents.delete(sessionId);
    this.detached.delete(sessionId);
    try {
      removeTillrMcpConfig(sessionId);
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
    if (pathname !== '/mcp' && pathname !== '/hooks/pre-tool-use' && pathname !== '/hooks/agy-pre-tool-use') {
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
    if (pathname === '/hooks/agy-pre-tool-use') {
      await this.handleAgyPreToolUse(sessionId, req, res);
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
    if (toolName === 'AskUserQuestion') {
      // Intentionally bypasses policy evaluation: asking the user is not a side-effecting action.
      await this.handleAskUserQuestion(sessionId, input as Record<string, unknown>, res);
      return;
    }
    const decision = this.evaluateSession(sessionId, toolName, input, cwd);
    if (decision.effect !== 'allow') {
      this.emitPermissionDecision(sessionId, toolName, decision.effect, decision.reason, 'policy');
    }
    let effect = decision.effect;
    let reason = decision.reason;
    if (effect !== 'deny') {
      const abort = new AbortController();
      res.on('close', () => abort.abort());
      if (res.destroyed) abort.abort();
      const verdict = await this.checkExternalGithub(sessionId, toolName, input, cwd, abort.signal);
      if (!verdict.allowed) {
        effect = 'deny';
        reason = verdict.reason;
        this.emitPermissionDecision(sessionId, toolName, effect, reason, 'policy');
      }
      if (res.writableEnded || res.destroyed) return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: effect,
        permissionDecisionReason: reason,
      },
    }));
  }

  /** A delegated child is gated when it or its parent is; decisions are remembered on the parent. */
  private async checkExternalGithub(
    sessionId: string,
    toolName: string,
    input: unknown,
    cwd: string | undefined,
    signal: AbortSignal,
  ): Promise<GuardVerdict> {
    const external = this.opts.externalGithub;
    if (!external) return { allowed: true };
    try {
      const owner = this.owner(sessionId);
      if (!external.isGated(sessionId) && !external.isGated(owner)) return { allowed: true };
      return await external.guard.check({
        sessionId: owner,
        toolName,
        input,
        cwd: cwd ?? this.workspaces.get(sessionId) ?? process.cwd(),
        signal,
        ask: async (event, askSignal) =>
          this.interactiveApprovals
            ? this.ask(sessionId, 'approval', event, askSignal)
            : { outcome: 'cancelled' },
      });
    } catch (err) {
      return { allowed: false, reason: `The GitHub approval check failed: ${(err as Error).message}` };
    }
  }

  /** Bridges Claude's built-in AskUserQuestion to client question cards via the PreToolUse hook. */
  private async handleAskUserQuestion(
    sessionId: string,
    input: Record<string, unknown>,
    res: http.ServerResponse,
  ): Promise<void> {
    const reply = (decision: 'allow' | 'deny', reason: string, updatedInput?: Record<string, unknown>) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: decision,
          permissionDecisionReason: reason,
          ...(updatedInput ? { updatedInput } : {}),
        },
      }));
    };
    const parsed = parseQuestionBatch(input.questions, 'AskUserQuestion');
    if (!parsed.ok) {
      reply('deny', parsed.error);
      return;
    }
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const result = await askQuestionBatch(
      (event, signal) => this.ask(sessionId, 'question', event, signal),
      parsed.questions,
      abort.signal,
    );
    if (result.outcome === 'aborted') return;
    if (result.outcome !== 'answered') {
      reply('deny', `User did not answer the question (${result.outcome})`);
      return;
    }
    const answers: Record<string, string> = {};
    for (const entry of result.entries) answers[entry.question] = entry.answer;
    reply('allow', 'Answered via tillr', { ...input, answers });
  }

  /**
   * Bridges agy's built-in ask_question/ask_user_question tool via PreToolUse deny-with-answer.
   * Verified agy acp protojson contract:
   * request `{ hookEventName, conversationId, stepIdx, workspacePaths, toolCall: { id, name, args } }`,
   * response `{}` (allow/pass-through) or `{ decision: "deny", reason }`.
   */
  private async handleAgyPreToolUse(
    sessionId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const replyJson = (payload: Record<string, unknown>) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    };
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
    const toolCall = data.toolCall && typeof data.toolCall === 'object' && !Array.isArray(data.toolCall)
      ? (data.toolCall as Record<string, unknown>)
      : undefined;
    const toolName = typeof toolCall?.name === 'string' ? toolCall.name : '';
    if (toolName !== 'ask_question' && toolName !== 'ask_user_question') {
      replyJson({});
      return;
    }
    const args = toolCall?.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args)
      ? (toolCall.args as Record<string, unknown>)
      : {};
    const parsed = parseQuestionBatch(args.questions, 'ask_question');
    if (!parsed.ok) {
      replyJson({ decision: 'deny', reason: parsed.error });
      return;
    }
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const result = await askQuestionBatch(
      (event, signal) => this.ask(sessionId, 'question', event, signal),
      parsed.questions,
      abort.signal,
    );
    if (result.outcome === 'aborted') return;
    if (result.outcome !== 'answered') {
      replyJson({
        decision: 'deny',
        reason: `User did not answer the question (${result.outcome}). Do not repeat the question automatically; wait for the user.`,
      });
      return;
    }
    replyJson({ decision: 'deny', reason: formatAgyHookAnswers(result.entries) });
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

  /** Dependencies the shared helm tools need for one session. */
  private toolDeps(sessionId: string): TillrToolDeps {
    return {
      sessionId,
      ...(this.browserSessions.has(sessionId)
        ? { browser: (action, signal) => this.browser.request(sessionId, action, signal) }
        : {}),
      interactiveApprovals: this.interactiveApprovals,
      evaluate: (tool, input) => this.evaluateSession(sessionId, tool, input),
      addGrant: (key) => this.grants.add(sessionId, key),
      emitPermissionDecision: (tool, effect, reason, source) =>
        this.emitPermissionDecision(sessionId, tool, effect, reason, source),
      ask: (kind, event, signal) => this.ask(sessionId, kind, event, signal),
      ...(this.opts.checkpoint
        ? { checkpoint: (label?: string) => this.opts.checkpoint!(sessionId, label) }
        : {}),
      ...(this.opts.handoff ? { handoff: (sid: string, note: string) => this.opts.handoff!(sid, note) } : {}),
      ...(this.opts.delegate
        ? { delegate: (agent: DelegateAgent, task: string, signal: AbortSignal) => this.opts.delegate!(sessionId, agent, task, signal) }
        : {}),
    };
  }

  /** JSON Schema specs of the tools available to in-process (native) agents. */
  listToolSpecs(sessionId?: string): ToolSpec[] {
    return listNativeToolSpecs(sessionId !== undefined && this.browserSessions.has(sessionId));
  }

  /** In-process tool call for native agents; same code path as the MCP tools. Never throws. */
  async callTool(
    sessionId: string,
    name: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<{ output: string; isError: boolean }> {
    try {
      const r = await runTillrTool(this.toolDeps(sessionId), name, args, signal, { nativeOnly: true });
      return { output: r.text, isError: r.isError };
    } catch (err) {
      return { output: (err as Error).message, isError: true };
    }
  }

  /** Non-interactive policy lookup (no prompt, no event); used to filter directory walks. */
  checkPolicy(sessionId: string, toolName: string, input: Record<string, unknown>): 'allow' | 'ask' | 'deny' {
    try {
      return this.evaluateSession(sessionId, toolName, input).effect;
    } catch {
      return 'deny';
    }
  }

  /**
   * Permission check for in-process (native) tools: same policy, grants, approval flow and
   * `permission_decided` events as the Claude `approve` tool. Never throws.
   */
  async authorizeTool(
    sessionId: string,
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ allowed: boolean; reason?: string }> {
    try {
      const r = await runTillrTool(this.toolDeps(sessionId), 'approve', { tool_name: toolName, input }, signal);
      if (r.isError) return { allowed: false, reason: r.text };
      const parsed = JSON.parse(r.text) as { behavior?: string; message?: string };
      if (parsed.behavior !== 'allow') return { allowed: false, reason: parsed.message };
      const verdict = await this.checkExternalGithub(sessionId, toolName, input, undefined, signal);
      if (!verdict.allowed) this.emitPermissionDecision(sessionId, toolName, 'deny', verdict.reason, 'policy');
      return verdict.allowed ? { allowed: true } : { allowed: false, reason: verdict.reason };
    } catch (err) {
      return { allowed: false, reason: (err as Error).message };
    }
  }

  private createMcpServer(sessionId: string): McpServer {
    const server = new McpServer({ name: 'tillr', version: '0.1.0' });
    const deps = this.toolDeps(sessionId);
    for (const def of [...TILLR_TOOLS, ...(this.browserSessions.has(sessionId) ? BROWSER_TOOLS : [])]) {
      if (def.name === 'delegate' && this.noDelegate.has(sessionId)) continue;
      server.registerTool(
        def.name,
        { description: def.description, inputSchema: def.shape },
        async (args, extra): Promise<CallToolResult> => {
          const r = await def.run(deps, args as Record<string, unknown>, extra.signal);
          return { ...(r.isError ? { isError: true } : {}), content: [{ type: 'text', text: r.text }] };
        },
      );
    }
    return server;
  }
}