import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatPairingUri } from '@tillr/shared';
import { resolveExecStart } from './cli.js';
import {
  activeRemoteAddress,
  activeRemoteTunnel,
  bindHostFor,
  defaultDetectTailscaleIpAsync,
  endpointUrl,
  parseRemoteAddress,
  resolveEndpoint,
  saveConfigAtomic,
  type DaemonConfig,
} from './config.js';
import { MIN_UNGUESSABLE_TOKEN_LENGTH } from './auth.js';
import { LOOPBACK_HOST } from './bind.js';
import { TunnelManager, type TunnelStatus } from './tunnel.js';
import { getServiceManager } from './platform/index.js';
import { defaultRunner, defaultSpawnDetached } from './platform/runner.js';
import type { CommandRunner, DetachedSpawner, ServiceManager } from './platform/types.js';
import type { DarwinServiceOptions } from './platform/darwin.js';
import type { LinuxServiceOptions } from './platform/linux.js';
import { decodeText, type Win32ServiceOptions } from './platform/win32.js';
import { prebuiltApkFile } from './platformDirs.js';

export type RemoteServiceState = 'not-installed' | 'active' | 'inactive' | 'external';
export type RemoteTransport = 'tailscale' | 'custom' | 'cloudflare';
export type TunnelAction = 'install' | 'cancel' | 'retry';
export type TunnelControl = Pick<TunnelManager, 'status' | 'install' | 'cancelInstall' | 'start' | 'stop' | 'hasState'>;

export interface RemoteAccessStatus {
  /** False on platforms without service management (anything but Linux, macOS, and Windows). */
  supported: boolean;
  /** `external` = a tillr-daemon.service (or legacy helm-daemon.service), macOS LaunchAgent plist, or Windows Task Scheduler XML exists that tillr did not write; it is never touched. */
  service: RemoteServiceState;
  /** A tillr-managed unit is installed and enabled. */
  enabled: boolean;
  tailscaleIp: string | null;
  host: string;
  port: number;
  /** The saved remote address, or null. */
  address: string | null;
  /** The configured choice. */
  transport: RemoteTransport;
  tunnel: TunnelStatus;
  /** With `cloudflare`, only set while the tunnel is ready and remote access is on. Otherwise needs a remote address or a Tailscale IP. */
  pairingUri: string | null;
  /** QR code of `pairingUri` as a base64 PNG, WITHOUT the `data:image/png;base64,` prefix. */
  qrPng: string | null;
  /** QR code of `pairingUri` rendered with unicode block characters. */
  qrText: string | null;
  /** APK download URL (or fallback releases page when unavailable); the HTTP route appends a reusable `ticket` query param to `/api/apk` URLs. Null without a remote address or a Tailscale IP. */
  apkUrl: string | null;
  /** Set by the HTTP route when apkUrl carries a ticket: ms until that link expires. */
  apkUrlExpiresInMs?: number;
  apkAvailable: boolean;
  /** This process serves loopback only. */
  localOnly: boolean;
}

export interface RemoteAccessResult {
  accepted: true;
  enabled: boolean;
  /** Set by `setAddress` and `setTransport`: the daemon is restarting to change what it binds. */
  restarting?: boolean;
}

export type RemoteAccessErrorCode =
  | 'unsupported-platform'
  | 'tailscale-not-detected'
  | 'managed-externally'
  | 'busy'
  | 'invalid-address'
  | 'address-not-local'
  | 'tunnel-not-installed'
  | 'tunnel-not-selected'
  | 'weak-token';

export class RemoteAccessError extends Error {
  readonly status: number;
  constructor(readonly code: RemoteAccessErrorCode, message: string) {
    super(message);
    this.status = code === 'invalid-address' ? 400 : 409;
    this.name = 'RemoteAccessError';
  }
}

export interface RemoteAccessController {
  status(): Promise<RemoteAccessStatus>;
  enable(): Promise<RemoteAccessResult>;
  disable(): Promise<RemoteAccessResult>;
  setAddress(address: string | null): Promise<RemoteAccessResult>;
  setTransport(transport: RemoteTransport): Promise<RemoteAccessResult>;
  tunnelAction(action: TunnelAction): Promise<TunnelStatus>;
}

