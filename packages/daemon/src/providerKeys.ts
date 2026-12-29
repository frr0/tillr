import type {
  AgentType,
  CliLoginStatus,
  ProviderKeyInfo,
  ProviderKeysResponse,
} from '@tillr/shared';
import { AGENT_TYPES } from './agents.js';
import type { DaemonConfig } from './config.js';

export const PROVIDER_KEY_ENV_VARS: Record<AgentType, string> = {
  agy: 'GEMINI_API_KEY',
  claude: 'ANTHROPIC_API_KEY',
  opencode: 'OPENCODE_API_KEY',
  codex: 'OPENAI_API_KEY',
  copilot: 'COPILOT_GITHUB_TOKEN',
  kimi: 'KIMI_API_KEY',
  grok: 'XAI_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  native: 'TILLR_NATIVE_API_KEY',
};

const CONTROL_CHAR_RE = /[\r\n\0]/;

export function maskApiKey(key: string): string {
  if (key.length < 12) return '••••';
  return `${key.slice(0, 3)}…${key.slice(-4)}`;
}

export type ValidateProviderKeyResult =
  | { ok: true; value: string | null }
  | { ok: false; error: string };

export function validateProviderKey(raw: unknown): ValidateProviderKeyResult {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') {
    return { ok: false, error: 'apiKey must be a string or null' };
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, error: 'apiKey must not contain newlines or null bytes' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  return { ok: true, value: trimmed };
}

export function buildProviderEnv(
  agent: AgentType,
  config?: Pick<DaemonConfig, 'providerKeys'>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const envVar = PROVIDER_KEY_ENV_VARS[agent];
  const savedKey = config?.providerKeys?.[agent]?.trim();
  return {
    ...baseEnv,
    FORCE_COLOR: '0',
    ...(savedKey ? { [envVar]: savedKey } : {}),
  };
}

export function getProviderKeysResponse(
  config: Pick<DaemonConfig, 'providerKeys'>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  cliLogin?: Partial<Record<AgentType, CliLoginStatus>>,
): ProviderKeysResponse {
  const keys: ProviderKeyInfo[] = AGENT_TYPES.map((agent) => {
    const envVar = PROVIDER_KEY_ENV_VARS[agent];
    const login = cliLogin?.[agent];
    const loginField = login ? { cliLogin: login } : {};
    const saved = config.providerKeys?.[agent]?.trim();
    if (saved) {
      return {
        agent,
        envVar,
        configured: true,
        source: 'config',
        maskedKey: maskApiKey(saved),
        ...loginField,
      };
    }
    const fromEnv = (baseEnv[envVar] ??
      (envVar.startsWith('TILLR_')
        ? (baseEnv[`HELM_${envVar.slice(6)}`] ?? baseEnv[`SHELLGUI_${envVar.slice(6)}`])
        : undefined)
    )?.trim();
    if (fromEnv) {
      return {
        agent,
        envVar,
        configured: true,
        source: 'env',
        maskedKey: maskApiKey(fromEnv),
        ...loginField,
      };
    }
    return {
      agent,
      envVar,
      configured: false,
      source: 'none',
      ...loginField,
    };
  });
  return { keys };
}

/** Mutates `config.providerKeys` in place for the given agent; deletes the key when `value` is null. */
export function applyProviderKey(
  config: Pick<DaemonConfig, 'providerKeys'>,
  agent: AgentType,
  value: string | null,
): void {
  if (value === null) {
    if (config.providerKeys) {
      delete config.providerKeys[agent];
      if (Object.keys(config.providerKeys).length === 0) {
        delete config.providerKeys;
      }
    }
    return;
  }
  config.providerKeys = { ...config.providerKeys, [agent]: value };
}
