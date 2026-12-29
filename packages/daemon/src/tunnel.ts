import fs from 'node:fs';
import fsp from 'node:fs/promises';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { downloadAsset, DownloadError, type AssetSpec } from './download.js';
import { tillrDataDir } from './legacy.js';
import { defaultRunner } from './platform/runner.js';
import type { CommandRunner } from './platform/types.js';

const VERSION = '2026.12.2';
const RELEASE = `https://github.com/cloudflare/cloudflared/releases/download/${VERSION}`;
const UNIT = 'tillr-tunnel';
const SERVICE = `${UNIT}.service`;
/** Strict, because a QR code carrying the auth token points at this host. */
const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;

export const CLOUDFLARED_ASSETS: Partial<Record<string, AssetSpec>> = {
  x64: {
    url: `${RELEASE}/cloudflared-linux-amd64`,
    size: 40_733_367,
    sha256: '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2',
  },
  arm64: {
    url: `${RELEASE}/cloudflared-linux-arm64`,
    size: 38_129_246,
    sha256: '4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947',
  },
};

export interface TunnelStatus {
  state: 'unsupported' | 'not_installed' | 'downloading' | 'stopped' | 'starting' | 'publishing' | 'ready' | 'failed';
  /** Null unless `ready`, i.e. the public address answers. */
  url: string | null;
  /** With `not_installed`, the download failed; with `failed`, the tunnel did. */
  error?: string;
  downloadBytes: number;
  downloadedBytes: number;
}

/** An error whose message is safe to show to the user. */
export class TunnelError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export interface TunnelManagerOptions {
  /** Defaults to `<tillr data dir>/tunnel`. */
  baseDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  /** PATH searched for an existing `cloudflared`. */
  pathEnv?: string;
  fetch?: typeof fetch;
  run?: CommandRunner;
  assets?: Partial<Record<string, AssetSpec>>;
  pickPort?: () => Promise<number>;
  now?: () => number;
  stallTimeoutMs?: number;
  httpTimeoutMs?: number;
  /** Whether the public address of `hostname` reaches the daemon. */
  probe?: (hostname: string) => Promise<boolean>;
  /** How long a started tunnel may stay without a URL before it counts as failed. */
  startTimeoutMs?: number;
}

interface InstallJob {
  abort: AbortController;
  total: number;
  received: number;
  done: Promise<void>;
}

interface TunnelState {
  metricsPort: number;
  daemonPort: number;
  startedAt: number;
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

const isPort = (value: unknown): boolean => Number.isInteger(value) && (value as number) > 0 && (value as number) < 65_536;

/**
 * Cloudflare publishes a quick tunnel hostname minutes after cloudflared reports it. Connects through the apex so
 * the hostname is never resolved early, which would leave NXDOMAIN in resolver caches.
 */
const probeHostname = (hostname: string): Promise<boolean> =>
  new Promise((resolve) => {
    const options = {
      host: 'trycloudflare.com',
      servername: hostname,
      headers: { Host: hostname },
      path: '/api/remote-access',
      agent: false,
      rejectUnauthorized: true,
      signal: AbortSignal.timeout(5_000),
    };
    https
      .get(options, (res) => {
        // Only our daemon rejecting an unauthenticated request counts.
        resolve(res.statusCode === 401 || res.statusCode === 429);
        res.destroy();
      })
      .on('error', () => resolve(false));
  });

export class TunnelManager {
  private readonly baseDir: string;
  private readonly tmpDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly pathEnv: string;
  private readonly fetchImpl: typeof fetch;
  private readonly run: CommandRunner;
  private readonly assets: Partial<Record<string, AssetSpec>>;
  private readonly pickPort: () => Promise<number>;
  private readonly now: () => number;
  private readonly stallTimeoutMs: number;
  private readonly httpTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly probe: (hostname: string) => Promise<boolean>;
  private publication: { hostname?: string; verified: boolean; probedAt: number } = { verified: false, probedAt: -Infinity };
  private probing = false;
  private job?: InstallJob;
  private queue: Promise<unknown> = Promise.resolve();
  private downloadError?: string;
  private startError?: string;
  private closed = false;