export interface RemoteAccessDeps {
  config: DaemonConfig;
  configPath?: string;
  localOnly: boolean;
  platform?: NodeJS.Platform;
  detectTailscaleIp?: () => string | null | Promise<string | null>;
  networkInterfaces?: typeof os.networkInterfaces;
  run?: CommandRunner;
  /** Unit file (Linux), plist (macOS), or task XML (Windows) path override. */
  unitPath?: string;
  /** Starts detached helper scripts on macOS. */
  spawnDetached?: DetachedSpawner;
  /** Extra service-manager options (home, uid, env) for tests. */
  serviceOptions?: LinuxServiceOptions & DarwinServiceOptions & Win32ServiceOptions;
  readUnit?: (unitPath: string) => string | null;
  saveConfig?: (configPath: string, config: DaemonConfig) => void;
  /** Writes (without starting) the tillr unit. Defaults to the platform service manager. */
  installUnit?: (execStart: string[]) => Promise<void>;
  execStart?: () => string[];
  apkPath?: string;
  apkPaths?: readonly string[];
  apkAvailable?: () => boolean;
  makeQr?: (uri: string) => Promise<{ png: string; text: string }>;
  /** Terminates this process shortly after the HTTP response (default: `onExit`, else `process.exit(0)` on Windows or SIGTERM on POSIX). */
  scheduleExit?: () => void;
  /** Graceful shutdown hook used by the default `scheduleExit` (avoids abrupt SIGTERM termination on Windows). */
  onExit?: () => void;
  /** Seconds before the detached restart job fires. Must exceed the exit delay. */
  detachedDelaySec?: number;
  tunnel?: TunnelControl;
  /** The port this process listens on. */
  port?: () => number;
}

const hasStrongToken = (config: DaemonConfig): boolean => config.authToken.length >= MIN_UNGUESSABLE_TOKEN_LENGTH;

/** Aligns the tunnel with the config once the server listens on `port`. Never throws. */
export async function syncTunnel(config: DaemonConfig, tunnel: TunnelControl, port: number): Promise<void> {
  try {
    if (config.remoteAccess !== false && activeRemoteTunnel(config) && hasStrongToken(config)) {
      const { state, error } = await tunnel.start(port);
      if (state === 'failed') console.warn(`[tunnel] ${error}`);
      return;
    }
    if (config.remoteAccess !== false && activeRemoteTunnel(config)) {
      console.warn('[tunnel] Not started: the auth token is too short.');
    }
    // Without our state file the unit may belong to another instance.
    if (tunnel.hasState()) await tunnel.stop();
  } catch (err) {
    console.warn(`[tunnel] ${(err as Error).message}`);
  }
}

export const APK_FALLBACK_URL = 'https://github.com/frr0/tillr/releases/latest';

const DEFAULT_APK = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../mobile/android/app/build/outputs/apk/debug/app-debug.apk',
);

/** Returns the most recently modified existing regular file among `candidates` (defaults to cached prebuilt APK and local debug build), or null. */
export function resolveApkPath(candidates?: readonly string[]): string | null {
  const list = candidates ?? [prebuiltApkFile(), DEFAULT_APK];
  let best: string | null = null;
  let bestMtime = -Infinity;
  for (const p of list) {
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.mtimeMs > bestMtime) {
        best = p;
        bestMtime = st.mtimeMs;
      }
    } catch {
      // Missing or unreadable candidate.
    }
  }
  return best;
}

async function defaultQr(uri: string): Promise<{ png: string; text: string }> {
  const { default: QRCode } = await import('qrcode');
  const png = (await QRCode.toBuffer(uri, { type: 'png', margin: 1, width: 320 })).toString('base64');
  const text = await QRCode.toString(uri, { type: 'utf8' });
  return { png, text };
}

function readUnitFile(unitPath: string): string | null {
  try {
    return decodeText(fs.readFileSync(unitPath));
  } catch {
    return null;
  }
}

