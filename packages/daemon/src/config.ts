import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AgentType, HandoffConfig, NativeBillingMode, PermissionPolicy, TranscriptionConfig } from '@tillr/shared';
import {
  checkHost,
  DEFAULT_PERMISSION_POLICY,
  defaultPort,
  formatHostForUrl,
  isAllowedTailscaleHost,
  isHttpsInput,
  NATIVE_BILLING_MODES,
  parseHostInput,
} from '@tillr/shared';
import { isAgentType } from './agents.js';
import { isLoopbackHost, LOOPBACK_HOST } from './bind.js';
import { validateManagedMcp, type ManagedMcpConfig } from './managedMcp.js';
import { tillrConfigDir, tillrDataDir, tillrEnv } from './legacy.js';
import { pathFor } from './platformDirs.js';

export interface DaemonConfig {
  host: string;
  port: number;
  authToken: string;
  projectsRoot: string;
  /** Neutral folder for chats that do not belong to any project. */
  generalDir?: string;
  /** Optional explicit path to the Obsidian vault directory. */
  obsidianVaultPath?: string;
  /** Optional explicit Obsidian vault name (defaults to basename of vault path). */
  obsidianVaultName?: string;
  /** Optional per-provider API keys injected into spawned agent processes. */
  providerKeys?: Partial<Record<AgentType, string>>;
  permissions?: PermissionPolicy;
  /** Native agent loop settings. The API key lives in `providerKeys.native` (or TILLR_NATIVE_API_KEY / OPENAI_API_KEY). */
  native?: NativeConfig;
  /** tillr-managed MCP servers; when non-empty for an engine they replace the user's MCP config. */
  mcpServers?: ManagedMcpConfig;
  /** Shared skills (by name) turned off for every engine. */
  disabledSharedSkills?: string[];
  /** Session handoff (continue in a fresh session with a note). Defaults to `{ mode: 'ask', thresholdPct: 60, thresholdTokens: 150000 }`. */
  handoff?: Partial<HandoffConfig>;
  /** Local dictation. Defaults to `{ model: 'small', language: 'auto', autoSend: true }`. */
  transcription?: Partial<TranscriptionConfig>;
  /**
   * Remote access toggle. `false` makes `serve` bind loopback only (like `--local-only`)
   * even when `host` is a Tailscale address; `true` or absent keeps the default behaviour.
   */
  remoteAccess?: boolean;
  /**
   * How clients reach the daemon without relying on Tailscale detection: `https://host[:port]` (a reverse
   * proxy or tunnel on this machine) or a private/Tailscale IP literal. Absent means Tailscale.
   * See {@link parseRemoteAddress}; an invalid stored value is kept on disk but ignored.
   */
  remoteAddress?: string;
  /** Takes precedence over `remoteAddress`. An unknown stored value is kept on disk but ignored. */
  remoteTunnel?: 'cloudflare';
}

export interface RemoteEndpoint {
  scheme: 'http' | 'https';
  host: string;
  port: number;
}

const INVALID_ADDRESS =
  'Invalid remote address: use https://host[:port] or a private or Tailscale IP address (no http:// URL, port, path or public address).';

/** Normalized form of a remote address, or null when empty. Throws on anything unusable. */
export function parseRemoteAddress(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  if (isHttpsInput(value)) {
    const { host, port } = parseHostInput(value);
    const canonical = new URL(`https://${formatHostForUrl(host)}`).hostname;
    const bare = canonical.replace(/\.$/, '');
    if (isLoopbackHost(bare) || bare === '0.0.0.0' || bare === '[::]') throw new Error(INVALID_ADDRESS);
    return `https://${canonical}${port && port !== defaultPort('https') ? `:${port}` : ''}`;
  }
  const ip = value.replace(/^\[(.*)\]$/, '$1');
  const family = net.isIP(ip);
  const tailscale = family === 4 && ip !== LOOPBACK_HOST && isAllowedTailscaleHost(ip);
  if (!family || ip.includes('%') || (!tailscale && checkHost(ip) !== 'needs-consent')) throw new Error(INVALID_ADDRESS);
  return family === 6 ? new URL(`http://[${ip}]`).hostname.slice(1, -1) : ip;
}