  constructor(options: TunnelManagerOptions = {}) {
    this.baseDir = options.baseDir ?? path.join(tillrDataDir(), 'tunnel');
    this.tmpDir = path.join(this.baseDir, 'tmp');
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.pathEnv = options.pathEnv ?? process.env.PATH ?? '';
    this.fetchImpl = options.fetch ?? fetch;
    this.run = options.run ?? defaultRunner;
    this.assets = options.assets ?? CLOUDFLARED_ASSETS;
    this.pickPort = options.pickPort ?? freePort;
    this.now = options.now ?? Date.now;
    this.stallTimeoutMs = options.stallTimeoutMs ?? 60_000;
    this.httpTimeoutMs = options.httpTimeoutMs ?? 2_000;
    this.startTimeoutMs = options.startTimeoutMs ?? 60_000;
    this.probe = options.probe ?? probeHostname;
    try {
      fs.rmSync(this.tmpDir, { recursive: true, force: true });
    } catch {
      console.warn('[tunnel] Could not remove leftover temporary files.');
    }
  }

  async status(): Promise<TunnelStatus> {
    const base = { url: null, downloadBytes: 0, downloadedBytes: 0 };
    const asset = this.asset();
    if (!asset) return { ...base, state: 'unsupported' };
    if (this.job) {
      return { ...base, state: 'downloading', downloadBytes: this.job.total, downloadedBytes: this.job.received };
    }
    const unit = await this.unitState();
    if (unit === 'failed') return { ...base, state: 'failed', error: 'The tunnel service failed.' };
    if (unit === 'active' || unit === 'reloading' || unit === 'activating') {
      const saved = await this.readState();
      if (!saved) return { ...base, state: 'failed', error: 'The tunnel state was lost. Restart the tunnel.' };
      if (unit !== 'activating') {
        const url = await this.publicUrl(saved.metricsPort);
        if (url) {
          return (await this.isPublished(new URL(url).hostname))
            ? { ...base, state: 'ready', url }
            : { ...base, state: 'publishing' };
        }
      }
      return this.now() - saved.startedAt > this.startTimeoutMs
        ? { ...base, state: 'failed', error: 'The tunnel is not connected. Check the network connection.' }
        : { ...base, state: 'starting' };
    }
    if (!this.findBinary()) {
      return { ...base, state: 'not_installed', downloadBytes: asset.size, error: this.downloadError };
    }
    if (this.startError) return { ...base, state: 'failed', error: this.startError };
    // `--collect` drops a crashed unit; only stop() removes the state file.
    const saved = await this.readState();
    if (!saved) return { ...base, state: 'stopped' };
    return this.now() - saved.startedAt > this.startTimeoutMs
      ? { ...base, state: 'failed', error: 'The tunnel stopped unexpectedly.' }
      : { ...base, state: 'starting' };
  }

  /** Starts the background download of cloudflared, unless a binary is already available. */
  install(): Promise<TunnelStatus> {
    const asset = this.asset();
    if (!asset) return Promise.reject(new TunnelError(409, 'Quick tunnels are not supported on this platform.'));
    if (this.job || this.closed || this.findBinary()) return this.status();
    this.downloadError = undefined;
    const job: InstallJob = { abort: new AbortController(), total: asset.size, received: 0, done: Promise.resolve() };
    this.job = job;
    job.done = this.download(asset, job)
      .catch((err: unknown) => {
        if (job.abort.signal.aborted) return;
        this.downloadError =
          err instanceof DownloadError ? err.message : 'Download failed. Check the connection and disk space.';
      })
      .finally(() => {
        this.job = undefined;
      });
    return this.status();
  }

  async cancelInstall(): Promise<TunnelStatus> {
    this.downloadError = undefined;
    this.job?.abort.abort();
    await this.job?.done;
    return this.status();
  }

