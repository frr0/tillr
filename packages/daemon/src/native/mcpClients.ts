import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpError, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ManagedMcpServer, ManagedMcpServers, StreamEventPayload } from '@tillr/shared';
import type { ToolExecutor } from './agentLoop.js';
import { TreeStdioTransport } from './mcpStdioTransport.js';
import type { ToolSpec } from './modelProvider.js';
import type { PermissionHost } from './permissionGate.js';
import { MAX_BASH_OUTPUT_CHARS } from './shellTool.js';

export const DEFAULT_MCP_CONNECT_WAIT_MS = 10_000;
export const DEFAULT_MCP_CONNECT_TIMEOUT_MS = 60_000;
export const DEFAULT_MCP_CALL_TIMEOUT_MS = 120_000;
export const MAX_MCP_OUTPUT_CHARS = MAX_BASH_OUTPUT_CHARS;
const MAX_TOOL_PAGES = 50;
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface McpTimeouts {
  /** How long the first turn (or a reconnecting turn) waits for servers. */
  connectWaitMs?: number;
  /** After this a connection attempt is abandoned. */
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
}

export interface McpClientsOptions extends McpTimeouts {
  servers: ManagedMcpServers;
  cwd: string;
  host: Pick<PermissionHost, 'authorizeTool'>;
  sessionId: string;
}

interface Connection {
  id: string;
  config: ManagedMcpServer;
  state: 'connecting' | 'ready' | 'down' | 'failed';
  tools: Tool[];
  client?: Client;
  transport?: TreeStdioTransport | StreamableHTTPClientTransport;
  pending?: Promise<void>;
}

interface ExposedTool {
  connection: Connection;
  tool: string;
  /** `mcp__<id>__<tool>`: what the permission policy sees. */
  canonical: string;
}

type Outcome = { output: string; isError: boolean };
const fail = (output: string): Outcome => ({ output, isError: true });

/** Ids that could be mistaken for the daemon's own tools or for another server's permission rules. */
function isSafeServerId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) && !id.includes('__') && !id.endsWith('_') && id !== 'tillr' && id !== 'helm';
}

function capOutput(text: string): string {
  if (text.length <= MAX_MCP_OUTPUT_CHARS) return text;
  const half = Math.floor(MAX_MCP_OUTPUT_CHARS / 2);
  return `${text.slice(0, half)}\n[... ${text.length - half * 2} characters truncated ...]\n${text.slice(-half)}`;
}

function resultText(result: CallToolResult): string {
  const parts = (result.content ?? []).map((block) => {
    if (block.type === 'text') return block.text;
    if (block.type === 'resource' && 'text' in block.resource) return block.resource.text;
    const mime = 'mimeType' in block && block.mimeType ? ` ${block.mimeType}` : '';
    return `[${block.type}${mime} content omitted]`;
  });
  if (parts.length === 0 && result.structuredContent) return JSON.stringify(result.structuredContent);
  return parts.join('\n');
}

/**
 * MCP client side of the native agent: connects the session's tillr-managed servers, exposes their tools
 * (permission-gated) and closes them. A broken server never fails the session.
 */
export class McpClientManager implements ToolExecutor {
  private readonly connections: Connection[] = [];
  private readonly exposed = new Map<string, ExposedTool>();
  private readonly names = new Map<string, string>(); // canonical -> exposed, stable for the session
  private notices: StreamEventPayload[] = [];
  private firstTurn = true;
  private closed = false;
  private release!: () => void;
  private readonly closedSignal = new Promise<void>((resolve) => (this.release = resolve));

  constructor(private readonly opts: McpClientsOptions) {
    for (const [id, config] of Object.entries(opts.servers)) {
      if (!isSafeServerId(id)) {
        this.notify(id, 'has an unsupported id and was skipped.');
        continue;
      }
      const connection: Connection = { id, config, state: 'connecting', tools: [] };
      this.connections.push(connection);
      connection.pending = this.connect(connection);
    }
  }

  specs(): ToolSpec[] {
    this.exposed.clear();
    const specs: ToolSpec[] = [];
    for (const connection of this.connections) {
      for (const tool of connection.tools) {
        const canonical = `mcp__${connection.id}__${tool.name}`;
        const name = this.exposedName(canonical);
        if (this.exposed.has(name)) continue; // duplicate tool name within a server
        this.exposed.set(name, { connection, tool: tool.name, canonical });
        specs.push({ name, description: tool.description ?? '', parameters: tool.inputSchema });
      }
    }
    return specs;
  }