/** The configured remote address, or null when unset or invalid. */
export function activeRemoteAddress(config: DaemonConfig): string | null {
  try {
    return typeof config.remoteAddress === 'string' ? parseRemoteAddress(config.remoteAddress) : null;
  } catch {
    return null;
  }
}

export function activeRemoteTunnel(config: DaemonConfig): 'cloudflare' | null {
  return config.remoteTunnel === 'cloudflare' ? 'cloudflare' : null;
}

/** Where clients reach the daemon: the configured address, else the given Tailscale (or bind) host over http. */
export function resolveEndpoint(config: DaemonConfig, fallbackHost: string | null): RemoteEndpoint | null {
  const address = activeRemoteAddress(config);
  if (address?.startsWith('https://')) {
    const { host, port } = parseHostInput(address);
    return { scheme: 'https', host, port: port ?? defaultPort('https') };
  }
  const host = address ?? fallbackHost;
  return host ? { scheme: 'http', host, port: config.port } : null;
}

export function endpointUrl({ scheme, host, port }: RemoteEndpoint): string {
  const suffix = scheme === 'https' && port === defaultPort('https') ? '' : `:${port}`;
  return `${scheme}://${formatHostForUrl(host)}${suffix}`;
}

/** The host to serve besides loopback: the remote address decides it, else `config.host`. */
export function bindHostFor(config: DaemonConfig): string {
  if (activeRemoteTunnel(config)) return LOOPBACK_HOST;
  const address = activeRemoteAddress(config);
  if (!address) return config.host;
  if (address.startsWith('https://')) return LOOPBACK_HOST;
  // A wildcard host already covers the address, and binding both would collide.
  return config.host === '0.0.0.0' || config.host === '::' ? config.host : address;
}

export const DEFAULT_HANDOFF: HandoffConfig = { mode: 'ask', thresholdPct: 60, thresholdTokens: 150_000 };

export function normalizeHandoffConfig(raw: unknown): HandoffConfig {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const mode = r.mode === 'off' || r.mode === 'ask' || r.mode === 'auto' ? r.mode : DEFAULT_HANDOFF.mode;
  const pct = typeof r.thresholdPct === 'number' && Number.isFinite(r.thresholdPct)
    ? Math.min(95, Math.max(10, r.thresholdPct))
    : DEFAULT_HANDOFF.thresholdPct;
  const tokens = typeof r.thresholdTokens === 'number' && Number.isFinite(r.thresholdTokens) && r.thresholdTokens >= 20_000 && r.thresholdTokens <= 2_000_000
    ? Math.round(r.thresholdTokens)
    : (DEFAULT_HANDOFF.thresholdTokens as number);
  return { mode, thresholdPct: pct, thresholdTokens: tokens };
}

export const DEFAULT_TRANSCRIPTION: TranscriptionConfig = { model: 'small', language: 'auto', autoSend: true };

/** Language codes Whisper accepts. */
export const WHISPER_LANGUAGES: ReadonlySet<string> = new Set(
  (
    'af am ar as az ba be bg bn bo br bs ca cs cy da de el en es et eu fa fi fo fr gl gu ha haw he hi hr ht hu hy ' +
    'id is it ja jw ka kk km kn ko la lb ln lo lt lv mg mi mk ml mn mr ms mt my ne nl nn no oc pa pl ps pt ro ru ' +
    'sa sd si sk sl sn so sq sr su sv sw ta te tg th tk tl tr tt uk ur uz vi yi yo yue zh'
  ).split(' '),
);

export function isTranscriptionLanguage(v: unknown): v is string {
  return typeof v === 'string' && (v === 'auto' || WHISPER_LANGUAGES.has(v));
}