  start(daemonPort: number): Promise<TunnelStatus> {
    return this.serialize(async () => {
      if (!this.asset()) throw new TunnelError(409, 'Quick tunnels are not supported on this platform.');
      if (!isPort(daemonPort)) throw new TunnelError(400, 'Invalid daemon port.');
      const unit = await this.unitState();
      const saved = await this.readState();
      if (unit === 'active' && saved?.daemonPort === daemonPort) return this.status();
      const binary = this.findBinary();
      if (!binary) {
        // A tunnel left pointing at another port must not stay up.
        if (unit !== null && unit !== 'inactive' && saved?.daemonPort !== daemonPort) {
          await this.stopUnit();
          await fsp.rm(this.stateFile(), { force: true });
        }
        throw new TunnelError(409, 'cloudflared is not installed.');
      }
      this.startError = undefined;
      this.resetPublication();
      // Outside the try: a tunnel that cannot be stopped keeps its state file.
      if (unit !== 'inactive') await this.stopUnit();
      try {
        await this.run('systemctl', ['--user', 'reset-failed', SERVICE]);
        await this.launch(binary, daemonPort);
      } catch (err) {
        await fsp.rm(this.stateFile(), { force: true });
        this.startError = err instanceof TunnelError ? err.message : 'Could not start the tunnel service.';
      }
      return this.status();
    });
  }

  stop(): Promise<TunnelStatus> {
    return this.serialize(async () => {
      if (!this.asset()) return this.status();
      this.resetPublication();
      await this.stopUnit();
      await this.run('systemctl', ['--user', 'reset-failed', SERVICE]);
      await fsp.rm(this.stateFile(), { force: true });
      this.startError = undefined;
      return this.status();
    });
  }

  /** Stops the tunnel only if it points at `daemonPort`. */
  async stopIfServing(daemonPort: number): Promise<void> {
    if ((await this.readState())?.daemonPort === daemonPort) await this.stop();
  }

  /** True when a tunnel was started by tillr and not stopped since. */
  hasState(): boolean {
    return fs.existsSync(this.stateFile());
  }