  /**
   * Waits (bounded) for the initial connections on the first turn, retries dropped servers once, and
   * returns the events that report failures since the previous turn.
   */
  async beforeTurn(signal: AbortSignal): Promise<StreamEventPayload[]> {
    if (this.closed) return [];
    const waiting: Promise<void>[] = [];
    for (const c of this.connections) {
      if (c.state === 'down') {
        c.state = 'connecting';
        c.pending = this.connect(c);
        waiting.push(c.pending);
      } else if (this.firstTurn && c.pending) {
        waiting.push(c.pending);
      }
    }
    // A turn cancelled up front did not wait, so the next one still should.
    if (!signal.aborted) this.firstTurn = false;
    if (waiting.length > 0 && !signal.aborted) {
      let timer: NodeJS.Timeout | undefined;
      let onAbort = () => {};
      await Promise.race([
        Promise.all(waiting),
        this.closedSignal,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.opts.connectWaitMs ?? DEFAULT_MCP_CONNECT_WAIT_MS);
          onAbort = resolve;
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
    return this.notices.splice(0);
  }

  async call(name: string, args: unknown, signal: AbortSignal): Promise<Outcome> {
    if (this.exposed.size === 0) this.specs();
    const target = this.exposed.get(name);
    if (!target) return fail(`Unknown tool: ${name}`);
    const input = args && typeof args === 'object' && !Array.isArray(args) ? { ...(args as Record<string, unknown>) } : {};
    const verdict = await this.opts.host.authorizeTool(this.opts.sessionId, target.canonical, input, signal);
    if (!verdict.allowed) return fail(`Permission denied: ${verdict.reason ?? 'denied'}`);
    if (signal.aborted) return fail('Cancelled before the tool ran.');
    const { connection } = target;
    const client = connection.client;
    const unavailable = `MCP server "${connection.id}" is not connected.`;
    if (connection.state !== 'ready' || !client) return fail(unavailable);
    try {
      const result = (await client.callTool({ name: target.tool, arguments: input }, undefined, {
        signal,
        timeout: this.opts.callTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS,
      })) as CallToolResult;
      return { output: capOutput(resultText(result)), isError: result.isError === true };
    } catch (err) {
      if (signal.aborted) return fail('Cancelled.');
      if (err instanceof McpError) return fail(capOutput(err.message));
      // Anything else is a transport failure; its message may carry URLs or response bodies.
      this.drop(connection, client);
      return fail(unavailable);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.release();
    for (const c of this.connections) this.dispose(c);
  }

  private async connect(connection: Connection): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    this.dispose(connection);
    try {
      const { config } = connection;
      const transport =
        config.type === 'http'
          ? new StreamableHTTPClientTransport(new URL(config.url), {
              requestInit: { headers: config.headers ?? {} },
            })
          : new TreeStdioTransport(config, this.opts.cwd);
      const client = new Client({ name: 'tillr', version: '0.1.0' });
      connection.client = client;
      connection.transport = transport;
      client.onclose = () => this.drop(connection, client);
      const timeout = this.opts.connectTimeoutMs ?? DEFAULT_MCP_CONNECT_TIMEOUT_MS;
      const tools = await Promise.race([
        this.handshake(client, transport, timeout),
        this.closedSignal.then(() => Promise.reject(new Error('closed'))),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error('timeout'));
          }, timeout);
        }),
      ]);
      if (this.closed) return this.dispose(connection);
      connection.tools = tools;
      connection.state = 'ready';
    } catch {
      // The error itself is never shown or logged: it can contain URLs, headers or environment values.
      connection.state = 'failed';
      connection.tools = [];
      this.dispose(connection);
      this.notify(connection.id, `${timedOut ? 'timed out while connecting' : 'failed to connect'}; its tools are unavailable.`);
    } finally {
      clearTimeout(timer);
      connection.pending = undefined;
    }
  }

  private async handshake(client: Client, transport: NonNullable<Connection['transport']>, timeout: number): Promise<Tool[]> {
    await client.connect(transport, { timeout });
    const tools: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await client.listTools(cursor ? { cursor } : undefined, { timeout });
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  /** A ready server went away: keep its tools (calls fail) and reconnect at the next turn. */
  private drop(connection: Connection, client: Client): void {
    if (!this.closed && connection.client === client && connection.state === 'ready') connection.state = 'down';
  }

  private dispose(connection: Connection): void {
    const { client, transport } = connection;
    connection.client = undefined;
    connection.transport = undefined;
    if (transport instanceof TreeStdioTransport) transport.kill(); // synchronous on POSIX
    void client?.close().catch(() => {});
  }

  /** Reported as a failed tool card: visible in every client without ending the turn or failing the session. */
  private notify(serverId: string, problem: string): void {
    if (this.closed) return;
    const id = `mcp-notice-${randomUUID()}`;
    this.notices.push(
      { type: 'tool_use', id, name: `mcp__${serverId}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64), input: {} },
      { type: 'tool_result', id, output: `MCP server "${serverId}" ${problem}`, isError: true },
    );
  }

  /** The canonical name when the model API accepts it, otherwise a sanitized one with a stable hash. */
  private exposedName(canonical: string): string {
    const known = this.names.get(canonical);
    if (known) return known;
    const used = new Set(this.names.values());
    let name = canonical;
    for (let salt = 0; !TOOL_NAME_RE.test(name) || used.has(name); salt++) {
      const hash = createHash('sha256').update(`${salt}:${canonical}`).digest('hex').slice(0, 8);
      name = `${canonical.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 55)}_${hash}`;
    }
    this.names.set(canonical, name);
    return name;
  }
}
