import type { ChildProcess } from 'node:child_process';
import { spawnCommand, type SpawnCommandFn } from '../platform/spawnCommand.js';
import path from 'node:path';
import readline from 'node:readline';
import type { AgentType, ImageAttachment, StreamEventPayload, SubagentInfo } from '@tillr/shared';
import type { AgentProcess, SpawnOptions } from './types.js';
import { AgySubagentTracker } from './agySubagentTracker.js';
import { toAcpMcpEntry } from '../managedMcp.js';
import { evaluate } from '../permissions/engine.js';
import { SessionGrants } from '../permissions/grants.js';
import { normalizeAcpCall } from '../permissions/normalizeAcp.js';
import { AGY_PRE_TOOL_DENY_PREFIX, TILLR_ANSWERED_PREFIX } from '../tillrMcp/questions.js';
import { killChild } from '../platform/shell.js';
import { BROWSER_TOOL_NAMES } from '../tillrMcp/browserTools.js';

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

function compact(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K` : String(n);
}

function stringifyOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((item) =>
        item && typeof item === 'object' && 'text' in item
          ? String((item as { text: unknown }).text)
          : JSON.stringify(item),
      )
      .join('\n');
  }
  return value == null ? '' : JSON.stringify(value);
}

function permissionReply(
  params: Record<string, unknown>,
  opts: SpawnOptions,
  home: string,
  grants: SessionGrants,
  processSessionId?: string,
  browserToolTitlePrefix?: string,
): { outcome: Record<string, unknown> } {
  const options = Array.isArray(params.options) ? params.options : [];
  const policy = opts.permissionPolicy;
  const requestSessionId = typeof params.sessionId === 'string' ? params.sessionId : processSessionId;
  let allow = true;
  let sessionGrantKey: string | undefined;
  if (policy && !isBrowserToolRequest(params.toolCall, opts, browserToolTitlePrefix)) {
    const effective = opts.permissionMode === 'plan' && policy.preset !== 'strict'
      ? { ...policy, preset: 'strict' as const }
      : policy;
    const decision = evaluate(
      effective,
      normalizeAcpCall(params.toolCall, opts.cwd, home),
      { workspace: opts.cwd, home, sessionId: requestSessionId },
      grants,
    );
    if (decision.effect === 'deny') allow = false;
    else if (decision.effect === 'ask') {
      // ACP has no approval UI yet; strict fails closed, while other presets temporarily auto-allow asks.
      allow = effective.preset !== 'strict';
      sessionGrantKey = decision.sessionGrantKey;
    }
  }

  const optionKind = (option: unknown) => option && typeof option === 'object'
    ? String((option as Record<string, unknown>).kind)
    : '';
  const selected = allow
    ? options.find((option) => optionKind(option) === 'allow_once') ??
      options.find((option) => optionKind(option).startsWith('allow'))
    : options.find((option) => optionKind(option) === 'reject_once') ??
      options.find((option) => optionKind(option).startsWith('reject'));
  if (selected && typeof (selected as Record<string, unknown>).optionId === 'string') {
    if (allow && sessionGrantKey && requestSessionId) grants.add(requestSessionId, sessionGrantKey);
    return {
      outcome: { outcome: 'selected', optionId: (selected as Record<string, unknown>).optionId },
    };
  }
  if (allow && !policy) {
    const reject = options.find((option) => optionKind(option).startsWith('reject')) as Record<string, unknown> | undefined;
    if (reject && typeof reject.optionId === 'string') {
      return { outcome: { outcome: 'selected', optionId: reject.optionId } };
    }
  }
  return { outcome: { outcome: 'cancelled' } };
}

/**
 * Exact match of a tillr browser tool in an engine whose approval title is the registered tool name
 * (no other server or builtin can produce it). Consent is enforced by the extension.
 */
function isBrowserToolRequest(toolCall: unknown, opts: SpawnOptions, prefix: string | undefined): boolean {
  if (!prefix || !opts.tillrMcp?.browserTools || opts.managedMcp?.tillr) return false;
  if (!toolCall || typeof toolCall !== 'object') return false;
  const { title, kind, rawInput } = toolCall as Record<string, unknown>;
  if (kind !== undefined || rawInput !== undefined) return false;
  return BROWSER_TOOL_NAMES.some((name) => title === `${prefix}${name}`);
}

const thoughtLevels = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
} as const;

/** Flattens ACP select options, unwrapping grouped `{ group, options: [...] }` entries. */
export function flattenAcpSelectOptions(options: readonly unknown[]): unknown[] {
  const flat: unknown[] = [];
  for (const item of options) {
    const grouped = (item as { options?: unknown } | null)?.options;
    if (Array.isArray(grouped)) flat.push(...grouped);
    else flat.push(item);
  }
  return flat;
}

function configOptionValues(configOptions: unknown, id: string): Set<string> {
  if (!Array.isArray(configOptions)) return new Set();
  const configOption = configOptions.find(
    (option) => option && typeof option === 'object' && (option as Record<string, unknown>).id === id,
  ) as Record<string, unknown> | undefined;
  if (!Array.isArray(configOption?.options)) return new Set();
  return new Set(
    flattenAcpSelectOptions(configOption.options).flatMap((option) => {
      if (typeof option === 'string') return [option];
      if (!option || typeof option !== 'object') return [];
      const value = (option as Record<string, unknown>).value;
      return typeof value === 'string' ? [value] : [];
    }),
  );
}

function availableModelIds(models: unknown): Set<string> {
  if (!models || typeof models !== 'object') return new Set();
  const availableModels = (models as Record<string, unknown>).availableModels;
  if (!Array.isArray(availableModels)) return new Set();
  return new Set(
    availableModels.flatMap((model) => {
      if (!model || typeof model !== 'object') return [];
      const modelId = (model as Record<string, unknown>).modelId;
      return typeof modelId === 'string' ? [modelId] : [];
    }),
  );
}

function availableModeIds(modes: unknown): Set<string> {
  const list = Array.isArray(modes)
    ? modes
    : modes && typeof modes === 'object'
      ? (modes as Record<string, unknown>).availableModes
      : undefined;
  if (!Array.isArray(list)) return new Set();
  return new Set(
    list.flatMap((mode) => {
      if (typeof mode === 'string') return [mode];
      if (!mode || typeof mode !== 'object') return [];
      const id = (mode as Record<string, unknown>).id;
      return typeof id === 'string' ? [id] : [];
    }),
  );
}

export interface AcpEngine {
  label: string;
  toolIdPrefix: string;
  applyEffort: boolean;
  /** No way to honour disableSkills / safe mode: say so in the chat. */
  cannotDisableSkills?: boolean;
  /** Config option id(s) carrying the thought level (default `thought_level`). First matching option wins. */
  effortConfigId?: string | readonly string[];
  /** Per-engine effort to option value map (default: agy thought levels). Arrays try candidates in order. */
  effortValues?: Partial<Record<string, string | readonly string[]>>;
  /** Value(s) of the `mode` config option that auto-approve everything, set when no permission policy is active. */
  autoModeValue?: string | readonly string[];
  /** Value(s) of a restrictive/plan mode set via `session/set_mode` (or `mode` config option) under plan/strict mode. */
  planModeValue?: string | readonly string[];
  /** Optional selector for the ACP `authenticate` handshake before `session/new` / `session/load`. */
  pickAuthMethod?: (methods: ReadonlyArray<{ id: string }>, env: NodeJS.ProcessEnv) => string | undefined;
  /** Set true to apply `opts.model` via `session/set_config_option` (`configId: 'model'`) when advertised in `configOptions`. */
  setModelViaConfigOption?: boolean;
  /** Set only when permission titles are the engine's own tool names; see `isBrowserToolRequest`. */
  browserToolTitlePrefix?: string;
  /** How to track subagent tool calls (`'agy'` uses transcript/SQLite tracking; default `'sync-tools'`). */
  subagentTracking?: 'agy' | 'sync-tools';
}

const SYNC_SUBAGENT_TOOL_NAMES = new Set(['Agent', 'Task', 'subagent', 'task', 'delegate_task']);
const KNOWN_AGENT_TYPES = new Set<string>([
  'agy', 'claude', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native',
]);

function syncSubagentDisplayName(name: string, input: unknown): string {
  if (input && typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    for (const key of ['description', 'Role', 'role', 'subagent_type', 'TypeName', 'name']) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) return val.trim().slice(0, 80);
    }
  }
  return name;
}

export function spawnAcpProcess(
  binary: string,
  opts: SpawnOptions,
  args: string[],
  getEnv: () => Record<string, string | undefined>,
  spawnChild: SpawnCommandFn = spawnCommand,
  engine: AcpEngine = {
    label: 'agy',
    toolIdPrefix: 'agy-acp-tool-',
    applyEffort: true,
    cannotDisableSkills: true,
    subagentTracking: 'agy',
  },
): AgentProcess {
  const events = new Set<(ev: StreamEventPayload) => void>();
  const exits = new Set<
    (code: number | null, signal: NodeJS.Signals | null, syntheticError?: boolean) => void
  >();
  const pending = new Map<number | string, PendingRequest>();
  const emittedTools = new Set<string>();
  const emittedToolResults = new Set<string>();
  const grants = new SessionGrants();
  let requestId = 0;
  let sessionId = opts.conversationId;
  let closed = false;
  let killed = false;
  let activeTurn = false;
  let sawError = false;
  let stderr = '';
  let exitNotified = false;

  const emit = (event: StreamEventPayload) => {
    if (event.type === 'error') sawError = true;
    for (const listener of events) listener(event);
  };
  const notifyExit = (code: number | null, signal: NodeJS.Signals | null, syntheticError = false) => {
    if (exitNotified) return;
    exitNotified = true;
    for (const listener of exits) listener(code, signal, syntheticError);
  };

  let child: ChildProcess;
  let home = opts.cwd;
  let spawnEnv: NodeJS.ProcessEnv = {};
  try {
    const baseEnv = getEnv();
    const env = opts.tillrMcp?.hookUrl
      ? {
          ...baseEnv,
          // Same session bearer token as MCP (matching claudeAdapter.ts); grants no extra privilege.
          TILLR_HOOK_URL: opts.tillrMcp.hookUrl,
          TILLR_HOOK_TOKEN: opts.tillrMcp.token,
        }
      : baseEnv;
    spawnEnv = env;
    home = env.HOME ?? process.env.HOME ?? opts.cwd;
    child = spawnChild(binary, args, { cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'], env });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    queueMicrotask(() => {
      emit({ type: 'error', message: `Failed to start ${engine.label} ACP: ${message}` });
      notifyExit(null, null, true);
    });
    return {
      sendUserMessage() {},
      cancel() {},
      kill() {},
      onEvent(listener) { events.add(listener); },
      onExit(listener) { exits.add(listener); },
    };
  }

  const childStdin = child.stdin!;
  const childStdout = child.stdout!;
  const childStderr = child.stderr!;

  const subagentMode = engine.subagentTracking ?? 'sync-tools';
  const agySubagents = subagentMode === 'agy'
    ? new AgySubagentTracker(
        (subagents) => emit({ type: 'subagents_updated', subagents }),
        {
          brainDir: path.join(home, '.gemini', 'antigravity-cli', 'brain'),
          summariesDbPath: path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'),
        },
      )
    : null;
  const syncEngineLabel = engine.label.toLowerCase();
  const syncEngineType = KNOWN_AGENT_TYPES.has(syncEngineLabel) ? (syncEngineLabel as AgentType) : undefined;
  let syncSubagents: SubagentInfo[] = [];
  const emitSyncSubagents = () => {
    emit({ type: 'subagents_updated', subagents: syncSubagents.map((s) => ({ ...s })) });
  };
  const startSubagentTurn = () => {
    if (agySubagents) {
      agySubagents.startTurn();
    } else {
      const kept = syncSubagents.filter((s) => s.status === 'running');
      if (kept.length !== syncSubagents.length) {
        syncSubagents = kept;
        emitSyncSubagents();
      }
    }
  };
  const finishSubagentTurn = () => {
    if (agySubagents) {
      agySubagents.onTurnComplete();
    } else {
      let changed = false;
      const endedAt = new Date().toISOString();
      for (const s of syncSubagents) {
        if (s.status === 'running') {
          s.status = 'done';
          s.endedAt = endedAt;
          changed = true;
        }
      }
      if (changed) emitSyncSubagents();
    }
  };
  const clearSubagents = () => {
    if (agySubagents) {
      agySubagents.clear();
    } else if (syncSubagents.length > 0) {
      syncSubagents = [];
      emitSyncSubagents();
    }
  };
  const write = (message: RpcMessage) => {
    if (closed || killed || childStdin.destroyed || childStdin.writableEnded) return;
    childStdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const request = (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (closed || killed || childStdin.destroyed || childStdin.writableEnded) {
      return Promise.reject(new Error(`${engine.label} ACP process is not available`));
    }
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      write({ id, method, params });
    });
  };

  const respond = (message: RpcMessage, result: unknown) => {
    if (message.id !== undefined) write({ id: message.id, result: result as Record<string, unknown> });
  };
  const rejectPending = (error: Error) => {
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  };

  const handleToolUpdate = (update: Record<string, unknown>) => {
    const id = String(update.toolCallId ?? update.id ?? `${engine.toolIdPrefix}${Date.now()}`);
    const name = String(update.name ?? update.title ?? 'tool');
    const input = update.args ?? update.rawInput ?? {};
    if (!emittedTools.has(id)) {
      emittedTools.add(id);
      emit({ type: 'tool_use', id, name, input });
      if (agySubagents) {
        agySubagents.onToolUse(id, name, input);
      } else if (SYNC_SUBAGENT_TOOL_NAMES.has(name)) {
        syncSubagents.push({
          id,
          toolUseId: id,
          name: syncSubagentDisplayName(name, input),
          status: 'running',
          kind: 'subagent',
          ...(syncEngineType ? { engine: syncEngineType } : {}),
          startedAt: new Date().toISOString(),
        });
        emitSyncSubagents();
      }
    }

    const status = String(update.status ?? '').toLowerCase();
    if (!['completed', 'failed', 'error', 'cancelled'].includes(status) || emittedToolResults.has(id)) return;
    emittedToolResults.add(id);
    const isError = status === 'failed' || status === 'error' || status === 'cancelled';
    const rawText = stringifyOutput(update.rawOutput ?? update.output ?? update.result ?? update.content ?? '');
    if (
      (name === 'ask_question' || name === 'ask_user_question') &&
      isError &&
      (rawText.startsWith(AGY_PRE_TOOL_DENY_PREFIX + TILLR_ANSWERED_PREFIX) ||
        rawText.startsWith(TILLR_ANSWERED_PREFIX))
    ) {
      const cleaned = rawText.startsWith(AGY_PRE_TOOL_DENY_PREFIX)
        ? rawText.slice(AGY_PRE_TOOL_DENY_PREFIX.length)
        : rawText;
      emit({ type: 'tool_result', id, output: cleaned });
      agySubagents?.onToolResult(id, cleaned, false);
      return;
    }
    emit({ type: 'tool_result', id, output: rawText, ...(isError ? { isError: true } : {}) });
    if (agySubagents) {
      agySubagents.onToolResult(id, rawText, isError);
    } else {
      const entry = syncSubagents.find((s) => s.toolUseId === id && s.status === 'running');
      if (entry) {
        entry.status = isError ? 'error' : 'done';
        entry.endedAt = new Date().toISOString();
        if (isError) entry.error = rawText.trim().slice(0, 120) || 'Failed';
        emitSyncSubagents();
      }
    }
  };

  const handleMessage = (message: RpcMessage) => {
    if (message.method === 'session/request_permission') {
      respond(message, permissionReply(message.params ?? {}, opts, home, grants, sessionId, engine.browserToolTitlePrefix));
      return;
    }
    if (message.method === 'session/update') {
      if (!activeTurn) return;
      const update = message.params?.update;
      if (!update || typeof update !== 'object') return;
      const item = update as Record<string, unknown>;
      switch (item.sessionUpdate) {
        case 'agent_message_chunk': {
          const content = item.content;
          if (content && typeof content === 'object' && (content as Record<string, unknown>).type === 'text') {
            const text = (content as Record<string, unknown>).text;
            if (typeof text === 'string' && text) emit({ type: 'text_delta', text });
          }
          break;
        }
        case 'agent_thought_chunk': {
          const content = item.content;
          if (content && typeof content === 'object') {
            const text = (content as Record<string, unknown>).text;
            if (typeof text === 'string' && text) emit({ type: 'thinking_delta', text });
          }
          break;
        }
        case 'tool_call':
        case 'tool_call_update':
          handleToolUpdate(item);
          break;
        default:
          break;
      }
      return;
    }
    if (message.id !== undefined) {
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id);
      if (message.error) item.reject(new Error(message.error.message ?? 'ACP request failed'));
      else item.resolve(message.result);
    }
  };

  const lineReader = readline.createInterface({ input: childStdout });
  lineReader.on('line', (line) => {
    try {
      const parsed = JSON.parse(line) as RpcMessage;
      if (parsed && typeof parsed === 'object') handleMessage(parsed);
    } catch {
      // Ignore non-JSON stdout noise; ACP uses newline-delimited JSON-RPC.
    }
  });
  childStdin.on('error', () => {
    // The close handler reports process failures without an unhandled EPIPE.
  });
  childStderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-2048);
  });
  child.on('error', (error) => {
    if (!killed) emit({ type: 'error', message: `Failed to start ${engine.label} ACP: ${error.message}` });
  });
  child.on('close', (code, signal) => {
    closed = true;
    lineReader.close();
    clearSubagents();
    rejectPending(new Error(`${engine.label} ACP process exited`));
    let syntheticError = false;
    if (!killed && code !== null && code !== 0 && !sawError) {
      syntheticError = true;
      emit({ type: 'error', message: stderr.trim() || `${engine.label} ACP exited with code ${code}` });
    }
    notifyExit(code, signal, syntheticError);
  });

  const mcpServers = [
    ...Object.entries(opts.safeMode ? {} : opts.managedMcp ?? {}).map(([id, server]) => toAcpMcpEntry(id, server)),
    ...(opts.tillrMcp
      ? [
          {
            type: 'http',
            name: 'tillr',
            url: opts.tillrMcp.url,
            headers: [{ name: 'Authorization', value: `Bearer ${opts.tillrMcp.token}` }],
          },
        ]
      : []),
  ];

  const startup = (async () => {
    const init = (await request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })) as { authMethods?: unknown } | undefined;
    if (engine.pickAuthMethod && Array.isArray(init?.authMethods)) {
      const methods = init.authMethods.filter(
        (m): m is { id: string } => Boolean(m) && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string',
      );
      if (methods.length > 0) {
        const methodId = engine.pickAuthMethod(methods, spawnEnv);
        if (methodId) await request('authenticate', { methodId });
      }
    }
    const params = opts.conversationId
      ? { sessionId: opts.conversationId, cwd: opts.cwd, mcpServers }
      : { cwd: opts.cwd, mcpServers };
    const result = await request(opts.conversationId ? 'session/load' : 'session/new', params) as {
      sessionId?: string;
      configOptions?: unknown;
      models?: unknown;
      modes?: unknown;
      availableModes?: unknown;
    };
    sessionId = result?.sessionId ?? opts.conversationId;
    if (!sessionId) throw new Error(`${engine.label} ACP did not return a session id`);
    agySubagents?.setSessionId(sessionId);
    emit({ type: 'session_started', sessionId, conversationId: sessionId });

    // ACP has no model/effort CLI flags in current `agy acp --help`; apply advertised session options instead.
    let configOptions = result.configOptions;
    const modelOptions = configOptionValues(configOptions, 'model');
    const models = availableModelIds(result.models);
    if (opts.model && (modelOptions.has(opts.model) || models.has(opts.model))) {
      const modelResult = (
        engine.setModelViaConfigOption && modelOptions.has(opts.model)
          ? await request('session/set_config_option', { sessionId, configId: 'model', value: opts.model })
          : await request('session/set_model', { sessionId, modelId: opts.model })
      ) as { configOptions?: unknown } | undefined;
      if (Array.isArray(modelResult?.configOptions)) {
        configOptions = modelResult.configOptions;
      }
    }
    if (opts.effort && engine.applyEffort) {
      const configIds = typeof engine.effortConfigId === 'string'
        ? [engine.effortConfigId]
        : (engine.effortConfigId ?? ['thought_level']);
      const rawValue = (engine.effortValues ?? thoughtLevels)[opts.effort];
      const candidates = typeof rawValue === 'string' ? [rawValue] : (rawValue ?? []);
      outer: for (const thoughtLevel of candidates) {
        for (const id of configIds) {
          if (configOptionValues(configOptions, id).has(thoughtLevel)) {
            const effortResult = (await request('session/set_config_option', {
              sessionId,
              configId: id,
              value: thoughtLevel,
            })) as { configOptions?: unknown } | undefined;
            if (Array.isArray(effortResult?.configOptions)) {
              configOptions = effortResult.configOptions;
            }
            break outer;
          }
        }
      }
    }
    const isPlanMode = opts.permissionMode === 'plan' || opts.permissionPolicy?.preset === 'strict';
    if (engine.planModeValue && isPlanMode) {
      const modeCandidates = typeof engine.planModeValue === 'string' ? [engine.planModeValue] : engine.planModeValue;
      const advertisedModes = availableModeIds(result.modes ?? result.availableModes);
      const matchedAvailableMode = modeCandidates.find((value) => advertisedModes.has(value));
      if (matchedAvailableMode) {
        await request('session/set_mode', { sessionId, modeId: matchedAvailableMode });
      } else {
        const modeOptions = configOptionValues(configOptions, 'mode');
        const matchedOption = modeCandidates.find((value) => modeOptions.has(value));
        if (matchedOption) {
          await request('session/set_config_option', {
            sessionId,
            configId: 'mode',
            value: matchedOption,
          });
        }
      }
    } else if (engine.autoModeValue && !opts.permissionPolicy) {
      const modeCandidates = typeof engine.autoModeValue === 'string' ? [engine.autoModeValue] : engine.autoModeValue;
      const modeOptions = configOptionValues(configOptions, 'mode');
      const matchedMode = modeCandidates.find((value) => modeOptions.has(value));
      if (matchedMode) {
        await request('session/set_config_option', {
          sessionId,
          configId: 'mode',
          value: matchedMode,
        });
      }
    }
  })();

  let skillsNoticeSent = false;
  let promptQueue = Promise.resolve();
  const runPrompt = async (text: string, images?: ImageAttachment[]) => {
    if (killed || closed) return;
    await startup;
    if (killed || closed || !sessionId) return;
    activeTurn = true;
    emittedTools.clear();
    emittedToolResults.clear();
    startSubagentTurn();
    emit({ type: 'status_change', status: 'running' });
    if (engine.cannotDisableSkills && !skillsNoticeSent && (opts.disableSkills || opts.safeMode)) {
      skillsNoticeSent = true;
      // A tool card, like the MCP notices: visible in every client without failing the turn.
      const id = `skills-notice-${crypto.randomUUID()}`;
      emit({ type: 'tool_use', id, name: 'skills', input: {} });
      emit({
        type: 'tool_result',
        id,
        output: `Skills stay enabled: ${engine.label} over ACP has no way to turn them off.`,
      });
    }
    const prompt = [...(images ?? []).map((image) => ({
      type: 'image',
      data: image.dataBase64,
      mimeType: image.mimeType || 'image/jpeg',
    })), ...(text ? [{ type: 'text', text }] : [])];
    try {
      const result = await request('session/prompt', { sessionId, prompt }) as {
        usage?: Record<string, unknown>;
      };
      if (!killed && !closed) {
        finishSubagentTurn();
        const usage = result?.usage ?? {};
        const input = (Number(usage.inputTokens) || 0) + (Number(usage.cachedReadTokens) || 0);
        const output = Number(usage.outputTokens) || 0;
        emit({
          type: 'turn_complete',
          conversationId: sessionId,
          costUsd: undefined,
          ...(input + output > 0 ? { usage: `${compact(input)} in | ${compact(output)} out` } : {}),
        });
      }
    } catch (error) {
      if (!killed && !closed) {
        finishSubagentTurn();
        emit({ type: 'error', message: error instanceof Error ? error.message : String(error) });
        emit({ type: 'turn_complete', conversationId: sessionId, costUsd: undefined });
      }
    } finally {
      activeTurn = false;
    }
  };

  void startup.catch((error) => {
    if (!killed && !closed) {
      emit({ type: 'error', message: error instanceof Error ? error.message : String(error) });
      try {
        killChild(child, 'SIGTERM');
      } catch {
        // The child may already have exited.
      }
    }
  });

  return {
    sendUserMessage(text, images) {
      promptQueue = promptQueue.then(() => runPrompt(text, images)).catch(() => {});
    },
    cancel() {
      clearSubagents();
      if (!closed && sessionId && activeTurn) {
        write({ method: 'session/cancel', params: { sessionId } });
      }
    },
    kill() {
      clearSubagents();
      if (closed || killed) return;
      killed = true;
      rejectPending(new Error(`${engine.label} ACP process was killed`));
      try {
        killChild(child, 'SIGTERM');
      } catch {
        // The child may already have exited.
      }
    },
    onEvent(listener) { events.add(listener); },
    onExit(listener) { exits.add(listener); },
  };
}
