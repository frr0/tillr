import os from 'node:os';
import path from 'node:path';

/** Injectable inputs so every resolver is testable for any platform from any host. */
export interface DirOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

interface Resolved {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
  p: typeof path.posix;
}

function resolve(opts: DirOptions = {}): Resolved {
  const platform = opts.platform ?? process.platform;
  return {
    platform,
    env: opts.env ?? process.env,
    home: opts.home ?? os.homedir(),
    p: platform === 'win32' ? path.win32 : path.posix,
  };
}

/** Base for per-user config: `%APPDATA%` (Roaming) on Windows, `~/.config` elsewhere. */
export function configBase(opts?: DirOptions): string {
  const r = resolve(opts);
  if (r.platform === 'win32') return r.env.APPDATA || r.p.join(r.home, 'AppData', 'Roaming');
  return r.p.join(r.home, '.config');
}

/** Base for per-user data: `%LOCALAPPDATA%` on Windows, `~/.local/share` elsewhere. */
export function dataBase(opts?: DirOptions): string {
  const r = resolve(opts);
  if (r.platform === 'win32') return r.env.LOCALAPPDATA || r.p.join(r.home, 'AppData', 'Local');
  return r.p.join(r.home, '.local', 'share');
}

/** Generic cache root: `%LOCALAPPDATA%\tillr\cache` on Windows, `$XDG_CACHE_HOME` (when absolute) or `~/.cache` elsewhere. */
export function cacheBase(opts?: DirOptions): string {
  const r = resolve(opts);
  if (r.platform === 'win32') return r.p.join(dataBase(opts), 'tillr', 'cache');
  const xdg = r.env.XDG_CACHE_HOME;
  return xdg && r.p.isAbsolute(xdg) ? xdg : r.p.join(r.home, '.cache');
}

/** Per-user temporary image uploads directory: `%LOCALAPPDATA%\tillr\cache\uploads` on Windows, `<cacheBase>/tillr/uploads` elsewhere. */
export function uploadsDir(opts?: DirOptions): string {
  const r = resolve(opts);
  return r.platform === 'win32'
    ? r.p.join(cacheBase(opts), 'uploads')
    : r.p.join(cacheBase(opts), 'tillr', 'uploads');
}

/** Last known Claude quota, kept across daemon restarts. */
export function claudeQuotaFile(opts?: DirOptions): string {
  const r = resolve(opts);
  return r.platform === 'win32'
    ? r.p.join(cacheBase(opts), 'claude-quota.json')
    : r.p.join(cacheBase(opts), 'tillr', 'claude-quota.json');
}

/** Cached prebuilt Android debug APK downloaded from CI. */
export function prebuiltApkFile(opts?: DirOptions): string {
  const r = resolve(opts);
  return r.platform === 'win32'
    ? r.p.join(cacheBase(opts), 'tillr-debug.apk')
    : r.p.join(cacheBase(opts), 'tillr', 'tillr-debug.apk');
}

/** Where the dist installers / self-update put binaries (`install-path = "~/.local/bin"` in dist-workspace.toml), on every OS. */
export function binDir(opts?: DirOptions): string {
  const r = resolve(opts);
  return r.p.join(r.home, '.local', 'bin');
}

/** Obsidian's app config dir (holds `obsidian.json`). */
export function obsidianConfigDir(opts?: DirOptions): string {
  const r = resolve(opts);
  return r.p.join(configBase(opts), 'obsidian');
}

/** Path module matching the target platform. */
export function pathFor(platform: NodeJS.Platform = process.platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}