export function createRemoteAccessController(deps: RemoteAccessDeps): RemoteAccessController {
  const { config } = deps;
  const platform = deps.platform ?? process.platform;
  const detect = deps.detectTailscaleIp ?? defaultDetectTailscaleIpAsync;
  const run = deps.run ?? defaultRunner;
  /** Resolved per operation so a unit installed or removed after startup is picked up. */
  const manager = (): ServiceManager =>
    getServiceManager(platform, {
      ...deps.serviceOptions,
      run,
      spawnDetached: deps.spawnDetached ?? defaultSpawnDetached,
      ...(deps.unitPath ? { unitPath: deps.unitPath, plistPath: deps.unitPath } : {}),
    });
  const resolveUnit = (): { svc: ServiceManager; unitPath: string; SERVICE_NAME: string } => {
    const svc = manager();
    return { svc, unitPath: svc.unitPath(), SERVICE_NAME: svc.serviceName() };
  };
  const readUnit = deps.readUnit ?? readUnitFile;
  const save = deps.saveConfig ?? saveConfigAtomic;
  const apkAvailable =
    deps.apkAvailable ?? (() => resolveApkPath(deps.apkPath ? [deps.apkPath] : deps.apkPaths) !== null);
  const makeQr = deps.makeQr ?? defaultQr;
  const scheduleExit =
    deps.scheduleExit ??
    (() =>
      void setTimeout(() => {
        if (deps.onExit) deps.onExit();
        else if (platform === 'win32') process.exit(0);
        else process.kill(process.pid, 'SIGTERM');
      }, 1000));
  const delay = deps.detachedDelaySec ?? 4;
  const supported = platform === 'linux' || platform === 'darwin' || platform === 'win32';

  const assertLocal = (ip: string): void => {
    const canonical = (a: string): string => {
      const bare = a.split('%')[0];
      return bare.includes(':') ? new URL(`http://[${bare}]`).hostname.slice(1, -1) : bare;
    };
    const all = Object.values((deps.networkInterfaces ?? os.networkInterfaces)()).flat();
    if (!all.some((i) => i && canonical(i.address) === ip)) {
      throw new RemoteAccessError('address-not-local', `${ip} is not assigned to any network interface of this machine.`);
    }
  };
  /** The host to persist when remote access is served as `address` (null: Tailscale). */
  const hostFor = async (address: string | null): Promise<string> => {
    if (address?.startsWith('https://')) return LOOPBACK_HOST;
    if (address) {
      assertLocal(address);
      return address;
    }
    const ip = await detect();
    if (!ip) throw new RemoteAccessError('tailscale-not-detected', 'Tailscale is not running or has no IPv4 address on this machine.');
    return ip;
  };

  const persist = (): void => {
    if (deps.configPath) save(deps.configPath, config);
  };
  /** Returns a function that puts the remote access settings back. */
  const snapshot = (): (() => void) => {
    const { host, remoteAccess, remoteAddress, remoteTunnel } = config;
    return () => {
      Object.assign(config, { host, remoteAccess, remoteAddress, remoteTunnel });
      if (remoteAccess === undefined) delete config.remoteAccess;
      if (remoteAddress === undefined) delete config.remoteAddress;
      if (remoteTunnel === undefined) delete config.remoteTunnel;
    };
  };

  let defaultTunnel: TunnelControl | undefined;
  const tunnel = (): TunnelControl => deps.tunnel ?? (defaultTunnel ??= new TunnelManager({ run, platform }));
  const port = deps.port ?? (() => config.port);
  const remoteOn = (): boolean => config.remoteAccess !== false && !deps.localOnly;
  const assertStrongToken = (): void => {
    if (hasStrongToken(config)) return;
    throw new RemoteAccessError(
      'weak-token',
      `The tunnel makes this PC reachable from the internet: use an auth token of at least ${MIN_UNGUESSABLE_TOKEN_LENGTH} characters.`,
    );
  };
  const assertTunnelUsable = async (): Promise<void> => {
    const { state } = await tunnel().status();
    if (state === 'unsupported') {
      throw new RemoteAccessError('unsupported-platform', 'Quick tunnels are not supported on this platform.');
    }
    if (state === 'not_installed' || state === 'downloading') {
      throw new RemoteAccessError('tunnel-not-installed', 'Install cloudflared first.');
    }
    assertStrongToken();
  };
  const unitState = (svc: ServiceManager, unitPath: string): { state: RemoteServiceState; content: string | null } => {
    if (!supported) return { state: 'not-installed', content: null };
    const content = readUnit(unitPath);
    if (content === null) return { state: 'not-installed', content };
    return { state: svc.isManaged(content) ? 'inactive' : 'external', content };
  };

  // Serializes toggles: one in flight at a time, and none after a handoff has been scheduled.
  let busy = false;
  let handoffScheduled = false;
  const exclusive = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (busy || handoffScheduled) throw new RemoteAccessError('busy', 'A remote access change is already in progress.');
    busy = true;
    try {
      return await fn();
    } finally {
      busy = false;
    }
  };

  const handoff = async (svc: ServiceManager, isService: boolean): Promise<void> => {
    if (isService) {
      await svc.scheduleRestart(delay);
    } else {
      await svc.scheduleStart(delay);
      scheduleExit();
    }
    handoffScheduled = true;
  };

  /** Switches to the Cloudflare tunnel, or to `address` (null: Tailscale). */
  const change = async (next: { tunnel: 'cloudflare' } | { address: string | null }): Promise<RemoteAccessResult> => {
    if (!supported) throw new RemoteAccessError('unsupported-platform', 'Remote access setup is only supported on Linux, macOS, and Windows.');
    const address = 'address' in next ? next.address : null;
    const toTunnel = 'tunnel' in next;
    const { svc, SERVICE_NAME, unitPath } = resolveUnit();
    const { state } = unitState(svc, unitPath);
    const enabled = state === 'inactive' && config.remoteAccess !== false && (await svc.queryState()).enabled;
    if (state === 'external' && address && !address.startsWith('https://') && ![address, '0.0.0.0', '::'].includes(config.host)) {
      throw new RemoteAccessError('managed-externally', `${SERVICE_NAME} was not written by tillr; set its host to ${address} first.`);
    }
    if (toTunnel && enabled) await assertTunnelUsable();
    const wasTunnel = activeRemoteTunnel(config) !== null;
    const leaving = !toTunnel && (wasTunnel || tunnel().hasState());
    // Clearing an unset or ignored (invalid) address changes nothing, so a hand-written host is left alone.
    const rebind = enabled && (toTunnel || wasTunnel || address !== null || activeRemoteAddress(config) !== null);
    const host = !rebind ? config.host : toTunnel ? LOOPBACK_HOST : await hostFor(address);
    const restarting = rebind && host !== bindHostFor(config);
    const isService = restarting && (await svc.isCurrentProcessService());
    const restore = snapshot();
    config.host = host;
    if (toTunnel) config.remoteTunnel = 'cloudflare';
    else {
      delete config.remoteTunnel;
      if (address) config.remoteAddress = address;
      else delete config.remoteAddress;
    }
    try {
      persist();
    } catch (err) {
      restore();
      throw err;
    }
    if (leaving) {
      try {
        await tunnel().stop();
      } catch (err) {
        restore();
        persist();
        throw err;
      }
    }
    if (restarting) await handoff(svc, isService);
    else if (toTunnel && enabled && !deps.localOnly) await tunnel().start(port());
    return { accepted: true as const, enabled, restarting };
  };

  return {
    async status() {
      const tailscaleIp = await detect();
      let state: RemoteServiceState = 'not-installed';
      let enabled = false;
      if (supported) {
        const { svc, unitPath } = resolveUnit();
        state = unitState(svc, unitPath).state;
        if (state === 'inactive') {
          const q = await svc.queryState();
          if (q.active) state = 'active';
          enabled = q.enabled;
        }
      }
      const tunnelStatus = await tunnel().status();
      const tunneled = activeRemoteTunnel(config);
      const tunnelUrl = remoteOn() ? tunnelStatus.url : null;
      const endpoint = !tunneled
        ? resolveEndpoint(config, tailscaleIp)
        : tunnelUrl
          ? { scheme: 'https' as const, host: new URL(tunnelUrl).hostname, port: 443 }
          : null;
      const pairingUri = endpoint ? formatPairingUri({ ...endpoint, token: config.authToken }) : null;
      const qr = pairingUri ? await makeQr(pairingUri) : null;
      const available = apkAvailable();
      return {
        supported,
        service: state,
        enabled,
        tailscaleIp,
        host: config.host,
        port: config.port,
        address: activeRemoteAddress(config),
        transport: tunneled ?? (activeRemoteAddress(config) ? ('custom' as const) : ('tailscale' as const)),
        tunnel: tunnelStatus,
        pairingUri,
        qrPng: qr?.png ?? null,
        qrText: qr?.text ?? null,
        apkUrl: endpoint ? (available ? `${endpointUrl(endpoint)}/api/apk` : APK_FALLBACK_URL) : null,
        apkAvailable: available,
        localOnly: deps.localOnly,
      };
    },

    enable: () => exclusive(async () => {
      if (!supported) throw new RemoteAccessError('unsupported-platform', 'Remote access setup is only supported on Linux, macOS, and Windows.');
      const { svc, SERVICE_NAME, unitPath } = resolveUnit();
      const tunneled = activeRemoteTunnel(config);
      if (tunneled) await assertTunnelUsable();
      const host = tunneled ? LOOPBACK_HOST : await hostFor(activeRemoteAddress(config));
      if (unitState(svc, unitPath).state === 'external') {
        throw new RemoteAccessError('managed-externally', `${SERVICE_NAME} exists but was not written by tillr; it is left untouched.`);
      }
      const isService = await svc.isCurrentProcessService();
      const execStart = (deps.execStart ?? resolveExecStart)();
      const pathEnv = process.env.PATH ?? '';
      if (deps.installUnit) await deps.installUnit(execStart);
      else await svc.install({ execStart, pathEnv, start: false });
      config.host = host;
      config.remoteAccess = true;
      persist();
      await handoff(svc, isService);
      return { accepted: true as const, enabled: true };
    }),

    disable: () => exclusive(async () => {
      if (!supported) throw new RemoteAccessError('unsupported-platform', 'Remote access setup is only supported on Linux, macOS, and Windows.');
      const { svc, SERVICE_NAME, unitPath } = resolveUnit();
      const { state } = unitState(svc, unitPath);
      if (state === 'external') {
        throw new RemoteAccessError('managed-externally', `${SERVICE_NAME} exists but was not written by tillr; it is left untouched.`);
      }
      const isService = state === 'inactive' && (await svc.isCurrentProcessService());
      const restore = snapshot();
      config.remoteAccess = false;
      try {
        persist();
      } catch (err) {
        restore();
        throw err;
      }
      try {
        if (activeRemoteTunnel(config) || tunnel().hasState()) await tunnel().stop();
      } catch (err) {
        restore();
        persist();
        throw err;
      }
      if (state === 'inactive') {
        await svc.scheduleUninstall(delay);
      }
      // A manually started daemon still serves the Tailscale bind: stop it so a restart honours the flag.
      if (!isService && !deps.localOnly) scheduleExit();
      if (isService || !deps.localOnly) {
        // This process is going away: refuse further toggles until it does.
        handoffScheduled = true;
      } else if (state === 'inactive') {
        // A local-only daemon survives: only block until the detached cleanup has run.
        handoffScheduled = true;
        setTimeout(() => { handoffScheduled = false; }, 8000).unref();
      }
      return { accepted: true as const, enabled: false };
    }),

    setAddress: (input) => exclusive(async () => {
      let address: string | null;
      try {
        address = parseRemoteAddress(input ?? '');
      } catch (err) {
        throw new RemoteAccessError('invalid-address', (err as Error).message);
      }
      return change({ address });
    }),

    setTransport: (transport) => exclusive(async () => {
      if (transport === 'cloudflare') return change({ tunnel: 'cloudflare' });
      if (transport === 'tailscale') return change({ address: null });
      const address = activeRemoteAddress(config);
      if (!address) throw new RemoteAccessError('invalid-address', 'No valid custom address is saved.');
      return change({ address });
    }),

    async tunnelAction(action) {
      if (action === 'install') return tunnel().install();
      if (action === 'cancel') return tunnel().cancelInstall();
      return exclusive(async () => {
        if (!activeRemoteTunnel(config) || !remoteOn()) {
          throw new RemoteAccessError('tunnel-not-selected', 'Turn on remote access with the Cloudflare tunnel first.');
        }
        assertStrongToken();
        // Starting an active tunnel on the same port does nothing.
        await tunnel().stop();
        return tunnel().start(port());
      });
    },
  };
}