  /** Aborts a running download. The tunnel keeps running, so its URL survives daemon restarts. */
  async close(): Promise<void> {
    this.closed = true;
    this.job?.abort.abort();
    await this.job?.done;
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  private async launch(binary: string, daemonPort: number): Promise<void> {
    await fsp.mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    // An explicit empty config keeps a user's ~/.cloudflared/config.yml from interfering.
    const config = path.join(this.baseDir, 'cloudflared.yml');
    await fsp.writeFile(config, '', { mode: 0o600 });
    const metricsPort = await this.pickPort();
    const tmp = `${this.stateFile()}.tmp`;
    const state: TunnelState = { metricsPort, daemonPort, startedAt: this.now() };
    await fsp.writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
    await fsp.rename(tmp, this.stateFile());
    const result = await this.run('systemd-run', [
      '--user',
      `--unit=${UNIT}`,
      '--collect',
      '--quiet',
      '--property=Restart=on-failure',
      '--property=RestartSec=5',
      '--',
      binary,
      'tunnel',
      '--no-autoupdate',
      // The default 30 s would stall a stop requested through the tunnel itself.
      '--grace-period',
      '2s',
      '--config',
      config,
      '--metrics',
      `127.0.0.1:${metricsPort}`,
      '--url',
      `http://127.0.0.1:${daemonPort}`,
    ]);
    if (result.code !== 0) throw new TunnelError(500, 'Could not start the tunnel service.');
  }

  private async stopUnit(): Promise<void> {
    const result = await this.run('systemctl', ['--user', 'stop', SERVICE]);
    if (result.code === 0) return;
    // Stopping a unit that does not exist fails too.
    const unit = await this.unitState();
    if (unit !== 'inactive' && unit !== 'failed') throw new TunnelError(500, 'Could not stop the tunnel service.');
  }

  /** systemd's ActiveState, or null when it cannot be queried. */
  private async unitState(): Promise<string | null> {
    const result = await this.run('systemctl', ['--user', 'show', SERVICE, '--property=ActiveState', '--value']);
    return result.code === 0 ? result.stdout.trim() : null;
  }

  /** Never cached: the hostname changes whenever the unit restarts. */
  private async publicUrl(metricsPort: number): Promise<string | null> {
    const get = (route: string) =>
      this.fetchImpl(`http://127.0.0.1:${metricsPort}${route}`, {
        signal: AbortSignal.timeout(this.httpTimeoutMs),
        redirect: 'error',
      });
    try {
      const ready = await get('/ready');
      await ready.body?.cancel();
      if (ready.status !== 200) return null;
      const res = await get('/quicktunnel');
      const { hostname } = (await res.json()) as { hostname?: unknown };
      return res.ok && typeof hostname === 'string' && HOSTNAME.test(hostname) ? `https://${hostname}` : null;
    } catch {
      return null;
    }
  }

  private resetPublication(hostname?: string): void {
    this.publication = { hostname, verified: false, probedAt: -Infinity };
  }

  private async isPublished(hostname: string): Promise<boolean> {
    if (this.publication.hostname !== hostname) this.resetPublication(hostname);
    // A reset replaces the object, so a late probe cannot mark the new one.
    const current = this.publication;
    if (!current.verified && !this.probing && this.now() - current.probedAt >= 5_000) {
      this.probing = true;
      current.probedAt = this.now();
      const done = this.probe(hostname)
        .then((reachable) => {
          current.verified = reachable;
        })
        .catch(() => {})
        .finally(() => {
          this.probing = false;
        });
      // Never waits for the network: only an immediate answer makes it into this status.
      await Promise.race([done, new Promise((resolve) => setImmediate(resolve))]);
    }
    return current.verified;
  }

  private async readState(): Promise<TunnelState | null> {
    try {
      const state = JSON.parse(await fsp.readFile(this.stateFile(), 'utf8')) as TunnelState;
      return isPort(state.metricsPort) && isPort(state.daemonPort) && Number.isFinite(state.startedAt) ? state : null;
    } catch {
      return null;
    }
  }

  private async download(asset: AssetSpec, job: InstallJob): Promise<void> {
    await fsp.mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    const dir = await fsp.mkdtemp(path.join(this.tmpDir, 'dl-'));
    try {
      const file = path.join(dir, 'cloudflared');
      await downloadAsset(asset, file, {
        fetch: this.fetchImpl,
        signal: job.abort.signal,
        stallTimeoutMs: this.stallTimeoutMs,
        onBytes: (bytes) => {
          job.received += bytes;
        },
      });
      job.abort.signal.throwIfAborted();
      await fsp.chmod(file, 0o755);
      await fsp.mkdir(path.dirname(this.managedBinary()), { recursive: true, mode: 0o700 });
      await fsp.rename(file, this.managedBinary());
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  private findBinary(): string | null {
    const executable = (file: string, size?: number) => {
      try {
        const stat = fs.statSync(file);
        fs.accessSync(file, fs.constants.X_OK);
        return stat.isFile() && (size === undefined || stat.size === size);
      } catch {
        return false;
      }
    };
    for (const dir of this.pathEnv.split(':')) {
      const file = path.join(dir, 'cloudflared');
      if (path.isAbsolute(dir) && executable(file)) return file;
    }
    return executable(this.managedBinary(), this.asset()?.size) ? this.managedBinary() : null;
  }

  private asset(): AssetSpec | undefined {
    return this.platform === 'linux' ? this.assets[this.arch] : undefined;
  }

  private managedBinary(): string {
    return path.join(this.baseDir, 'bin', `cloudflared-${VERSION}-${this.arch}`);
  }

  private stateFile(): string {
    return path.join(this.baseDir, 'tunnel.json');
  }
}
