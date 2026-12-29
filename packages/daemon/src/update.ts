import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { binDir, pathFor } from './platformDirs.js';
import type { ServiceManager } from './platform/types.js';

export const LATEST_RELEASE_URL = 'https://api.github.com/repos/tillr-dev/tillr/releases/latest';
export const INSTALLER_COMMAND =
  "curl --proto '=https' --tlsv1.2 -LsSf https://github.com/tillr-dev/tillr/releases/latest/download/tillr-installer.sh | sh";
export const WINDOWS_INSTALLER_COMMAND =
  'powershell -ExecutionPolicy Bypass -c "irm https://github.com/tillr-dev/tillr/releases/latest/download/tillr-installer.ps1 | iex"';
export const NPM_COMMAND = 'npm i -g tillr';
export const UPDATER_NAME = 'tillr-update';

/** Exit codes of `tillr-daemon update --check`. */
export const EXIT_UP_TO_DATE = 0;
export const EXIT_UPDATE_AVAILABLE = 10;

interface Semver {
  core: [number, number, number];
  pre: string[];
}

export function parseSemver(v: string): Semver | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] };
}

/** Semver ordering (prerelease < same stable). Returns null when either side is unparseable. */
export function compareVersions(a: string, b: string): number | null {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    if (x.core[i] !== y.core[i]) return x.core[i]! < y.core[i]! ? -1 : 1;
  }
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  const n = Math.max(x.pre.length, y.pre.length);
  for (let i = 0; i < n; i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/** Latest stable release version (without leading "v"). Throws on network or payload errors. */
export async function fetchLatestVersion(fetcher: Fetcher = (u) => fetch(u, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'tillr-daemon' }, signal: AbortSignal.timeout(15000) })): Promise<string> {
  const res = await fetcher(LATEST_RELEASE_URL);
  if (!res.ok) throw new Error(`GitHub API returned HTTP ${res.status}`);
  const raw = await res.json();
  if (typeof raw !== 'object' || raw === null) throw new Error('Unexpected release payload from GitHub');
  const body = raw as { tag_name?: unknown; prerelease?: unknown; draft?: unknown };
  const tag = typeof body.tag_name === 'string' ? body.tag_name.trim() : '';
  if (!parseSemver(tag)) throw new Error('Unexpected release payload from GitHub');
  if (body.prerelease === true || body.draft === true) throw new Error('Latest release is not a stable release');
  return tag.replace(/^v/, '');
}

export interface CheckResult {
  current: string;
  latest: string;
  updateAvailable: boolean;
}

export async function checkForUpdate(current: string, fetcher?: Fetcher): Promise<CheckResult> {
  const latest = await fetchLatestVersion(fetcher);
  const cmp = compareVersions(current, latest);
  return { current, latest, updateAvailable: cmp !== null && cmp < 0 };
}

export interface FsProbe {
  isExecutable: (p: string) => boolean;
}

const realProbe: FsProbe = {
  isExecutable: (p) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  },
};

/** Finds `tillr-update`: next to the running binary, `~/.local/bin` (`%USERPROFILE%\\.local\\bin` on Windows), then `PATH`. */
export function resolveUpdaterPath(
  execPath: string = process.execPath,
  home: string = os.homedir(),
  pathEnv: string = process.env.PATH ?? '',
  probe: FsProbe = realProbe,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const p = pathFor(platform);
  const name = platform === 'win32' ? `${UPDATER_NAME}.exe` : UPDATER_NAME;
  const candidates = [
    p.join(p.dirname(execPath), name),
    p.join(binDir({ home, platform }), name),
    ...pathEnv.split(p.delimiter).filter(Boolean).map((d) => p.join(d, name)),
  ];
  return candidates.find((c) => probe.isExecutable(c)) ?? null;
}

/** True when the running binary lives inside a node_modules tree (npm install). */
export function isNpmInstall(execPath: string = process.execPath): boolean {
  return execPath.split(/[\\/]/).includes('node_modules');
}

export function manualUpdateHint(execPath: string = process.execPath, platform: NodeJS.Platform = process.platform): string {
  return isNpmInstall(execPath)
    ? `Installed via npm. Update with: ${NPM_COMMAND}`
    : `${UPDATER_NAME} not found. Re-run the installer to update:\n  ${platform === 'win32' ? WINDOWS_INSTALLER_COMMAND : INSTALLER_COMMAND}`;
}

export type SpawnUpdater = (cmd: string) => Promise<number>;

export const defaultSpawnUpdater: SpawnUpdater = (cmd) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, [], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });

export interface UpdateDeps {
  out: (line: string) => void;
  err: (line: string) => void;
  version: string;
  fetcher?: Fetcher;
  execPath?: string;
  home?: string;
  pathEnv?: string;
  probe?: FsProbe;
  platform?: NodeJS.Platform;
  spawnUpdater?: SpawnUpdater;
  serviceManager: () => ServiceManager;
  /** True when the service unit exists (defaults to checking the unit file). */
  serviceInstalled?: (sm: ServiceManager) => boolean;
}

export async function runUpdate(opts: { check: boolean }, deps: UpdateDeps): Promise<number> {
  const { out, err } = deps;
  if (opts.check) {
    try {
      const r = await checkForUpdate(deps.version, deps.fetcher);
      out(`Current: ${r.current}`);
      out(`Latest:  ${r.latest}`);
      out(r.updateAvailable ? 'An update is available. Run: tillr-daemon update' : 'tillr is up to date.');
      return r.updateAvailable ? EXIT_UPDATE_AVAILABLE : EXIT_UP_TO_DATE;
    } catch (e) {
      err(`Could not check for updates: ${(e as Error).message}`);
      return 1;
    }
  }
  const execPath = deps.execPath ?? process.execPath;
  const updater = isNpmInstall(execPath) ? null : resolveUpdaterPath(execPath, deps.home, deps.pathEnv, deps.probe, deps.platform);
  if (!updater) {
    err(manualUpdateHint(execPath, deps.platform));
    return 1;
  }
  let code: number;
  try {
    code = await (deps.spawnUpdater ?? defaultSpawnUpdater)(updater);
  } catch (e) {
    err(`Could not run ${updater}: ${(e as Error).message}`);
    return 1;
  }
  if (code !== 0) {
    err(`${UPDATER_NAME} failed with exit code ${code}`);
    return code;
  }
  try {
    const sm = deps.serviceManager();
    const installed = (deps.serviceInstalled ?? ((m) => fs.existsSync(m.unitPath())))(sm);
    if (installed) {
      await sm.scheduleRestart(3);
      out('Update installed. Restarting the tillr-daemon service in a few seconds.');
      return 0;
    }
  } catch {
    // Unsupported platform or service query failure: fall through to the manual note.
  }
  out('Update installed. Running clients will pick up the new daemon after it is restarted.');
  return 0;
}