export function normalizeTranscriptionConfig(raw: unknown): TranscriptionConfig {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    model: r.model === 'base' || r.model === 'small' ? r.model : DEFAULT_TRANSCRIPTION.model,
    language: isTranscriptionLanguage(r.language) ? r.language : DEFAULT_TRANSCRIPTION.language,
    autoSend: typeof r.autoSend === 'boolean' ? r.autoSend : DEFAULT_TRANSCRIPTION.autoSend,
  };
}

export interface NativeConfig {
  /** Default billing mode for new native sessions (default `api-key`). */
  billingMode?: NativeBillingMode;
  /** OpenAI-compatible endpoint for `api-key` mode (default https://api.openai.com/v1). */
  baseUrl?: string;
  model?: string;
  /** Local endpoint for `local` mode, e.g. Ollama/vLLM (default http://localhost:11434/v1). */
  localBaseUrl?: string;
  localModel?: string;
}

export interface LoadConfigOptions {
  configPath?: string;
  detectTailscaleIp?: () => string | null;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export const MAC_TAILSCALE_APP_CLI = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

/** `tailscale` from PATH; falls back to the macOS app bundle CLI or standard Windows install locations when absent from PATH. */
export function resolveTailscaleBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = isFile,
): string {
  const p = pathFor(platform);
  // Windows process.env is case-insensitive, while plain test env objects may use PATH or Path.
  const pathVal = platform === 'win32' ? (env.PATH ?? env.Path ?? '') : (env.PATH ?? '');
  const names = platform === 'win32' ? ['tailscale.exe', 'tailscale'] : ['tailscale'];
  const onPath = pathVal
    .split(p.delimiter)
    .some((d) => d && names.some((name) => exists(p.join(d, name))));
  if (onPath) return 'tailscale';
  if (platform === 'darwin' && exists(MAC_TAILSCALE_APP_CLI)) return MAC_TAILSCALE_APP_CLI;
  if (platform === 'win32') {
    const candidates = [
      p.join(env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
      ...(env['ProgramFiles(x86)']
        ? [p.join(env['ProgramFiles(x86)'], 'Tailscale', 'tailscale.exe')]
        : []),
    ];
    for (const candidate of candidates) {
      if (exists(candidate)) return candidate;
    }
  }
  return 'tailscale';
}

export function defaultDetectTailscaleIp(): string | null {
  try {
    const out = execFileSync(resolveTailscaleBin(), ['ip', '-4'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    return first && /^\d+\.\d+\.\d+\.\d+$/.test(first) ? first : null;
  } catch {
    return null;
  }
}

/** Non-blocking variant of {@link defaultDetectTailscaleIp} for request handlers. */
export function defaultDetectTailscaleIpAsync(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(resolveTailscaleBin(), ['ip', '-4'], { encoding: 'utf8', timeout: 3000 }, (err, stdout) => {
      if (err) return resolve(null);
      const first = String(stdout).trim().split(/\r?\n/)[0]?.trim();
      resolve(first && /^\d+\.\d+\.\d+\.\d+$/.test(first) ? first : null);
    });
  });
}

/** TILLR_PROJECTS_ROOT, else ~/Progetti when it exists, else the home directory. */
export function defaultProjectsRoot(home: string = os.homedir()): string {
  const fromEnv = tillrEnv('PROJECTS_ROOT');
  if (fromEnv) return fromEnv;
  const candidate = path.join(home, 'Progetti');
  try {
    if (fs.statSync(candidate).isDirectory()) return candidate;
  } catch {
    // Missing: fall back to home.
  }
  return home;
}

export function defaultConfigPath(): string {
  return path.join(tillrConfigDir(), 'config.json');
}

/** The basename doubles as the label clients derive from a cwd, hence the capital letter. */
export function defaultGeneralDir(): string {
  return path.join(tillrDataDir(), 'General');
}

export interface LoadConfigResult {
  config: DaemonConfig;
  created: boolean;
  configPath: string;
}

function readObsidianConfigOverrides(
  parsed?: Partial<DaemonConfig>,
): Pick<DaemonConfig, 'obsidianVaultPath' | 'obsidianVaultName'> {
  const obsidianVaultPath =
    tillrEnv('OBSIDIAN_VAULT')?.trim() ||
    (typeof parsed?.obsidianVaultPath === 'string' ? parsed.obsidianVaultPath.trim() : '') ||
    undefined;
  const obsidianVaultName =
    tillrEnv('OBSIDIAN_VAULT_NAME')?.trim() ||
    (typeof parsed?.obsidianVaultName === 'string' ? parsed.obsidianVaultName.trim() : '') ||
    undefined;
  return {
    ...(obsidianVaultPath ? { obsidianVaultPath } : {}),
    ...(obsidianVaultName ? { obsidianVaultName } : {}),
  };
}

export function readPermissions(raw: unknown): PermissionPolicy {
  if (raw === undefined) return DEFAULT_PERMISSION_POLICY;
  const invalid = () => {
    console.warn('[config] Invalid permissions config; using the default policy.');
    return DEFAULT_PERMISSION_POLICY;
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid();
  const preset = (raw as Record<string, unknown>).preset;
  if (preset !== 'standard' && preset !== 'strict' && preset !== 'bypass') return invalid();
  const rulesRaw = (raw as Record<string, unknown>).rules;
  if (rulesRaw === undefined) return { preset };
  if (!Array.isArray(rulesRaw)) return invalid();
  const effects = new Set(['allow', 'ask', 'deny', 'allow_session']);
  const valid = rulesRaw.every((rule) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return false;
    const r = rule as Record<string, unknown>;
    if (typeof r.effect !== 'string' || !effects.has(r.effect)) return false;
    return ['tool', 'path', 'command', 'network', 'reason'].every((key) => r[key] === undefined || typeof r[key] === 'string');
  });
  return valid ? { preset, rules: rulesRaw as PermissionPolicy['rules'] } : invalid();
}

function readProviderKeys(raw: unknown): Partial<Record<AgentType, string>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Partial<Record<AgentType, string>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isAgentType(k) || typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed)) continue;
    out[k] = trimmed;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function readNativeConfig(raw: unknown): NativeConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() && !/[\r\n\0]/.test(v) ? v.trim() : undefined;
  const url = (v: unknown): string | undefined => {
    const t = str(v);
    if (!t) return undefined;
    try {
      const u = new URL(t);
      return u.protocol === 'http:' || u.protocol === 'https:' ? t : undefined;
    } catch {
      return undefined;
    }
  };
  const mode = (NATIVE_BILLING_MODES as readonly unknown[]).includes(r.billingMode)
    ? (r.billingMode as NativeBillingMode)
    : undefined;
  const out: NativeConfig = {
    ...(mode ? { billingMode: mode } : {}),
    ...(url(r.baseUrl) ? { baseUrl: url(r.baseUrl) } : {}),
    ...(str(r.model) ? { model: str(r.model) } : {}),
    ...(url(r.localBaseUrl) ? { localBaseUrl: url(r.localBaseUrl) } : {}),
    ...(str(r.localModel) ? { localModel: str(r.localModel) } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Best-effort tightening of an already existing config file (it may hold API keys). */
export function ensureConfigFilePermissions(configPath: string): void {
  try {
    const mode = fs.statSync(configPath).mode & 0o777;
    if (mode !== 0o600) fs.chmodSync(configPath, 0o600);
  } catch {
    // Missing file or unsupported chmod (e.g. Windows): ignore.
  }
}

/** Persists daemon config atomically with owner-only permissions (0700 dir, 0600 file). */
export function saveConfigAtomic(configPath: string, config: DaemonConfig): void {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.${path.basename(configPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

export async function loadOrCreateConfigWithStatus(
  options: LoadConfigOptions = {},
): Promise<LoadConfigResult> {
  const configPath = options.configPath ?? defaultConfigPath();
  const detect = options.detectTailscaleIp ?? defaultDetectTailscaleIp;

  try {
    ensureConfigFilePermissions(configPath);
    const raw = await fsp.readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DaemonConfig>;
    if (
      typeof parsed.host === 'string' &&
      parsed.host.trim() &&
      typeof parsed.port === 'number' &&
      typeof parsed.authToken === 'string' &&
      parsed.authToken.trim() &&
      typeof parsed.projectsRoot === 'string'
    ) {
      const providerKeys = readProviderKeys(parsed.providerKeys);
      const native = readNativeConfig(parsed.native);
      const disabledSharedSkills = Array.isArray(parsed.disabledSharedSkills)
        ? [...new Set(parsed.disabledSharedSkills.filter((s): s is string => typeof s === 'string' && s.length > 0))]
        : [];
      const mcpServers = validateManagedMcp(parsed.mcpServers);
      if (parsed.mcpServers !== undefined && !mcpServers.ok) {
        console.warn(`[tillr] Ignoring invalid mcpServers config: ${mcpServers.error}`);
      }
      let remoteAddress: unknown = parsed.remoteAddress;
      if (remoteAddress !== undefined) {
        try {
          remoteAddress = parseRemoteAddress(remoteAddress as string) ?? undefined;
        } catch {
          // Kept as written, so that an unrelated save does not erase it.
          console.warn('[config] Ignoring invalid remoteAddress.');
        }
      }
      const remoteTunnel = parsed.remoteTunnel;
      if (remoteTunnel !== undefined && remoteTunnel !== 'cloudflare') {
        console.warn('[config] Ignoring unknown remoteTunnel.');
      }
      return {
        config: {
          host: parsed.host,
          port: parsed.port,
          authToken: parsed.authToken,
          projectsRoot: parsed.projectsRoot,
          ...(typeof parsed.generalDir === 'string' && parsed.generalDir.trim()
            ? { generalDir: parsed.generalDir }
            : {}),
          ...readObsidianConfigOverrides(parsed),
          ...(providerKeys ? { providerKeys } : {}),
          ...(native ? { native } : {}),
          ...(mcpServers.ok && mcpServers.value ? { mcpServers: mcpServers.value } : {}),
          ...(disabledSharedSkills.length > 0 ? { disabledSharedSkills } : {}),
          ...(parsed.handoff !== undefined ? { handoff: normalizeHandoffConfig(parsed.handoff) } : {}),
          ...(parsed.transcription !== undefined
            ? { transcription: normalizeTranscriptionConfig(parsed.transcription) }
            : {}),
          ...(typeof parsed.remoteAccess === 'boolean' ? { remoteAccess: parsed.remoteAccess } : {}),
          ...(remoteAddress !== undefined ? { remoteAddress: remoteAddress as string } : {}),
          ...(remoteTunnel !== undefined ? { remoteTunnel } : {}),
          permissions: readPermissions(parsed.permissions),
        },
        created: false,
        configPath,
      };
    }
  } catch {
    // Config missing or invalid; create fresh config below.
  }

  const detectedIp = detect();
  const config: DaemonConfig = {
    host: tillrEnv('HOST') ?? detectedIp ?? '127.0.0.1',
    port: tillrEnv('PORT') ? Number(tillrEnv('PORT')) : 7890,
    authToken: crypto.randomBytes(32).toString('hex'),
    projectsRoot: tillrEnv('PROJECTS_ROOT') ?? defaultProjectsRoot(),
    ...readObsidianConfigOverrides(),
  };

  saveConfigAtomic(configPath, config);
  return { config, created: true, configPath };
}

export async function loadOrCreateConfig(options: LoadConfigOptions = {}): Promise<DaemonConfig> {
  const { config } = await loadOrCreateConfigWithStatus(options);
  return config;
}
