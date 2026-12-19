import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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
}

export interface LoadConfigOptions {
  configPath?: string;
  detectTailscaleIp?: () => string | null;
}

export function defaultDetectTailscaleIp(): string | null {
  try {
    const out = execFileSync('tailscale', ['ip', '-4'], {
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

export function defaultConfigPath(): string {
  return path.join(os.homedir(), '.config', 'shellgui', 'config.json');
}

/** The basename doubles as the label clients derive from a cwd, hence the capital letter. */
export function defaultGeneralDir(): string {
  return path.join(os.homedir(), '.local', 'share', 'shellgui', 'General');
}

export interface LoadConfigResult {
  config: DaemonConfig;
  created: boolean;
  configPath: string;
}

export async function loadOrCreateConfigWithStatus(
  options: LoadConfigOptions = {},
): Promise<LoadConfigResult> {
  const configPath = options.configPath ?? defaultConfigPath();
  const detect = options.detectTailscaleIp ?? defaultDetectTailscaleIp;

  try {
    const raw = await fs.readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DaemonConfig>;
    if (
      typeof parsed.host === 'string' &&
      parsed.host.trim() &&
      typeof parsed.port === 'number' &&
      typeof parsed.authToken === 'string' &&
      parsed.authToken.trim() &&
      typeof parsed.projectsRoot === 'string'
    ) {
      const envVaultPath = process.env.SHELLGUI_OBSIDIAN_VAULT?.trim();
      const envVaultName = process.env.SHELLGUI_OBSIDIAN_VAULT_NAME?.trim();
      const obsidianVaultPath =
        envVaultPath ||
        (typeof parsed.obsidianVaultPath === 'string' && parsed.obsidianVaultPath.trim()
          ? parsed.obsidianVaultPath.trim()
          : undefined);
      const obsidianVaultName =
        envVaultName ||
        (typeof parsed.obsidianVaultName === 'string' && parsed.obsidianVaultName.trim()
          ? parsed.obsidianVaultName.trim()
          : undefined);
      return {
        config: {
          host: parsed.host,
          port: parsed.port,
          authToken: parsed.authToken,
          projectsRoot: parsed.projectsRoot,
          ...(typeof parsed.generalDir === 'string' && parsed.generalDir.trim()
            ? { generalDir: parsed.generalDir }
            : {}),
          ...(obsidianVaultPath ? { obsidianVaultPath } : {}),
          ...(obsidianVaultName ? { obsidianVaultName } : {}),
        },
        created: false,
        configPath,
      };
    }
  } catch {
    // Config missing or invalid; create fresh config below.
  }

  const detectedIp = detect();
  const envVaultPath = process.env.SHELLGUI_OBSIDIAN_VAULT?.trim();
  const envVaultName = process.env.SHELLGUI_OBSIDIAN_VAULT_NAME?.trim();
  const config: DaemonConfig = {
    host: process.env.SHELLGUI_HOST ?? detectedIp ?? '127.0.0.1',
    port: process.env.SHELLGUI_PORT ? Number(process.env.SHELLGUI_PORT) : 7890,
    authToken: crypto.randomBytes(32).toString('hex'),
    projectsRoot: process.env.SHELLGUI_PROJECTS_ROOT ?? '/home/francesco/Progetti',
    ...(envVaultPath ? { obsidianVaultPath: envVaultPath } : {}),
    ...(envVaultName ? { obsidianVaultName: envVaultName } : {}),
  };

  await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  return { config, created: true, configPath };
}

export async function loadOrCreateConfig(options: LoadConfigOptions = {}): Promise<DaemonConfig> {
  const { config } = await loadOrCreateConfigWithStatus(options);
  return config;
}
