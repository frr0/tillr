import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatPairingUri } from '@tillr/shared';
import { resolveExecStart } from './cli.js';
import {
  activeRemoteAddress,
  bindHostFor,
  defaultDetectTailscaleIpAsync,
  endpointUrl,
  parseRemoteAddress,
  resolveEndpoint,
  saveConfigAtomic,
  type DaemonConfig,
} from './config.js';
import { LOOPBACK_HOST } from './bind.js';
import { getServiceManager } from './platform/index.js';
import { defaultRunner, defaultSpawnDetached } from './platform/runner.js';
import type { CommandRunner, DetachedSpawner, ServiceManager } from './platform/types.js';
import type { DarwinServiceOptions } from './platform/darwin.js';
import type { LinuxServiceOptions } from './platform/linux.js';
import { decodeText, type Win32ServiceOptions } from './platform/win32.js';

export type RemoteServiceState = 'not-installed' | 'active' | 'inactive' | 'external';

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
  /** The configured remote address; null means Tailscale. */
  address: string | null;
  /** Only set when a remote address is configured or a Tailscale IP is available. */
  pairingUri: string | null;
  /** QR code of `pairingUri` as a base64 PNG, WITHOUT the `data:image/png;base64,` prefix. */
  qrPng: string | null;
  /** QR code of `pairingUri` rendered with unicode block characters. */
  qrText: string | null;
  /** APK download URL; the HTTP route appends a reusable `ticket` query param. Null without a remote address or a Tailscale IP. */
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
  /** Set by `setAddress`: the daemon is restarting to change what it binds. */
  restarting?: boolean;
}

export type RemoteAccessErrorCode =
  | 'unsupported-platform'
  | 'tailscale-not-detected'
  | 'managed-externally'
  | 'busy'
  | 'invalid-address'
  | 'address-not-local';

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
  apkAvailable?: () => boolean;
  makeQr?: (uri: string) => Promise<{ png: string; text: string }>;
  /** Terminates this process shortly after the HTTP response (default: `onExit`, else `process.exit(0)` on Windows or SIGTERM on POSIX). */
  scheduleExit?: () => void;
  /** Graceful shutdown hook used by the default `scheduleExit` (avoids abrupt SIGTERM termination on Windows). */
  onExit?: () => void;
  /** Seconds before the detached restart job fires. Must exceed the exit delay. */
  detachedDelaySec?: number;
}

const DEFAULT_APK = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../mobile/android/app/build/outputs/apk/debug/app-debug.apk',
);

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
  const apkPath = deps.apkPath ?? DEFAULT_APK;
  const apkAvailable = deps.apkAvailable ?? (() => fs.existsSync(apkPath));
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
      const endpoint = resolveEndpoint(config, tailscaleIp);
      const pairingUri = endpoint ? formatPairingUri({ ...endpoint, token: config.authToken }) : null;
      const qr = pairingUri ? await makeQr(pairingUri) : null;
      return {
        supported,
        service: state,
        enabled,
        tailscaleIp,
        host: config.host,
        port: config.port,
        address: activeRemoteAddress(config),
        pairingUri,
        qrPng: qr?.png ?? null,
        qrText: qr?.text ?? null,
        apkUrl: endpoint ? `${endpointUrl(endpoint)}/api/apk` : null,
        apkAvailable: apkAvailable(),
        localOnly: deps.localOnly,
      };
    },

    enable: () => exclusive(async () => {
      if (!supported) throw new RemoteAccessError('unsupported-platform', 'Remote access setup is only supported on Linux, macOS, and Windows.');
      const { svc, SERVICE_NAME, unitPath } = resolveUnit();
      const host = await hostFor(activeRemoteAddress(config));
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
      config.remoteAccess = false;
      persist();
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
      if (!supported) throw new RemoteAccessError('unsupported-platform', 'Remote access setup is only supported on Linux, macOS, and Windows.');
      const { svc, SERVICE_NAME, unitPath } = resolveUnit();
      const { state } = unitState(svc, unitPath);
      const enabled = state === 'inactive' && config.remoteAccess !== false && (await svc.queryState()).enabled;
      if (state === 'external' && address && !address.startsWith('https://') && ![address, '0.0.0.0', '::'].includes(config.host)) {
        throw new RemoteAccessError('managed-externally', `${SERVICE_NAME} was not written by tillr; set its host to ${address} first.`);
      }
      // Clearing an unset or ignored (invalid) address changes nothing, so a hand-written host is left alone.
      const rebind = enabled && (address !== null || activeRemoteAddress(config) !== null);
      const host = rebind ? await hostFor(address) : config.host;
      const restarting = rebind && host !== bindHostFor(config);
      const isService = restarting && (await svc.isCurrentProcessService());
      const previous = { host: config.host, remoteAddress: config.remoteAddress };
      config.host = host;
      if (address) config.remoteAddress = address;
      else delete config.remoteAddress;
      try {
        persist();
      } catch (err) {
        config.host = previous.host;
        if (previous.remoteAddress === undefined) delete config.remoteAddress;
        else config.remoteAddress = previous.remoteAddress;
        throw err;
      }
      if (restarting) await handoff(svc, isService);
      return { accepted: true as const, enabled, restarting };
    }),
  };
}
