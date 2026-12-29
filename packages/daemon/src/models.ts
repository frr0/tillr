import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import type { AgentType, EffortLevel, ModelOption, ModelsResponse, NativeBillingMode } from '@tillr/shared';
import { claudeDefaultModel } from './modelReset.js';
import { NdjsonLineSplitter } from './adapters/ndjsonLineSplitter.js';
import { resolveCopilotBinary } from './adapters/copilotAdapter.js';
import { pickGrokAuthMethod, resolveGrokBinary } from './adapters/grokAdapter.js';
import { resolveKimiBinary } from './adapters/kimiAdapter.js';
import { resolveMistralBinary } from './adapters/mistralAdapter.js';
import { OPENCODE_FALLBACK_MODEL, resolveOpencodeBinary } from './adapters/opencodeAdapter.js';

const execFileAsync = promisify(execFile);

export class ModelsUnavailableError extends Error {
  constructor(agent: AgentType, reason: string) {
    super(`Could not list ${agent} models: ${reason}`);
    this.name = 'ModelsUnavailableError';
  }
}

const EFFORT_ORDER: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Parses the tab-separated `<id>\t<label>` lines printed by `agy models`.
 * agy lists one entry per effort (`gemini-helium-low`, `gemini-helium-high`, ...): these are
 * merged into one model, since `--model gemini-helium --effort low` selects the same thing
 * and a suffixed id conflicts with any other `--effort`.
 */
export function parseAgyModels(output: string): ModelOption[] {
  const models = new Map<string, ModelOption & { efforts: EffortLevel[] }>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^([a-z0-9][\w.-]*)\t+(.+)$/i.exec(line.trim());
    if (!match) continue;
    const [, id, label] = match;
    const variant = /^(.+)-(low|medium|high|xhigh|max)$/i.exec(id);
    const value = variant ? variant[1] : id;
    let model = models.get(value);
    if (!model) {
      model = {
        value,
        label: variant ? label.replace(/\s*\((?:low|medium|high|xhigh|max)\)\s*$/i, '').trim() : label.trim(),
        group: value.startsWith('claude-') ? 'Claude' : 'Gemini',
        efforts: [],
      };
      models.set(value, model);
    }
    if (variant) model.efforts.push(variant[2].toLowerCase() as EffortLevel);
  }
  for (const model of models.values()) {
    model.efforts = EFFORT_ORDER.filter((level) => model.efforts.includes(level));
  }
  return [...models.values()];
}

const OPENCODE_GROUPS: Record<string, string> = {
  'opencode/': 'OpenCode free',
  'github-copilot/': 'GitHub Copilot',
};

