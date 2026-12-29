import type { NativeBillingMode } from '@tillr/shared';
import type { AgentAdapter, AgentProcess, SpawnOptions } from '../adapters/types.js';
import type { DaemonConfig } from '../config.js';
import type { TillrMcpHost } from '../tillrMcp/host.js';
import type { HarnessEventLog } from '../harnessLog.js';
import type { ModelProvider } from './modelProvider.js';
import { tillrEnv } from '../legacy.js';
import { historyFromLog } from './historyFromLog.js';
import { McpClientManager, type McpTimeouts } from './mcpClients.js';
import { NativeAgentProcess, tillrToolExecutor } from './nativeProcess.js';
import { compositeToolExecutor, fsShellToolExecutor } from './permissionGate.js';
import { OpenAICompatProvider } from './openaiCompatProvider.js';
import { skillToolExecutor } from './skillTool.js';

export const DEFAULT_API_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_LOCAL_BASE_URL = 'http://localhost:11434/v1';
export const DEFAULT_API_MODEL = 'gpt-4o';
export const DEFAULT_LOCAL_MODEL = 'qwen2.5-coder';

export class NativeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NativeConfigError';
  }
}

export interface ResolvedNativeConfig {
  billingMode: NativeBillingMode;
  baseUrl: string;
  model: string;
  /** Present only in `api-key` mode. Never log or serialize this. */
  apiKey?: string;
}

type NativeSource = Pick<DaemonConfig, 'native' | 'providerKeys'>;

/**
 * Resolves provider settings for one session. `api-key` needs a key from config (`providerKeys.native`)
 * or the environment (TILLR_NATIVE_API_KEY, then OPENAI_API_KEY); `local` never sends a key.
 * CLI OAuth credentials are deliberately never read.
 */
export function resolveNativeConfig(
  source: NativeSource,
  requestedMode?: NativeBillingMode,
  requestedModel?: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedNativeConfig {
  const cfg = source.native ?? {};
  const billingMode: NativeBillingMode = requestedMode ?? cfg.billingMode ?? 'api-key';
  if (billingMode === 'local') {
    return {
      billingMode,
      baseUrl: cfg.localBaseUrl ?? DEFAULT_LOCAL_BASE_URL,
      model: requestedModel ?? cfg.localModel ?? DEFAULT_LOCAL_MODEL,
    };
  }
  const apiKey =
    source.providerKeys?.native?.trim() ||
    tillrEnv('NATIVE_API_KEY', env)?.trim() ||
    env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new NativeConfigError(
      'Native agent (api-key mode) has no API key. Set one in Settings, or export TILLR_NATIVE_API_KEY (or OPENAI_API_KEY); alternatively use local billing mode.',
    );
  }
  return {
    billingMode,
    baseUrl: cfg.baseUrl ?? DEFAULT_API_BASE_URL,
    model: requestedModel ?? cfg.model ?? DEFAULT_API_MODEL,
    apiKey,
  };
}

export const NATIVE_SYSTEM_PROMPT =
  'You are a coding agent running inside tillr. Use the provided helm tools to inspect and change the workspace, and keep answers concise. When you need to ask clarifying or multiple-choice questions, use ask_user (single question or questions[] batch, with options and multiSelect) instead of plain-text lists.';

export type NativeProviderFactory = (resolved: ResolvedNativeConfig) => ModelProvider;

const defaultProviderFactory: NativeProviderFactory = (r) =>
  new OpenAICompatProvider({
    id: r.billingMode === 'local' ? 'native-local' : 'native-api',
    baseUrl: r.baseUrl,
    apiKey: r.apiKey,
  });

export class NativeAdapter implements AgentAdapter {
  readonly agent = 'native' as const;

  constructor(
    private readonly getConfig: () => NativeSource,
    private readonly getHost: () => TillrMcpHost | undefined,
    private readonly providerFactory: NativeProviderFactory = defaultProviderFactory,
    private readonly getHarnessLog: () => Pick<HarnessEventLog, 'read'> | undefined = () => undefined,
    private readonly mcpTimeouts: McpTimeouts = {},
    private readonly homeDir?: string,
  ) {}

  buildArgs(_opts: SpawnOptions): string[] {
    return [];
  }

  /** Model a chat with none selected runs on. Needs no API key, unlike resolveNativeConfig. */
  defaultModel(billingMode?: NativeBillingMode): string {
    const cfg = this.getConfig().native ?? {};
    return (billingMode ?? cfg.billingMode ?? 'api-key') === 'local'
      ? (cfg.localModel ?? DEFAULT_LOCAL_MODEL)
      : (cfg.model ?? DEFAULT_API_MODEL);
  }

  /** Models offered for the native agent: provider listing when available, else the configured one. */
  async listModels(billingMode?: NativeBillingMode): Promise<string[]> {
    let resolved: ResolvedNativeConfig;
    try {
      resolved = resolveNativeConfig(this.getConfig(), billingMode);
    } catch {
      const cfg = this.getConfig().native;
      return [cfg?.model ?? DEFAULT_API_MODEL];
    }
    try {
      const listed = await this.providerFactory(resolved).listModels?.();
      if (listed && listed.length > 0) return listed;
    } catch {
      // Fall through to the configured model.
    }
    return [resolved.model];
  }

  spawn(opts: SpawnOptions): AgentProcess {
    const resolved = resolveNativeConfig(this.getConfig(), opts.billingMode, opts.model);
    const host = this.getHost();
    const sessionId = opts.tillrMcp?.sessionId;
    // Native has no server-side conversation: mint an id so the event log is keyed and resumable.
    const conversationId = opts.conversationId ?? crypto.randomUUID();
    const log = this.getHarnessLog();
    const historyId = opts.historyConversationId ?? opts.conversationId;
    const provider = this.providerFactory(resolved);
    const servers = opts.safeMode ? {} : (opts.managedMcp ?? {});
    const mcp =
      host && sessionId && Object.keys(servers).length > 0
        ? new McpClientManager({ servers, cwd: opts.cwd, host, sessionId, ...this.mcpTimeouts })
        : undefined;
    const skills =
      host && sessionId && !opts.disableSkills && !opts.safeMode
        ? skillToolExecutor(host, sessionId, this.homeDir, [
            ...(opts.disabledSkills ?? []),
            ...(opts.chatDisabledSkillIds ?? []),
          ])
        : undefined;
    return new NativeAgentProcess({
      conversationId,
      ...(mcp ? { mcp } : {}),
      ...(log && historyId
        ? { loadHistory: async () => historyFromLog(await log.read('native', historyId, { hydrateImages: false })) }
        : {}),
      provider,
      model: resolved.model,
      systemPrompt: NATIVE_SYSTEM_PROMPT,
      ...(host && sessionId
        ? {
            tools: compositeToolExecutor(
              tillrToolExecutor(host, sessionId),
              fsShellToolExecutor(host, sessionId, opts.cwd),
              ...(mcp ? [mcp] : []),
              ...(skills ? [skills] : []),
            ),
          }
        : {}),
    });
  }
}
