import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatPairingUri } from '@tillr/shared';
import { resolveExecStart } from './cli.js';
import { defaultDetectTailscaleIpAsync, saveConfigAtomic, type DaemonConfig } from './config.js';
import { createLinuxServiceManager, defaultRunner, isTillrManagedUnit, linuxUnitPath, serviceNameForUnitPath } from './platform/linux.js';
import type { CommandRunner } from './platform/types.js';

export type RemoteServiceState = 'not-installed' | 'active' | 'inactive' | 'external';

export interface RemoteAccessStatus {
  /** False on platforms without service management (anything but Linux). */
  supported: boolean;
  /** `external` = a tillr-daemon.service (or legacy helm-daemon.service) exists that tillr did not write; it is never touched. */
  service: RemoteServiceState;
  /** A tillr-managed unit is installed and enabled. */
  enabled: boolean;
  tailscaleIp: string | null;
  host: string;
  port: number;
  /** Only set when a Tailscale IP is available. */
  pairingUri: string | null;
  /** QR code of `pairingUri` as a base64 PNG, WITHOUT the `data:image/png;base64,` prefix. */
  qrPng: string | null;
  /** QR code of `pairingUri` rendered with unicode block characters. */
  qrText: string | null;
  /** APK download URL; the HTTP route appends a reusable `ticket` query param. Null without a Tailscale IP. */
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
}

export type RemoteAccessErrorCode = 'unsupported-platform' | 'tailscale-not-detected' | 'managed-externally' | 'busy';

export class RemoteAccessError extends Error {
  readonly status = 409;
  constructor(readonly code: RemoteAccessErrorCode, message: string) {
    super(message);
    this.name = 'RemoteAccessError';
  }
}

export interface RemoteAccessController {
  status(): Promise<RemoteAccessStatus>;
  enable(): Promise<RemoteAccessResult>;
  disable(): Promise<RemoteAccessResult>;
}

export interface RemoteAccessDeps {
  config: DaemonConfig;
  configPath?: string;
  localOnly: boolean;
  platform?: NodeJS.Platform;
  detectTailscaleIp?: () => string | null | Promise<string | null>;
  run?: CommandRunner;
  unitPath?: string;
  readUnit?: (unitPath: string) => string | null;
  saveConfig?: (configPath: string, config: DaemonConfig) => void;
  /** Writes (without starting) the tillr unit. Defaults to the Linux service manager. */
  installUnit?: (execStart: string[]) => Promise<void>;
  execStart?: () => string[];
  apkPath?: string;
  apkAvailable?: () => boolean;
  makeQr?: (uri: string) => Promise<{ png: string; text: string }>;
  /** Terminates this process shortly after the HTTP response (default: SIGTERM to self). */
  scheduleExit?: () => void;
  /** Seconds before the detached systemd job fires. Must exceed the exit delay. */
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
    return fs.readFileSync(unitPath, 'utf8');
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
  const resolveUnit = (): { unitPath: string; SERVICE_NAME: string } => {
    const unitPath = deps.unitPath ?? linuxUnitPath();
    return { unitPath, SERVICE_NAME: serviceNameForUnitPath(unitPath) };
  };
  const readUnit = deps.readUnit ?? readUnitFile;
  const save = deps.saveConfig ?? saveConfigAtomic;
  const apkPath = deps.apkPath ?? DEFAULT_APK;
  const apkAvailable = deps.apkAvailable ?? (() => fs.existsSync(apkPath));
  const makeQr = deps.makeQr ?? defaultQr;
  const scheduleExit = deps.scheduleExit ?? (() => void setTimeout(() => process.kill(process.pid, 'SIGTERM'), 1000));
  const delay = deps.detachedDelaySec ?? 4;
  const supported = platform === 'linux';

  const persist = (): void => {
    if (deps.configPath) save(deps.configPath, config);
  };
  const systemctl = (...args: string[]) => run('systemctl', ['--user', ...args]);
  /** Runs a command from a transient systemd unit, outside this process's cgroup. */
  const detached = async (cmd: string[]): Promise<void> => {
    const r = await run('systemd-run', ['--user', `--on-active=${delay}s`, '--collect', '--quiet', '--', ...cmd]);
    if (r.code !== 0) throw new Error(`systemd-run failed: ${(r.stderr || r.stdout).trim()}`);
  };