function opencodeLabel(id: string): string {
  return id
    .replace(/-free$/, '')
    .split('-')
    .map((w) => (/^v\d/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

/**
 * Parses `opencode models` (one `provider/model` per line). Only the free `opencode/` models and
 * the GitHub Copilot ones are offered: other providers (e.g. cloudflare-ai-gateway) bill per token.
 */
export function parseOpencodeModels(output: string): ModelOption[] {
  const models: ModelOption[] = [];
  for (const line of output.split(/\r?\n/)) {
    const value = line.trim();
    const prefix = Object.keys(OPENCODE_GROUPS).find((p) => value.startsWith(p));
    if (!prefix || value.length === prefix.length || /\s/.test(value)) continue;
    models.push({
      value,
      label: value === 'github-copilot/auto' ? 'Auto (GitHub Copilot)' : opencodeLabel(value.slice(prefix.length)),
      group: OPENCODE_GROUPS[prefix],
      efforts: [],
    });
  }
  return models;
}

/** Model of a new opencode session that has none selected; always a free one. */
export function pickOpencodeDefaultModel(models: ModelOption[]): string {
  if (models.some((m) => m.value === OPENCODE_FALLBACK_MODEL)) return OPENCODE_FALLBACK_MODEL;
  const own = models.filter((m) => m.value.startsWith('opencode/'));
  return (own.find((m) => m.value.endsWith('-free')) ?? own[0])?.value ?? OPENCODE_FALLBACK_MODEL;
}

export function opencodeDefaultInfo(models: ModelOption[]): NonNullable<ModelsResponse['defaultModel']> {
  const id = pickOpencodeDefaultModel(models);
  const label = models.find((m) => m.value === id)?.label ?? opencodeLabel(id.replace(/^[^/]+\//, '').trim());
  return { description: `Currently ${label}` };
}

export const CODEX_CURATED_MODELS: ModelOption[] = [
  {
    value: 'gpt-5.3-codex',
    label: 'GPT-5.3 Codex',
    group: 'Codex',
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    value: 'gpt-5.2-codex',
    label: 'GPT-5.2 Codex',
    group: 'Codex',
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    value: 'gpt-5.4',
    label: 'GPT-5.4',
    group: 'OpenAI',
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    value: 'o4-mini',
    label: 'o4-mini',
    group: 'Reasoning',
    efforts: ['low', 'medium', 'high'],
  },
  {
    value: 'o3',
    label: 'o3',
    group: 'Reasoning',
    efforts: ['low', 'medium', 'high'],
  },
];

/** Maps `session/new` `models.availableModels` to options, deduped by modelId. */
export function parseCopilotModels(result: unknown): ModelOption[] {
  const available = (result as { models?: { availableModels?: unknown } } | null)?.models?.availableModels;
  if (!Array.isArray(available)) return [];
  const seen = new Set<string>();
  const models: ModelOption[] = [];
  for (const m of available) {
    const id = (m as { modelId?: unknown })?.modelId;
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    const name = (m as { name?: unknown }).name;
    const description = (m as { description?: unknown }).description;
    models.push({
      value: id,
      label: typeof name === 'string' && name ? name : id,
      ...(typeof description === 'string' && description ? { description } : {}),
      group: 'Copilot',
    });
  }
  return models;
}

type AcpAuthPicker = (methods: ReadonlyArray<{ id: string }>, env: NodeJS.ProcessEnv) => string | undefined;

/** Lists models via an ACP server (initialize + optional authenticate + session/new); rejects on any failure. */
function fetchAcpModels(
  agent: 'copilot' | 'kimi' | 'grok' | 'mistral',
  binary: string,
  args: string[],
  parse: (result: unknown) => ModelOption[],
  getEnv: EnvForAgent,
  spawnChild: typeof spawn,
  timeoutMs: number,
  pickAuthMethod?: AcpAuthPicker,
): Promise<ModelsResponse> {
  return new Promise((resolve, reject) => {
    const env = getEnv(agent);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnChild(binary, args, {
        cwd: os.tmpdir(),
        stdio: ['pipe', 'pipe', 'ignore'],
        env,
      });
    } catch (err) {
      reject(err);
      return;
    }
    const splitter = new NdjsonLineSplitter();
    let done = false;
    // Failures reject so ModelService does not cache a fallback for 10 minutes (e.g. before login).
    const finish = (models: ModelOption[] | Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited.
      }
      if (models instanceof Error) reject(models);
      else if (models.length) resolve({ agent, models });
      else reject(new Error(`${agent} returned no models`));
    };
    const timer = setTimeout(() => finish(new Error('timed out')), timeoutMs);
    const send = (id: number, method: string, params: Record<string, unknown>) =>
      child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');

    child.on('error', (err) => finish(err));
    child.on('close', () => finish(new Error(`${agent} exited before listing models`)));
    child.stdin?.on('error', () => {
      // The close handler reports the failure.
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      for (const line of splitter.push(chunk)) {
        let msg: { id?: number; result?: unknown; error?: unknown };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.error) finish(new Error(`${agent} ACP error (not signed in?)`));
        else if (msg.id === 1) {
          const rawMethods = (msg.result as { authMethods?: unknown } | null)?.authMethods;
          const methods = Array.isArray(rawMethods)
            ? rawMethods.filter(
                (m): m is { id: string } =>
                  Boolean(m) && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string',
              )
            : [];
          const methodId = pickAuthMethod && methods.length > 0 ? pickAuthMethod(methods, env) : undefined;
          if (methodId) send(3, 'authenticate', { methodId });
          else send(2, 'session/new', { cwd: os.tmpdir(), mcpServers: [] });
        } else if (msg.id === 3) {
          send(2, 'session/new', { cwd: os.tmpdir(), mcpServers: [] });
        } else if (msg.id === 2) finish(parse(msg.result));
      }
    });
    send(1, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });
  });
}

/** Lists models via `copilot --acp` (initialize + session/new); rejects on any failure. */
export function fetchCopilotModels(
  getEnv: EnvForAgent = defaultEnvForAgent,
  spawnChild: typeof spawn = spawn,
  timeoutMs = 15_000,
): Promise<ModelsResponse> {
  return fetchAcpModels('copilot', resolveCopilotBinary(), ['--acp'], parseCopilotModels, getEnv, spawnChild, timeoutMs);
}

function mapModelConfigOptions(
  options: readonly unknown[],
  group: string,
  efforts?: readonly EffortLevel[],
): ModelOption[] {
  const seen = new Set<string>();
  const models: ModelOption[] = [];
  for (const o of options) {
    const value = (o as { value?: unknown })?.value;
    if (typeof value !== 'string' || !value || seen.has(value)) continue;
    seen.add(value);
    const name = (o as { name?: unknown }).name;
    const description = (o as { description?: unknown }).description;
    models.push({
      value,
      label: typeof name === 'string' && name ? name : value,
      ...(typeof description === 'string' && description ? { description } : {}),
      group,
      ...(efforts ? { efforts: [...efforts] } : {}),
    });
  }
  return models;
}

/** Maps the `model` config option of `session/new` (falling back to `models.availableModels`). */
export function parseKimiModels(result: unknown): ModelOption[] {
  const configOptions = (result as { configOptions?: unknown } | null)?.configOptions;
  const modelOption = Array.isArray(configOptions)
    ? (configOptions.find((o) => (o as { id?: unknown })?.id === 'model') as { options?: unknown } | undefined)
    : undefined;
  if (!Array.isArray(modelOption?.options)) return parseCopilotModels(result).map((m) => ({ ...m, group: 'Kimi' }));
  return mapModelConfigOptions(modelOption.options, 'Kimi', ['low', 'high', 'max']);
}

/** Lists models via `kimi acp` (initialize + session/new); rejects on any failure. */
export function fetchKimiModels(
  getEnv: EnvForAgent = defaultEnvForAgent,
  spawnChild: typeof spawn = spawn,
  timeoutMs = 15_000,
): Promise<ModelsResponse> {
  return fetchAcpModels('kimi', resolveKimiBinary(), ['acp'], parseKimiModels, getEnv, spawnChild, timeoutMs);
}

const GROK_EFFORT_IDS = ['reasoning_effort', 'effort', 'thinking', 'thought_level'] as const;
const MISTRAL_EFFORT_IDS = ['thinking', 'thought_level', 'reasoning_effort', 'effort'] as const;

export const MISTRAL_FALLBACK_MODELS: ModelOption[] = [
  { value: 'devstral-2', label: 'Devstral 2', group: 'Mistral', efforts: ['low', 'medium', 'high'] },
];

function flattenSelectOptions(options: readonly unknown[]): unknown[] {
  const flat: unknown[] = [];
  for (const item of options) {
    const grouped = (item as { options?: unknown } | null)?.options;
    if (Array.isArray(grouped)) flat.push(...grouped);
    else flat.push(item);
  }
  return flat;
}

function parseAcpConfigEfforts(
  optionsList: readonly unknown[],
  effortIds: readonly string[],
): EffortLevel[] | undefined {
  const effortOption = optionsList.find((o) => effortIds.includes((o as { id?: string })?.id ?? '')) as
    | { options?: unknown }
    | undefined;
  if (!Array.isArray(effortOption?.options)) return undefined;
  const parsed = flattenSelectOptions(effortOption.options)
    .map((o) => (typeof o === 'string' ? o : (o as { value?: unknown })?.value))
    .filter((v): v is EffortLevel => typeof v === 'string' && EFFORT_ORDER.includes(v as EffortLevel));
  return parsed.length ? [...new Set(parsed)] : undefined;
}

/** Maps the `model` and effort config options of `session/new` (falling back to `models.availableModels`). */
function parseAcpConfigModels(
  result: unknown,
  group: string,
  effortIds: readonly string[],
): ModelOption[] {
  const configOptions = (result as { configOptions?: unknown } | null)?.configOptions;
  const optionsList = Array.isArray(configOptions) ? configOptions : [];
  const efforts = parseAcpConfigEfforts(optionsList, effortIds);
  const modelOption = optionsList.find((o) => (o as { id?: unknown })?.id === 'model') as
    | { options?: unknown }
    | undefined;
  if (!Array.isArray(modelOption?.options)) {
    return parseCopilotModels(result).map((m) => ({
      ...m,
      group,
      ...(efforts ? { efforts } : {}),
    }));
  }
  return mapModelConfigOptions(flattenSelectOptions(modelOption.options), group, efforts);
}

/** Maps the `model` and effort config options of `session/new` (falling back to `models.availableModels`). */
export function parseGrokModels(result: unknown): ModelOption[] {
  return parseAcpConfigModels(result, 'Grok', GROK_EFFORT_IDS);
}

/** Lists models via `grok agent stdio` (initialize + optional authenticate + session/new); rejects on any failure. */
export function fetchGrokModels(
  getEnv: EnvForAgent = defaultEnvForAgent,
  spawnChild: typeof spawn = spawn,
  timeoutMs = 15_000,
): Promise<ModelsResponse> {
  return fetchAcpModels(
    'grok',
    resolveGrokBinary(getEnv('grok')),
    ['agent', 'stdio'],
    parseGrokModels,
    getEnv,
    spawnChild,
    timeoutMs,
    pickGrokAuthMethod,
  );
}

/** Maps Mistral Vibe ACP `configOptions` (`model` + `thinking` levels), falling back to `models.availableModels`. */
export function parseMistralModels(result: unknown): ModelOption[] {
  return parseAcpConfigModels(result, 'Mistral', MISTRAL_EFFORT_IDS);
}

/** Lists models via `vibe-acp` (initialize + session/new); rejects on any failure. */
export function fetchMistralModels(
  getEnv: EnvForAgent = defaultEnvForAgent,
  spawnChild: typeof spawn = spawn,
  timeoutMs = 15_000,
): Promise<ModelsResponse> {
  const env = getEnv('mistral');
  return fetchAcpModels(
    'mistral',
    resolveMistralBinary(env, env.HOME || os.homedir()),
    [],
    parseMistralModels,
    getEnv,
    spawnChild,
    timeoutMs,
  );
}

type EnvForAgent = (agent: AgentType) => Record<string, string | undefined>;
const defaultEnvForAgent: EnvForAgent = () => ({ ...process.env, FORCE_COLOR: '0' });

async function fetchOpencodeModels(
  getEnv: EnvForAgent = defaultEnvForAgent,
): Promise<ModelsResponse> {
  const { stdout } = await execFileAsync(resolveOpencodeBinary(), ['models'], {
    timeout: 20_000,
    env: getEnv('opencode'),
  });
  const models = parseOpencodeModels(stdout);
  return { agent: 'opencode', models, defaultModel: opencodeDefaultInfo(models) };
}

async function fetchCodexModels(): Promise<ModelsResponse> {
  return {
    agent: 'codex',
    models: CODEX_CURATED_MODELS,
    defaultModel: { description: 'Chosen by the Codex CLI settings' },
  };
}

/**
 * Model forced by the user's environment or `settings.json`, which the CLI applies instead of its
 * "default" entry. Undefined when nothing is set.
 */
export function claudeModelOverride(
  env: Record<string, string | undefined>,
  homeDir: string = env.HOME || os.homedir(),
): string | undefined {
  const model = claudeDefaultModel(env, undefined, homeDir);
  return model === 'default' ? undefined : model;
}

/**
 * Parses the reply to an `initialize` control request; returns null for any other line.
 * `override` is the model the user's settings force (see claudeModelOverride).
 */
export function parseClaudeModels(line: string, override?: string): Omit<ModelsResponse, 'agent'> | null {
  let obj: any;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (obj?.type !== 'control_response') return null;
  const payload = obj.response?.response;
  if (!Array.isArray(payload?.models)) return null;

  const models: ModelOption[] = [];
  for (const m of payload.models) {
    if (typeof m?.value !== 'string' || !m.value) continue;
    models.push({
      value: m.value,
      label: typeof m.displayName === 'string' ? m.displayName : m.value,
      ...(typeof m.description === 'string' ? { description: m.description } : {}),
      group: m.overflow ? 'Older models' : 'Current models',
    });
  }
  const plan = payload.account?.subscriptionType;
  return {
    models,
    defaultModel: claudeDefaultInfo(payload.models, override),
    ...(typeof plan === 'string' ? { plan } : {}),
  };
}

function claudeDefaultInfo(entries: any[], override?: string): NonNullable<ModelsResponse['defaultModel']> {
  const listed = entries.filter((m) => typeof m?.value === 'string' && m.value);
  const named = listed.filter((m) => m.value !== 'default');
  const labelOf = (m: any): string => (typeof m.displayName === 'string' ? m.displayName : m.value);
  if (override) {
    const match =
      named.find((m) => m.value === override) ?? named.find((m) => m.resolvedModel === override);
    return { description: `Currently ${match ? labelOf(match) : override}` };
  }
  const entry = listed.find((m) => m.value === 'default');
  const resolved = entry?.resolvedModel;
  const equivalent = entry ? { equivalentValue: 'default' } : {};
  if (typeof resolved !== 'string' || !resolved) {
    return { description: 'Chosen by the Claude CLI settings', ...equivalent };
  }
  const match = named.find((m) => m.resolvedModel === resolved);
  return { description: `Currently ${match ? labelOf(match) : resolved}`, ...equivalent };
}

async function fetchAgyModels(
  getEnv: EnvForAgent = defaultEnvForAgent,
): Promise<ModelsResponse> {
  const { stdout } = await execFileAsync('agy', ['models'], {
    timeout: 20_000,
    env: getEnv('agy'),
  });
  return { agent: 'agy', models: parseAgyModels(stdout), defaultModel: { description: 'Chosen by the agy CLI' } };
}

/** Asks the CLI which models the signed-in account offers, without running a turn. */
function fetchClaudeModels(
  getEnv: EnvForAgent = defaultEnvForAgent,
): Promise<ModelsResponse> {
  const env = getEnv('claude');
  return new Promise((resolve, reject) => {
    const child = spawn(
      'claude',
      [
        '--print',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--no-session-persistence',
        '--strict-mcp-config',
      ],
      { cwd: os.homedir(), stdio: ['pipe', 'pipe', 'ignore'], env },
    );
    const splitter = new NdjsonLineSplitter();
    const timer = setTimeout(() => finish(new Error('timed out')), 20_000);

    const finish = (result: ModelsResponse | Error) => {
      clearTimeout(timer);
      child.kill('SIGTERM');
      if (result instanceof Error) reject(result);
      else resolve(result);
    };

    child.on('error', finish);
    child.on('close', () => finish(new Error('claude exited before listing models')));
    child.stdin.on('error', () => {
      // The close handler reports the failure.
    });
    child.stdout.on('data', (chunk: Buffer) => {
      for (const line of splitter.push(chunk)) {
        const parsed = parseClaudeModels(line, claudeModelOverride(env));
        if (parsed) finish({ agent: 'claude', ...parsed });
      }
    });
    child.stdin.write(
      JSON.stringify({
        type: 'control_request',
        request_id: 'list-models',
        request: { subtype: 'initialize' },
      }) + '\n',
    );
  });
}

export const NATIVE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

export interface ModelFetchOptions {
  /** Native agent only: which billing mode's endpoint to list. */
  billingMode?: NativeBillingMode;
}

export type ModelFetchers = Record<AgentType, (opts?: ModelFetchOptions) => Promise<ModelsResponse>>;

export function createDefaultModelFetchers(
  getEnv: EnvForAgent = defaultEnvForAgent,
  /** Model ids of the native agent's provider (provider listing, else the configured model). */
  nativeModels: (billingMode?: NativeBillingMode) => Promise<string[]> = async () => [],
  /** The model a native chat with none selected runs on, when known. */
  nativeDefaultModel: (billingMode?: NativeBillingMode) => string | undefined = () => undefined,
): ModelFetchers {
  const withDefault = async (response: Promise<ModelsResponse>, description: string): Promise<ModelsResponse> => ({
    ...(await response),
    defaultModel: { description },
  });
  return {
    agy: () => fetchAgyModels(getEnv),
    claude: () => fetchClaudeModels(getEnv),
    opencode: () => fetchOpencodeModels(getEnv),
    codex: fetchCodexModels,
    copilot: () => withDefault(fetchCopilotModels(getEnv), 'Copilot picks the model (auto)'),
    kimi: () => withDefault(fetchKimiModels(getEnv), 'Chosen by the Kimi CLI settings'),
    grok: () => withDefault(fetchGrokModels(getEnv), 'Chosen by the Grok CLI settings'),
    mistral: () =>
      withDefault(fetchMistralModels(getEnv), 'Chosen by the Mistral Vibe settings').then((res) =>
        res.models.length > 0 ? res : { ...res, models: MISTRAL_FALLBACK_MODELS },
      ),
    native: async (opts) => {
      const models = (await nativeModels(opts?.billingMode)).map((id) => ({ value: id, label: id, group: 'Native' }));
      const model = nativeDefaultModel(opts?.billingMode);
      return { agent: 'native', models, ...(model ? { defaultModel: { description: `Currently ${model}` } } : {}) };
    },
  };
}

export class ModelService {
  // Keyed by `agent` or `agent:billingMode` (native) so each mode's list is cached separately.
  private readonly cache = new Map<string, { value: ModelsResponse; expiresAt: number }>();
  private readonly inflight = new Map<string, Promise<ModelsResponse>>();

  constructor(
    private readonly fetchers: ModelFetchers = createDefaultModelFetchers(),
    private readonly ttlMs: number = 10 * 60_000,
  ) {}

  invalidate(agent?: AgentType): void {
    if (agent) {
      for (const key of [...this.cache.keys()]) {
        if (key === agent || key.startsWith(`${agent}:`)) this.cache.delete(key);
      }
    } else {
      this.cache.clear();
    }
  }

  async getModels(agent: AgentType, opts?: ModelFetchOptions): Promise<ModelsResponse> {
    const key = opts?.billingMode ? `${agent}:${opts.billingMode}` : agent;
    const cached = this.cache.get(key);
    if (cached && Date.now() < cached.expiresAt) return cached.value;
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const request = this.fetchers[agent](opts)
      .then((value) => {
        if (value.models.length === 0) throw new Error('empty model list');
        this.cache.set(key, { value, expiresAt: Date.now() + this.ttlMs });
        return value;
      })
      .catch((err) => {
        throw new ModelsUnavailableError(agent, (err as Error).message);
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, request);
    return request;
  }

  /** Default model for a new opencode session (see pickOpencodeDefaultModel). */
  async opencodeDefaultModel(): Promise<string> {
    try {
      return pickOpencodeDefaultModel((await this.getModels('opencode')).models);
    } catch {
      return OPENCODE_FALLBACK_MODEL;
    }
  }

  async isAvailable(agent: AgentType, model: string): Promise<boolean> {
    // Native models depend on the per-session billing mode and on whatever the (possibly
    // self-hosted) endpoint serves, so a single cached list cannot gate them: accept any safe id.
    if (agent === 'native') return NATIVE_MODEL_ID_RE.test(model);
    const { models } = await this.getModels(agent);
    return models.some((m) => m.value === model);
  }

  /** agy refuses to start when the model does not offer the requested effort. */
  async supportsEffort(agent: AgentType, model: string, effort: EffortLevel): Promise<boolean> {
    const { models } = await this.getModels(agent);
    const efforts = models.find((m) => m.value === model)?.efforts;
    return !efforts || efforts.includes(effort);
  }
}
