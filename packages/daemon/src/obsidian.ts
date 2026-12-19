import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { OpenObsidianRequest, OpenObsidianResponse } from '@shellgui/shared';
import type { DaemonConfig } from './config.js';

export class ObsidianValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObsidianValidationError';
  }
}

export class ObsidianFileNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObsidianFileNotFoundError';
  }
}

export class ObsidianVaultNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObsidianVaultNotFoundError';
  }
}

export interface ResolvedVault {
  vaultPath: string;
  vaultName: string;
}

interface ObsidianJsonVaultEntry {
  path?: unknown;
  ts?: unknown;
  open?: unknown;
}

interface ObsidianJsonConfig {
  vaults?: Record<string, ObsidianJsonVaultEntry>;
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function safeRealpath(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

function isInsideDir(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function sanitizeFolderName(raw: string): string {
  const cleaned = raw
    .replace(/[\\/]+/g, '-')
    .replace(/\.\./g, '')
    .trim()
    .replace(/^[.\s-]+|[.\s-]+$/g, '');
  return cleaned || 'Import';
}

export function normalizeMarkdownPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new ObsidianValidationError('path is required');
  }

  let candidate = rawPath.trim();

  // Strip fragment (e.g. #L10-L20 or #section)
  const hashIdx = candidate.indexOf('#');
  if (hashIdx !== -1) {
    candidate = candidate.slice(0, hashIdx);
  }

  // Strip file:// prefix if present (handles file:///path and file://localhost/path)
  if (/^file:\/\//i.test(candidate)) {
    candidate = candidate.replace(/^file:\/\/(?:localhost)?/i, '');
  }

  // Decode percent-encoded characters (e.g. %20)
  try {
    candidate = decodeURIComponent(candidate);
  } catch {
    throw new ObsidianValidationError('Invalid URL encoding in path');
  }

  return candidate;
}

export async function resolveObsidianVault(
  config: Pick<DaemonConfig, 'obsidianVaultPath' | 'obsidianVaultName'>,
): Promise<ResolvedVault> {
  // 1. Explicit config override
  if (config.obsidianVaultPath && config.obsidianVaultPath.trim()) {
    const explicitPath = path.resolve(config.obsidianVaultPath.trim());
    if (!(await isExistingDirectory(explicitPath))) {
      throw new ObsidianVaultNotFoundError(`Configured Obsidian vault not found: ${explicitPath}`);
    }
    return {
      vaultPath: explicitPath,
      vaultName: config.obsidianVaultName?.trim() || path.basename(explicitPath),
    };
  }

  // 2. Discover from ~/.config/obsidian/obsidian.json
  const obsidianConfigPath = path.join(os.homedir(), '.config', 'obsidian', 'obsidian.json');
  try {
    const raw = await fs.readFile(obsidianConfigPath, 'utf8');
    const parsed = JSON.parse(raw) as ObsidianJsonConfig;
    const entries = Object.values(parsed.vaults ?? {}).filter(
      (entry): entry is { path: string; ts?: number; open?: boolean } =>
        Boolean(entry) && typeof entry.path === 'string' && entry.path.trim().length > 0,
    );

    // Prefer open: true, then highest ts
    entries.sort((a, b) => {
      const aOpen = a.open === true ? 1 : 0;
      const bOpen = b.open === true ? 1 : 0;
      if (aOpen !== bOpen) return bOpen - aOpen;
      const aTs = typeof a.ts === 'number' ? a.ts : 0;
      const bTs = typeof b.ts === 'number' ? b.ts : 0;
      return bTs - aTs;
    });

    for (const entry of entries) {
      const candidatePath = path.resolve(entry.path.trim());
      if (await isExistingDirectory(candidatePath)) {
        return {
          vaultPath: candidatePath,
          vaultName: config.obsidianVaultName?.trim() || path.basename(candidatePath),
        };
      }
    }
  } catch {
    // Missing or invalid obsidian.json; fall through to default fallback.
  }

  // 3. Fallback to ~/Documenti/Obsidian Vault
  const fallbackPath = path.join(os.homedir(), 'Documenti', 'Obsidian Vault');
  if (await isExistingDirectory(fallbackPath)) {
    return {
      vaultPath: fallbackPath,
      vaultName: config.obsidianVaultName?.trim() || path.basename(fallbackPath),
    };
  }

  throw new ObsidianVaultNotFoundError(
    'No Obsidian vault found. Set SHELLGUI_OBSIDIAN_VAULT or configure a vault in Obsidian.',
  );
}

export async function openInObsidian(
  req: OpenObsidianRequest,
  config: DaemonConfig,
): Promise<OpenObsidianResponse> {
  const normalized = normalizeMarkdownPath(req.path);

  if (!path.isAbsolute(normalized)) {
    throw new ObsidianValidationError('Path must be absolute');
  }

  const ext = path.extname(normalized).toLowerCase();
  if (ext !== '.md' && ext !== '.markdown') {
    throw new ObsidianValidationError('Only Markdown (.md, .markdown) files can be opened in Obsidian');
  }

  const resolvedPath = path.resolve(normalized);

  // Check file exists and is a regular file
  let stat;
  let realPath: string;
  try {
    stat = await fs.stat(resolvedPath);
    realPath = await fs.realpath(resolvedPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ObsidianFileNotFoundError(`Markdown file not found: ${resolvedPath}`);
    }
    throw err;
  }

  if (!stat.isFile()) {
    throw new ObsidianValidationError('Path must refer to a regular file');
  }

  const { vaultPath, vaultName } = await resolveObsidianVault(config);
  const [realHome, realProjectsRoot, realVaultPath] = await Promise.all([
    safeRealpath(os.homedir()),
    safeRealpath(config.projectsRoot),
    safeRealpath(vaultPath),
  ]);

  const allowed =
    isInsideDir(realPath, realHome) ||
    isInsideDir(realPath, realVaultPath) ||
    isInsideDir(realPath, realProjectsRoot);
  if (!allowed) {
    throw new ObsidianValidationError('Path is outside allowed directories');
  }

  let vaultFile: string;
  let imported: boolean;

  if (isInsideDir(realPath, realVaultPath)) {
    vaultFile = path.relative(realVaultPath, realPath).split(path.sep).join('/');
    imported = false;
  } else {
    let folder = 'Import';
    if (typeof req.project === 'string' && req.project.trim()) {
      folder = sanitizeFolderName(req.project);
    } else if (isInsideDir(realPath, realProjectsRoot)) {
      const rel = path.relative(realProjectsRoot, realPath);
      const segments = rel.split(path.sep);
      if (segments.length > 1 && segments[0]) {
        folder = sanitizeFolderName(segments[0]);
      }
    }

    const fileName = path.basename(realPath);
    const destDir = path.join(realVaultPath, 'Progetti', folder);
    const destFile = path.join(destDir, fileName);
    await fs.mkdir(destDir, { recursive: true });
    await fs.copyFile(realPath, destFile);
    vaultFile = `Progetti/${folder}/${fileName}`;
    imported = true;
  }

  const uri = `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(vaultFile)}`;
  return { uri, vault: vaultName, vaultFile, imported };
}