  const unitState = (unitPath: string): { state: RemoteServiceState; content: string | null } => {
    if (!supported) return { state: 'not-installed', content: null };
    const content = readUnit(unitPath);
    if (content === null) return { state: 'not-installed', content };
    return { state: isTillrManagedUnit(content) ? 'inactive' : 'external', content };
  };

  const isThisProcessTheService = async (SERVICE_NAME: string): Promise<boolean> => {
    const r = await systemctl('show', '--property=MainPID', '--value', SERVICE_NAME);
    return r.code === 0 && r.stdout.trim() === String(process.pid);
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

  return {
    async status() {
      const { SERVICE_NAME, unitPath } = resolveUnit();
      const tailscaleIp = await detect();
      let { state } = unitState(unitPath);
      let enabled = false;
      if (state === 'inactive') {
        const active = (await systemctl('is-active', SERVICE_NAME)).stdout.trim() === 'active';
        if (active) state = 'active';
        enabled = (await systemctl('is-enabled', SERVICE_NAME)).stdout.trim() === 'enabled';
      }
      const pairingUri = tailscaleIp ? formatPairingUri({ host: tailscaleIp, port: config.port, token: config.authToken }) : null;
      const qr = pairingUri ? await makeQr(pairingUri) : null;
      return {
        supported,
        service: state,
        enabled,
        tailscaleIp,
        host: config.host,
        port: config.port,
        pairingUri,
        qrPng: qr?.png ?? null,
        qrText: qr?.text ?? null,
        apkUrl: tailscaleIp ? `http://${tailscaleIp}:${config.port}/api/apk` : null,
        apkAvailable: apkAvailable(),
        localOnly: deps.localOnly,
      };
    },

    enable: () => exclusive(async () => {
      if (!supported) throw new RemoteAccessError('unsupported-platform', 'Remote access setup is only supported on Linux.');
      const { SERVICE_NAME, unitPath } = resolveUnit();
      const ip = await detect();
      if (!ip) throw new RemoteAccessError('tailscale-not-detected', 'Tailscale is not running or has no IPv4 address on this machine.');
      if (unitState(unitPath).state === 'external') {
        throw new RemoteAccessError('managed-externally', `${SERVICE_NAME} exists but was not written by tillr; it is left untouched.`);
      }
      const isService = await isThisProcessTheService(SERVICE_NAME);
      const execStart = (deps.execStart ?? resolveExecStart)();
      const pathEnv = process.env.PATH ?? '';
      if (deps.installUnit) await deps.installUnit(execStart);
      else await createLinuxServiceManager({ run, unitPath }).install({ execStart, pathEnv, start: false });
      config.host = ip;
      config.remoteAccess = true;
      persist();
      if (isService) {
        await detached(['systemctl', '--user', 'restart', SERVICE_NAME]);
      } else {
        await detached(['systemctl', '--user', 'start', SERVICE_NAME]);
        scheduleExit();
      }
      handoffScheduled = true;
      return { accepted: true as const, enabled: true };
    }),

    disable: () => exclusive(async () => {
      if (!supported) throw new RemoteAccessError('unsupported-platform', 'Remote access setup is only supported on Linux.');
      const { SERVICE_NAME, unitPath } = resolveUnit();
      const { state } = unitState(unitPath);
      if (state === 'external') {
        throw new RemoteAccessError('managed-externally', `${SERVICE_NAME} exists but was not written by tillr; it is left untouched.`);
      }
      const isService = state === 'inactive' && (await isThisProcessTheService(SERVICE_NAME));
      config.remoteAccess = false;
      persist();
      if (state === 'inactive') {
        const script =
          'systemctl --user disable --now "$1"; rm -f "$2"; systemctl --user daemon-reload';
        await detached(['/bin/sh', '-c', script, 'sh', SERVICE_NAME, unitPath]);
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
  };
}
