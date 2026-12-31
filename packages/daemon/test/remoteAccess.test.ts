import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DaemonConfig } from '../src/config.js';
import {
  APK_FALLBACK_URL,
  createRemoteAccessController,
  RemoteAccessError,
  resolveApkPath,
  syncTunnel,
  type RemoteAccessDeps,
} from '../src/remoteAccess.js';
import { TunnelError, type TunnelStatus } from '../src/tunnel.js';
import { resolveTailscaleBin, MAC_TAILSCALE_APP_CLI } from '../src/config.js';
import { renderPlist } from '../src/platform/darwin.js';
import { isTillrManagedUnit, renderUnit, UNIT_MARKER } from '../src/platform/linux.js';
import { encodeUtf16, renderTaskXml } from '../src/platform/win32.js';
import { buildServer } from '../src/server.js';
import { SessionManager } from '../src/sessions/sessionManager.js';

const HELM_UNIT = renderUnit({ execStart: ['/usr/bin/helm-daemon', 'serve'], pathEnv: '/usr/bin' });
const EXTERNAL_UNIT = '[Unit]\nDescription=My own daemon\n[Service]\nExecStart=/opt/x\n';

function fakeTunnel(initial: TunnelStatus['state'] = 'stopped', hasState = false) {
  const t = {
    current: initial,
    stateFile: hasState,
    url: 'https://blue-sky-1.trycloudflare.com',
    log: [] as string[],
  };
  const report = async (): Promise<TunnelStatus> => ({
    state: t.current,
    url: t.current === 'ready' ? t.url : null,
    downloadBytes: 0,
    downloadedBytes: 0,
  });
  const api = {
    status: vi.fn(report),
    install: vi.fn(async () => ((t.current = 'downloading'), report())),
    cancelInstall: vi.fn(async () => ((t.current = 'not_installed'), report())),
    start: vi.fn(async (port: number) => {
      t.log.push(`start ${port}`);
      t.current = 'starting';
      t.stateFile = true;
      return report();
    }),
    stop: vi.fn(async () => {
      t.log.push('stop');
      t.current = 'stopped';
      t.stateFile = false;
      return report();
    }),
    hasState: () => t.stateFile,
  };
  return Object.assign(t, { api });
}

function setup(over: Partial<RemoteAccessDeps> & { unit?: string | null; mainPid?: string; active?: string; enabledOut?: string } = {}) {
  const config: DaemonConfig = { host: '127.0.0.1', port: 7890, authToken: 'tok', projectsRoot: '/tmp' };
  const calls: string[][] = [];
  const exit = vi.fn();
  const save = vi.fn();
  const install = vi.fn(async () => {});
  const run = vi.fn(async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    if (args.includes('show')) return { code: 0, stdout: `${over.mainPid ?? '0'}\n`, stderr: '' };
    if (args.includes('is-active')) return { code: 0, stdout: over.active ?? 'inactive', stderr: '' };
    if (args.includes('is-enabled')) return { code: 0, stdout: over.enabledOut ?? 'disabled', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  });
  const tunnel = fakeTunnel();
  const ctl = createRemoteAccessController({
    tunnel: tunnel.api,
    config,
    configPath: '/cfg.json',
    localOnly: false,
    platform: 'linux',
    detectTailscaleIp: () => '100.64.0.5',
    run,
    unitPath: '/u/tillr-daemon.service',
    readUnit: () => (over.unit === undefined ? null : over.unit),
    saveConfig: save,
    installUnit: install,
    execStart: () => ['/usr/bin/helm-daemon', 'serve'],
    apkAvailable: () => true,
    makeQr: async () => ({ png: 'PNG64', text: 'QRTXT' }),
    scheduleExit: exit,
    ...over,
  });
  return { ctl, config, calls, exit, save, install, run, tunnel };
}

describe('unit marker', () => {
  it('is written by renderUnit and detected', () => {
    expect(HELM_UNIT.split('\n')[0]).toBe(UNIT_MARKER);
    expect(isTillrManagedUnit(HELM_UNIT)).toBe(true);
    expect(isTillrManagedUnit(`${UNIT_MARKER}\n[Unit]\n`)).toBe(true);
    expect(isTillrManagedUnit('[Unit]\nDescription=tillr daemon\n')).toBe(true); // pre-marker tillr unit
    expect(isTillrManagedUnit(EXTERNAL_UNIT)).toBe(false);
  });

  it('still recognises legacy helm-daemon units (marker and pre-marker description)', () => {
    expect(isTillrManagedUnit('# Managed by helm-daemon\n[Unit]\n')).toBe(true);
    expect(isTillrManagedUnit('[Unit]\nDescription=Helm daemon\n')).toBe(true);
  });
});

describe('remote access status', () => {
  it('reports pairing data when tailscale is available', async () => {
    const { ctl } = setup({ unit: null });
    const s = await ctl.status();
    expect(s).toMatchObject({
      supported: true, service: 'not-installed', enabled: false, tailscaleIp: '100.64.0.5', host: '127.0.0.1',
      port: 7890, qrPng: 'PNG64', qrText: 'QRTXT', apkUrl: 'http://100.64.0.5:7890/api/apk', apkAvailable: true, localOnly: false,
    });
    expect(s.pairingUri).toContain('100.64.0.5');
  });

  it('returns the fallback releases URL when no APK is available', async () => {
    const { ctl } = setup({ unit: null, apkAvailable: () => false });
    const s = await ctl.status();
    expect(s).toMatchObject({ apkAvailable: false, apkUrl: APK_FALLBACK_URL });
  });

  it('omits pairing data without tailscale', async () => {
    const { ctl } = setup({ unit: null, detectTailscaleIp: () => null });
    const s = await ctl.status();
    expect([s.tailscaleIp, s.pairingUri, s.qrPng, s.qrText, s.apkUrl]).toEqual([null, null, null, null, null]);
  });

  it('distinguishes active, inactive and external services', async () => {
    expect((await setup({ unit: HELM_UNIT, active: 'active', enabledOut: 'enabled' }).ctl.status())).toMatchObject({ service: 'active', enabled: true });
    expect((await setup({ unit: HELM_UNIT }).ctl.status())).toMatchObject({ service: 'inactive', enabled: false });
    expect((await setup({ unit: EXTERNAL_UNIT }).ctl.status())).toMatchObject({ service: 'external', enabled: false });
  });

  it('is unsupported off Linux, macOS, and Windows', async () => {
    const { ctl, run } = setup({ platform: 'freebsd' });
    expect(await ctl.status()).toMatchObject({ supported: false, service: 'not-installed' });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('remote access enable', () => {
  it('rejects unsupported platforms, missing tailscale and external units with 409 codes', async () => {
    await expect(setup({ platform: 'freebsd' }).ctl.enable()).rejects.toMatchObject({ status: 409, code: 'unsupported-platform' });
    await expect(setup({ detectTailscaleIp: () => null }).ctl.enable()).rejects.toMatchObject({ code: 'tailscale-not-detected' });
    const ext = setup({ unit: EXTERNAL_UNIT });
    await expect(ext.ctl.enable()).rejects.toBeInstanceOf(RemoteAccessError);
    await expect(ext.ctl.enable()).rejects.toMatchObject({ code: 'managed-externally' });
    expect(ext.install).not.toHaveBeenCalled();
    expect(ext.save).not.toHaveBeenCalled();
  });

  it('installs, persists, schedules a detached start and exits when not the service', async () => {
    const t = setup({ unit: null });
    expect(await t.ctl.enable()).toEqual({ accepted: true, enabled: true });
    expect(t.install).toHaveBeenCalledWith(['/usr/bin/helm-daemon', 'serve']);
    expect(t.config).toMatchObject({ host: '100.64.0.5', remoteAccess: true });
    expect(t.save).toHaveBeenCalledWith('/cfg.json', t.config);
    const sr = t.calls.find((c) => c[0] === 'systemd-run')!;
    expect(sr.join(' ')).toContain('systemctl --user start tillr-daemon.service');
    expect(t.exit).toHaveBeenCalledOnce();
  });

  it('restarts detached without exiting when this process is the service', async () => {
    const t = setup({ unit: HELM_UNIT, mainPid: String(process.pid) });
    await t.ctl.enable();
    expect(t.calls.find((c) => c[0] === 'systemd-run')!.join(' ')).toContain('systemctl --user restart tillr-daemon.service');
    expect(t.exit).not.toHaveBeenCalled();
  });
});

describe('remote address', () => {
  const lan = () => ({ eth0: [{ address: '192.168.1.5' }, { address: 'fd00:0::1' }] }) as never;
  const managed = (over: Parameters<typeof setup>[0] = {}) =>
    setup({ unit: HELM_UNIT, mainPid: String(process.pid), enabledOut: 'enabled', networkInterfaces: lan, detectTailscaleIp: () => null, ...over });

  it('drives status without Tailscale, for https and for an IP', async () => {
    const https = setup({ unit: null, detectTailscaleIp: () => null });
    https.config.remoteAddress = 'https://pc.example.com';
    expect(await https.ctl.status()).toMatchObject({
      address: 'https://pc.example.com', pairingUri: 'tillrs://pc.example.com?token=tok', apkUrl: 'https://pc.example.com/api/apk',
    });
    const ip = setup({ unit: null, detectTailscaleIp: () => null });
    ip.config.remoteAddress = 'fd00::1';
    expect(await ip.ctl.status()).toMatchObject({ pairingUri: 'tillr://[fd00::1]:7890?token=tok', apkUrl: 'http://[fd00::1]:7890/api/apk' });
    expect((await setup({ unit: null }).ctl.status()).address).toBeNull();
  });

  it('enable binds loopback for https and a local IP otherwise, without Tailscale', async () => {
    const https = managed({ unit: null });
    https.config.remoteAddress = 'https://pc.example.com';
    await https.ctl.enable();
    expect(https.config).toMatchObject({ host: '127.0.0.1', remoteAccess: true });
    for (const address of ['192.168.1.5', 'fd00::1']) {
      const ip = managed({ unit: null });
      ip.config.remoteAddress = address;
      await ip.ctl.enable();
      expect(ip.config.host).toBe(address);
    }
    const away = managed({ unit: null });
    away.config.remoteAddress = '10.0.0.9';
    await expect(away.ctl.enable()).rejects.toMatchObject({ status: 409, code: 'address-not-local' });
    expect(away.save).not.toHaveBeenCalled();
  });

  it('only saves when remote access is off or no unit is managed', async () => {
    const off = managed();
    off.config.remoteAccess = false;
    for (const t of [managed({ unit: null }), managed({ enabledOut: 'disabled' }), off]) {
      expect(await t.ctl.setAddress('10.0.0.9')).toEqual({ accepted: true, enabled: false, restarting: false });
      expect(t.config).toMatchObject({ host: '127.0.0.1', remoteAddress: '10.0.0.9' });
      expect(t.save).toHaveBeenCalledOnce();
      expect(t.calls.some((c) => c[0] === 'systemd-run')).toBe(false);
    }
  });

  it('restarts only when the bind host changes', async () => {
    const same = managed();
    expect(await same.ctl.setAddress('https://pc.example.com/')).toEqual({ accepted: true, enabled: true, restarting: false });
    expect(same.config.remoteAddress).toBe('https://pc.example.com');
    const moved = managed();
    expect(await moved.ctl.setAddress('192.168.1.5')).toEqual({ accepted: true, enabled: true, restarting: true });
    expect(moved.config.host).toBe('192.168.1.5');
    expect(moved.calls.find((c) => c[0] === 'systemd-run')!.join(' ')).toContain('restart tillr-daemon.service');
    await expect(moved.ctl.setAddress(null)).rejects.toMatchObject({ code: 'busy' });
  });

  it('refuses invalid, non-local and Tailscale-less clears without saving', async () => {
    const t = managed();
    await expect(t.ctl.setAddress('http://x')).rejects.toMatchObject({ status: 400, code: 'invalid-address' });
    await expect(t.ctl.setAddress('10.0.0.9')).rejects.toMatchObject({ code: 'address-not-local' });
    t.config.remoteAddress = 'https://pc.example.com';
    await expect(t.ctl.setAddress(null)).rejects.toMatchObject({ code: 'tailscale-not-detected' });
    expect(t.save).not.toHaveBeenCalled();
    expect(t.config.remoteAddress).toBe('https://pc.example.com');
  });

  it('clearing goes back to the Tailscale IP, and is a no-op when already unset', async () => {
    const t = managed({ detectTailscaleIp: () => '100.64.0.5' });
    t.config.remoteAddress = 'https://pc.example.com';
    expect(await t.ctl.setAddress(null)).toMatchObject({ restarting: true });
    expect(t.config.host).toBe('100.64.0.5');
    expect('remoteAddress' in t.config).toBe(false);
    const unset = managed();
    expect(await unset.ctl.setAddress(null)).toMatchObject({ restarting: false });
    expect(unset.config.host).toBe('127.0.0.1');
  });

  it('never rebinds an externally managed unit', async () => {
    const t = managed({ unit: EXTERNAL_UNIT });
    expect(await t.ctl.setAddress('https://pc.example.com')).toEqual({ accepted: true, enabled: false, restarting: false });
    await expect(t.ctl.setAddress('192.168.1.5')).rejects.toMatchObject({ code: 'managed-externally' });
    t.config.host = '0.0.0.0';
    await t.ctl.setAddress('192.168.1.5');
    expect(t.config).toMatchObject({ host: '0.0.0.0', remoteAddress: '192.168.1.5' });
  });

  it('refuses to save an address on an unsupported platform', async () => {
    const t = managed({ platform: 'freebsd' });
    await expect(t.ctl.setAddress('https://pc.example.com')).rejects.toMatchObject({ status: 409, code: 'unsupported-platform' });
    expect(t.save).not.toHaveBeenCalled();
  });

  it('removes an ignored invalid address without Tailscale', async () => {
    const t = managed();
    t.config.remoteAddress = 'nonsense';
    expect(await t.ctl.setAddress(null)).toMatchObject({ restarting: false });
    expect(t.config.host).toBe('127.0.0.1');
    expect('remoteAddress' in t.config).toBe(false);
  });

  it('restores memory when the save fails', async () => {
    const t = managed({ saveConfig: () => { throw new Error('disk full'); } });
    await expect(t.ctl.setAddress('192.168.1.5')).rejects.toThrow('disk full');
    expect(t.config.host).toBe('127.0.0.1');
    expect('remoteAddress' in t.config).toBe(false);
  });
});

describe('remote access serialization', () => {
  it('rejects a concurrent toggle with busy, and any toggle after a handoff', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = setup({ unit: null, installUnit: async () => gate });
    const first = t.ctl.enable();
    await expect(t.ctl.disable()).rejects.toMatchObject({ status: 409, code: 'busy' });
    release();
    await first;
    await expect(t.ctl.enable()).rejects.toMatchObject({ code: 'busy' });
  });

  it('passes -- before the detached command and the unit path to the manager', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'helm-ra-'));
    const t = setup({ unit: null, installUnit: undefined, unitPath: path.join(dir, 'tillr-daemon.service') });
    await t.ctl.enable();
    const sr = t.calls.find((c) => c[0] === 'systemd-run')!;
    expect(sr[sr.indexOf('--') + 1]).toBe('systemctl');
  });
});

describe('remote access unit resolution', () => {
  it('resolves the unit path per operation when none is injected', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'helm-ra-xdg-'));
    const prev = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = dir;
    try {
      const t = setup({
        unitPath: undefined,
        active: 'active',
        readUnit: (p) => (path.basename(p) === 'helm-daemon.service' ? HELM_UNIT : null),
      });
      expect((await t.ctl.status()).service).toBe('not-installed');
      const unitDir = path.join(dir, 'systemd', 'user');
      mkdirSync(unitDir, { recursive: true });
      writeFileSync(path.join(unitDir, 'helm-daemon.service'), HELM_UNIT);
      expect((await t.ctl.status()).service).toBe('active');
      expect(t.calls).toContainEqual(['systemctl', '--user', 'is-active', 'helm-daemon.service']);
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prev;
    }
  });
});

describe('remote access disable', () => {
  it('409s for an external unit', async () => {
    const t = setup({ unit: EXTERNAL_UNIT });
    await expect(t.ctl.disable()).rejects.toMatchObject({ status: 409, code: 'managed-externally' });
    expect(t.save).not.toHaveBeenCalled();
  });

  it('persists local mode and schedules a detached uninstall; exits when not the service', async () => {
    const t = setup({ unit: HELM_UNIT });
    expect(await t.ctl.disable()).toEqual({ accepted: true, enabled: false });
    expect(t.config.remoteAccess).toBe(false);
    const sr = t.calls.find((c) => c[0] === 'systemd-run')!;
    expect(sr.join(' ')).toContain('disable --now');
    expect(sr).toContain('/u/tillr-daemon.service');
    expect(t.exit).toHaveBeenCalledOnce();
  });

  it('does not exit when this process is the service, nor when already local-only', async () => {
    const svc = setup({ unit: HELM_UNIT, mainPid: String(process.pid) });
    await svc.ctl.disable();
    expect(svc.exit).not.toHaveBeenCalled();
    const local = setup({ unit: null, localOnly: true });
    await local.ctl.disable();
    expect(local.exit).not.toHaveBeenCalled();
    expect(local.calls.find((c) => c[0] === 'systemd-run')).toBeUndefined();
  });
});

describe('/api/remote-access routes', () => {
  const token = 'remote-test-token';
  const build = () => {
    const remoteAccess = {
      status: vi.fn(async () => ({ supported: true }) as never),
      enable: vi.fn(async () => ({ accepted: true as const, enabled: true })),
      disable: vi.fn(async () => {
        throw new RemoteAccessError('managed-externally', 'nope');
      }),
      setAddress: vi.fn(async (address: string | null) => {
        if (address === 'bad') throw new RemoteAccessError('invalid-address', 'bad address');
        return { accepted: true as const, enabled: false, restarting: false };
      }),
    };
    const app = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: os.tmpdir() },
      configPath: path.join(os.tmpdir(), 'helm-ra-unused.json'),
      sessionManager: new SessionManager({}),
      remoteAccess,
    });
    return { app, remoteAccess };
  };
  const auth = { authorization: `Bearer ${token}` };

  it('requires auth', async () => {
    const { app } = build();
    expect((await app.inject({ method: 'GET', url: '/api/remote-access' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/remote-access', payload: { enabled: true } })).statusCode).toBe(401);
    await app.close();
  });

  it('accepts exactly one of enabled and address', async () => {
    const { app, remoteAccess } = build();
    const post = (payload: object) => app.inject({ method: 'POST', url: '/api/remote-access', headers: auth, payload });
    for (const address of ['https://pc.example.com', '', null]) expect((await post({ address })).statusCode).toBe(202);
    expect(remoteAccess.setAddress).toHaveBeenCalledTimes(3);
    for (const payload of [{}, { enabled: true, address: null }]) expect((await post(payload)).statusCode).toBe(400);
    for (const address of [5, 'bad']) {
      const res = await post({ address });
      expect([res.statusCode, res.json().code]).toEqual([400, 'invalid-address']);
    }
    expect(remoteAccess.enable).not.toHaveBeenCalled();
    await app.close();
  });

  it('maps results to 200/202/400/409', async () => {
    const { app } = build();
    expect((await app.inject({ method: 'GET', url: '/api/remote-access', headers: auth })).json()).toEqual({ supported: true });
    const ok = await app.inject({ method: 'POST', url: '/api/remote-access', headers: auth, payload: { enabled: true } });
    expect(ok.statusCode).toBe(202);
    const bad = await app.inject({ method: 'POST', url: '/api/remote-access', headers: auth, payload: { enabled: 'yes' } });
    expect(bad.statusCode).toBe(400);
    const conflict = await app.inject({ method: 'POST', url: '/api/remote-access', headers: auth, payload: { enabled: false } });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual({ error: 'nope', code: 'managed-externally' });
    await app.close();
  });
});

describe('remote access on macOS (launchd)', () => {
  const PLIST = renderPlist({ execStart: ['/usr/bin/node', 'serve'], pathEnv: '/usr/bin' }, '/Users/u');
  const mac = (over: Partial<RemoteAccessDeps> & { plist?: string | null; launchctlPrint?: string; disabledCode?: number; disabledOut?: string } = {}) => {
    const spawned: Array<[string, string[]]> = [];
    const t = setup({
      platform: 'darwin',
      unitPath: '/Users/u/Library/LaunchAgents/dev.tillr.daemon.plist',
      unit: over.plist === undefined ? null : over.plist,
      serviceOptions: { uid: 501, home: '/Users/u' },
      spawnDetached: (c, a) => void spawned.push([c, a]),
      ...over,
    });
    t.run.mockImplementation(async (cmd: string, args: string[]) => {
      t.calls.push([cmd, ...args]);
      if (args[0] === 'print') return { code: 0, stdout: over.launchctlPrint ?? '', stderr: '' };
      if (args[0] === 'print-disabled') return { code: over.disabledCode ?? 0, stdout: over.disabledOut ?? '', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    return { ...t, spawned };
  };

  it('is supported and reports service state through launchctl', async () => {
    expect(await mac({ plist: null }).ctl.status()).toMatchObject({ supported: true, service: 'not-installed' });
    const running = mac({ plist: PLIST, launchctlPrint: '\tstate = running\n\tpid = 1\n' });
    expect(await running.ctl.status()).toMatchObject({ service: 'active', enabled: true });
    expect(running.calls).toContainEqual(['launchctl', 'print', 'gui/501/dev.tillr.daemon']);
    expect(await mac({ plist: PLIST }).ctl.status()).toMatchObject({ service: 'inactive' });
    expect(await mac({ plist: '<plist>external</plist>' }).ctl.status()).toMatchObject({ service: 'external' });
  });

  it('enable bootstraps via a detached script and exits when not the service', async () => {
    const t = mac({ plist: null });
    await t.ctl.enable();
    expect(t.calls.some((c) => c[0] === 'systemd-run')).toBe(false);
    expect(t.spawned).toHaveLength(1);
    const [cmd, args] = t.spawned[0];
    expect(cmd).toBe('/bin/sh');
    expect(args.join(' ')).toContain('sleep 4; launchctl bootout "$1" 2>/dev/null; launchctl bootstrap "$2" "$3"');
    expect(args.slice(-3)).toEqual(['gui/501/dev.tillr.daemon', 'gui/501', '/Users/u/Library/LaunchAgents/dev.tillr.daemon.plist']);
    expect(t.exit).toHaveBeenCalledOnce();
    expect(t.config).toMatchObject({ host: '100.64.0.5', remoteAccess: true });
  });

  it('enable reloads the plist (bootout + bootstrap) when this process is the service', async () => {
    const t = mac({ plist: PLIST, launchctlPrint: `\tpid = ${process.pid}\n` });
    await t.ctl.enable();
    expect(t.spawned[0][1].join(' ')).toContain('launchctl bootout "$1" 2>/dev/null; launchctl bootstrap "$2" "$3"');
    expect(t.spawned[0][1].slice(-3)).toEqual(['gui/501/dev.tillr.daemon', 'gui/501', '/Users/u/Library/LaunchAgents/dev.tillr.daemon.plist']);
    expect(t.exit).not.toHaveBeenCalled();
  });

  it('disable boots out and removes the plist in a detached script', async () => {
    const t = mac({ plist: PLIST });
    await t.ctl.disable();
    expect(t.config.remoteAccess).toBe(false);
    const args = t.spawned[0][1];
    expect(args.join(' ')).toContain('rm -f "$2"; launchctl bootout "$1"');
    expect(args.slice(-2)).toEqual(['gui/501/dev.tillr.daemon', '/Users/u/Library/LaunchAgents/dev.tillr.daemon.plist']);
    expect(t.exit).toHaveBeenCalledOnce();
  });

  it('reports enabled=false when print-disabled marks the label disabled or fails', async () => {
    expect(await mac({ plist: PLIST, disabledOut: '"dev.tillr.daemon" => disabled' }).ctl.status()).toMatchObject({ enabled: false });
    expect(await mac({ plist: PLIST, disabledOut: '"dev.tillr.daemon" => true' }).ctl.status()).toMatchObject({ enabled: false });
    expect(await mac({ plist: PLIST, disabledCode: 1 }).ctl.status()).toMatchObject({ enabled: false });
  });

  it('disable does not exit when this process is the launchd service', async () => {
    const t = mac({ plist: PLIST, launchctlPrint: `\tpid = ${process.pid}\n` });
    await t.ctl.disable();
    expect(t.spawned).toHaveLength(1);
    expect(t.exit).not.toHaveBeenCalled();
  });

  it('renderPlist emits AbandonProcessGroup', () => {
    expect(PLIST).toContain('<key>AbandonProcessGroup</key>');
  });

  it('409s for an external plist', async () => {
    await expect(mac({ plist: '<plist/>' }).ctl.disable()).rejects.toMatchObject({ code: 'managed-externally' });
  });
});

describe('remote access on Windows (Task Scheduler)', () => {
  const TASK_XML = renderTaskXml('C:\\Users\\u\\AppData\\Local\\tillr\\tillr-daemon.cmd', 'WORK\\u');
  const EXTERNAL_XML = '<?xml version="1.0" encoding="UTF-16"?><Task/>';
  const decodeHelper = (calls: string[][]): string => {
    const ps = calls.find((c) => c[0] === 'powershell.exe' && c.join(' ').includes('Win32_Process'));
    const m = ps?.join(' ').match(/-EncodedCommand ([A-Za-z0-9+/=]+)/);
    return m ? Buffer.from(m[1], 'base64').toString('utf16le') : '';
  };
  const win = (
    over: Partial<RemoteAccessDeps> & { xml?: string | null; taskState?: string; exists?: boolean; isService?: boolean } = {},
  ) => {
    const t = setup({
      platform: 'win32',
      unitPath: 'C:\\Users\\u\\AppData\\Local\\tillr\\tillr-daemon.xml',
      unit: over.xml === undefined ? null : over.xml,
      serviceOptions: {
        env: {
          USERNAME: 'u',
          USERDOMAIN: 'WORK',
          TILLR_SERVICE: over.isService ? 'schtasks' : undefined,
        },
      },
      ...over,
    });
    t.run.mockImplementation(async (cmd: string, args: string[]) => {
      t.calls.push([cmd, ...args]);
      if (cmd === 'powershell.exe' && args.join(' ').includes('Get-ScheduledTask')) {
        if (over.exists === false) return { code: 1, stdout: '', stderr: 'not found' };
        return { code: 0, stdout: `${over.taskState ?? 'Ready'}\r\n`, stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    return t;
  };

  it('is supported and reports service state through Task Scheduler', async () => {
    expect(await win({ xml: null }).ctl.status()).toMatchObject({ supported: true, service: 'not-installed' });
    expect(await win({ xml: TASK_XML, taskState: 'Running' }).ctl.status()).toMatchObject({ service: 'active', enabled: true });
    expect(await win({ xml: TASK_XML, taskState: 'Ready' }).ctl.status()).toMatchObject({ service: 'inactive', enabled: true });
    expect(await win({ xml: TASK_XML, taskState: 'Disabled' }).ctl.status()).toMatchObject({ service: 'inactive', enabled: false });
    expect(await win({ xml: TASK_XML, exists: false }).ctl.status()).toMatchObject({ service: 'inactive', enabled: false });
    expect(await win({ xml: EXTERNAL_XML }).ctl.status()).toMatchObject({ service: 'external', enabled: false });
  });

  it('reads UTF-16 LE task XML files from disk to detect managed marker', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tillr-ra-win-'));
    try {
      const xmlPath = path.join(dir, 'tillr-daemon.xml');
      writeFileSync(xmlPath, encodeUtf16(TASK_XML));
      const t = win({ unitPath: xmlPath, readUnit: undefined, taskState: 'Running' });
      expect(await t.ctl.status()).toMatchObject({ supported: true, service: 'active', enabled: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enable installs, persists, schedules a detached start and exits when not the service', async () => {
    const t = win({ xml: null });
    expect(await t.ctl.enable()).toEqual({ accepted: true, enabled: true });
    expect(t.install).toHaveBeenCalledWith(['/usr/bin/helm-daemon', 'serve']);
    expect(t.config).toMatchObject({ host: '100.64.0.5', remoteAccess: true });
    expect(t.save).toHaveBeenCalledWith('/cfg.json', t.config);
    expect(decodeHelper(t.calls)).toContain('schtasks /Run /TN tillr-daemon');
    expect(t.exit).toHaveBeenCalledOnce();
  });

  it('enable schedules a detached restart without exiting when running as the task', async () => {
    const t = win({ xml: TASK_XML, isService: true });
    await t.ctl.enable();
    const helper = decodeHelper(t.calls);
    expect(helper).toContain('schtasks /End /TN tillr-daemon');
    expect(helper).toContain('schtasks /Run /TN tillr-daemon');
    expect(t.exit).not.toHaveBeenCalled();
  });

  it('disable deletes the task and files via detached helper and respects service mode', async () => {
    const ext = win({ xml: EXTERNAL_XML });
    await expect(ext.ctl.disable()).rejects.toMatchObject({ status: 409, code: 'managed-externally' });

    const manual = win({ xml: TASK_XML });
    expect(await manual.ctl.disable()).toEqual({ accepted: true, enabled: false });
    expect(manual.config.remoteAccess).toBe(false);
    const helper = decodeHelper(manual.calls);
    expect(helper).toContain('schtasks /Delete /TN tillr-daemon /F');
    expect(helper).toContain('Remove-Item -Force -LiteralPath');
    expect(manual.exit).toHaveBeenCalledOnce();

    const svc = win({ xml: TASK_XML, isService: true });
    await svc.ctl.disable();
    expect(svc.exit).not.toHaveBeenCalled();
  });

  it('uses graceful onExit instead of process.kill(pid, SIGTERM) on win32', async () => {
    vi.useFakeTimers();
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      const onExit = vi.fn();
      const withHook = win({ xml: null, scheduleExit: undefined, onExit });
      await withHook.ctl.enable();
      await vi.advanceTimersByTimeAsync(1000);
      expect(onExit).toHaveBeenCalledOnce();
      expect(killSpy).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      const withoutHook = win({ xml: null, scheduleExit: undefined, onExit: undefined });
      await withoutHook.ctl.enable();
      await vi.advanceTimersByTimeAsync(1000);
      expect(exitSpy).toHaveBeenCalledWith(0);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('tailscale CLI resolution', () => {
  it('prefers PATH, falls back to the macOS app bundle only on darwin', () => {
    const only = (p: string) => (x: string) => x === p;
    expect(resolveTailscaleBin('darwin', { PATH: '/usr/bin' }, only('/usr/bin/tailscale'))).toBe('tailscale');
    expect(resolveTailscaleBin('darwin', { PATH: '/usr/bin' }, only(MAC_TAILSCALE_APP_CLI))).toBe(MAC_TAILSCALE_APP_CLI);
    expect(resolveTailscaleBin('linux', { PATH: '/usr/bin' }, only(MAC_TAILSCALE_APP_CLI))).toBe('tailscale');
    expect(resolveTailscaleBin('darwin', { PATH: '/usr/bin' }, () => false)).toBe('tailscale');
  });

  it('checks tailscale.exe/tailscale on PATH and falls back to Program Files on win32', () => {
    const only = (...ps: string[]) => (x: string) => ps.includes(x);
    expect(resolveTailscaleBin('win32', { PATH: 'C:\\bin;D:\\ts' }, only('D:\\ts\\tailscale.exe'))).toBe('tailscale');
    expect(resolveTailscaleBin('win32', { Path: 'C:\\bin' }, only('C:\\bin\\tailscale'))).toBe('tailscale');
    expect(
      resolveTailscaleBin(
        'win32',
        { PATH: 'C:\\bin', ProgramFiles: undefined },
        only('C:\\Program Files\\Tailscale\\tailscale.exe'),
      ),
    ).toBe('C:\\Program Files\\Tailscale\\tailscale.exe');
    expect(
      resolveTailscaleBin(
        'win32',
        { PATH: 'C:\\bin', ProgramFiles: 'D:\\Apps' },
        only('D:\\Apps\\Tailscale\\tailscale.exe'),
      ),
    ).toBe('D:\\Apps\\Tailscale\\tailscale.exe');
    expect(
      resolveTailscaleBin(
        'win32',
        { PATH: 'C:\\bin', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
        only('C:\\Program Files (x86)\\Tailscale\\tailscale.exe'),
      ),
    ).toBe('C:\\Program Files (x86)\\Tailscale\\tailscale.exe');
    expect(
      resolveTailscaleBin('linux', { PATH: '/usr/bin' }, only('C:\\Program Files\\Tailscale\\tailscale.exe')),
    ).toBe('tailscale');
    expect(resolveTailscaleBin('win32', { PATH: 'C:\\bin' }, () => false)).toBe('tailscale');
  });
});

const STRONG = 'x'.repeat(32);

/** A tillr-managed, enabled service that is (or is not) this process. */
function served(config: Partial<DaemonConfig> = {}, over: Parameters<typeof setup>[0] = {}) {
  const t = setup({ unit: HELM_UNIT, enabledOut: 'enabled', port: () => 7999, ...over });
  Object.assign(t.config, { authToken: STRONG, remoteAccess: true }, config);
  return t;
}
const restarts = (t: ReturnType<typeof setup>) => t.calls.filter((c) => c[0] === 'systemd-run').length;

describe('cloudflare transport status', () => {
  it('builds pairing data from the live tunnel URL', async () => {
    const t = served({ remoteTunnel: 'cloudflare', remoteAddress: 'https://pc.example.com' });
    t.tunnel.current = 'ready';
    const s = await t.ctl.status();
    expect(s).toMatchObject({
      transport: 'cloudflare',
      address: 'https://pc.example.com',
      tunnel: { state: 'ready' },
      apkUrl: 'https://blue-sky-1.trycloudflare.com/api/apk',
      qrText: 'QRTXT',
    });
    expect(s.pairingUri).toBe(`tillrs://blue-sky-1.trycloudflare.com?token=${STRONG}`);
  });

  it('has no pairing data while starting or with remote access off', async () => {
    const starting = served({ remoteTunnel: 'cloudflare' });
    starting.tunnel.current = 'starting';
    const publishing = served({ remoteTunnel: 'cloudflare' });
    publishing.tunnel.current = 'publishing';
    const off = served({ remoteTunnel: 'cloudflare', remoteAccess: false });
    off.tunnel.current = 'ready';
    for (const t of [starting, publishing, off]) {
      const s = await t.ctl.status();
      expect([s.pairingUri, s.qrPng, s.qrText, s.apkUrl]).toEqual([null, null, null, null]);
    }
  });

  it('reports the other transports and always the tunnel', async () => {
    expect(await served().ctl.status()).toMatchObject({ transport: 'tailscale', tunnel: { state: 'stopped' } });
    expect(await served({ remoteAddress: 'https://pc.example.com' }).ctl.status()).toMatchObject({ transport: 'custom' });
  });
});

describe('transport selection', () => {
  it('moves from Tailscale to the tunnel through a restart, keeping the saved address', async () => {
    const t = served({ host: '100.64.0.5' });
    expect(await t.ctl.setTransport('cloudflare')).toEqual({ accepted: true, enabled: true, restarting: true });
    expect(t.config).toMatchObject({ host: '127.0.0.1', remoteTunnel: 'cloudflare' });
    expect(restarts(t)).toBe(1);
    expect(t.tunnel.log).toEqual([]);
  });

  it('starts and stops the tunnel without a restart when the host is unchanged', async () => {
    const t = served({ remoteAddress: 'https://pc.example.com' });
    expect(await t.ctl.setTransport('cloudflare')).toMatchObject({ restarting: false });
    expect(t.config).toMatchObject({ remoteTunnel: 'cloudflare', remoteAddress: 'https://pc.example.com' });
    expect(await t.ctl.setTransport('custom')).toMatchObject({ restarting: false });
    expect('remoteTunnel' in t.config).toBe(false);
    expect(t.tunnel.log).toEqual(['start 7999', 'stop']);
    expect(restarts(t)).toBe(0);
  });

  it('tailscale clears both settings and stops the tunnel', async () => {
    const t = served({ remoteTunnel: 'cloudflare', remoteAddress: 'https://pc.example.com' });
    expect(await t.ctl.setTransport('tailscale')).toMatchObject({ restarting: true });
    expect('remoteTunnel' in t.config || 'remoteAddress' in t.config).toBe(false);
    expect(t.config.host).toBe('100.64.0.5');
    expect(t.tunnel.log).toEqual(['stop']);
  });

  it('setting an address also leaves the tunnel', async () => {
    const t = served({ remoteTunnel: 'cloudflare' });
    expect(await t.ctl.setAddress('https://pc.example.com')).toMatchObject({ restarting: false });
    expect('remoteTunnel' in t.config).toBe(false);
    expect(t.tunnel.log).toEqual(['stop']);
  });

  it('refuses custom without a valid saved address', async () => {
    const t = served({ remoteAddress: 'http://nope' });
    await expect(t.ctl.setTransport('custom')).rejects.toMatchObject({ status: 400, code: 'invalid-address' });
    expect(t.save).not.toHaveBeenCalled();
  });

  it('only saves when remote access is off, even without cloudflared', async () => {
    const t = served({ remoteAccess: false });
    t.tunnel.current = 'not_installed';
    expect(await t.ctl.setTransport('cloudflare')).toEqual({ accepted: true, enabled: false, restarting: false });
    expect(t.config.remoteTunnel).toBe('cloudflare');
    expect(t.save).toHaveBeenCalled();
    expect(t.tunnel.log).toEqual([]);
    expect(restarts(t)).toBe(0);
  });

  it.each([
    ['not_installed', STRONG, 'tunnel-not-installed'],
    ['downloading', STRONG, 'tunnel-not-installed'],
    ['unsupported', STRONG, 'unsupported-platform'],
    ['stopped', 'short', 'weak-token'],
  ] as const)('rejects selecting and enabling when %s with a %s token', async (state, authToken, code) => {
    const select = served({ authToken });
    const enable = served({ authToken, remoteTunnel: 'cloudflare' });
    for (const t of [select, enable]) t.tunnel.current = state;
    await expect(select.ctl.setTransport('cloudflare')).rejects.toMatchObject({ status: 409, code });
    await expect(enable.ctl.enable()).rejects.toMatchObject({ status: 409, code });
    expect(select.save).not.toHaveBeenCalled();
    expect(enable.save).not.toHaveBeenCalled();
  });

  it('enable persists a loopback host without needing Tailscale', async () => {
    const t = setup({ unit: null, detectTailscaleIp: () => null });
    Object.assign(t.config, { authToken: STRONG, remoteTunnel: 'cloudflare', host: '100.64.0.5' });
    await t.ctl.enable();
    expect(t.config).toMatchObject({ host: '127.0.0.1', remoteAccess: true });
  });

  it('rolls memory back when persisting fails', async () => {
    const t = served({ host: '100.64.0.5' }, { saveConfig: () => { throw new Error('disk full'); } });
    await expect(t.ctl.setTransport('cloudflare')).rejects.toThrow('disk full');
    expect(t.config.host).toBe('100.64.0.5');
    expect('remoteTunnel' in t.config).toBe(false);
    expect(restarts(t)).toBe(0);
  });

  it('keeps the tunnel selected when it cannot be stopped', async () => {
    const t = served({ remoteTunnel: 'cloudflare' });
    t.tunnel.api.stop.mockRejectedValue(new TunnelError(500, 'Could not stop the tunnel service.'));
    await expect(t.ctl.setTransport('tailscale')).rejects.toThrow(/Could not stop/);
    expect(t.config).toMatchObject({ remoteTunnel: 'cloudflare', host: '127.0.0.1' });
    expect(restarts(t)).toBe(0);
  });

  it('disable saves once and restores memory when saving fails', async () => {
    const save = vi.fn(() => { throw new Error('disk full'); });
    const t = served({ remoteTunnel: 'cloudflare' }, { saveConfig: save });
    await expect(t.ctl.disable()).rejects.toThrow('disk full');
    expect(save).toHaveBeenCalledTimes(1);
    expect(t.config.remoteAccess).not.toBe(false);
    expect(t.tunnel.log).toEqual([]);
  });

  it('disable stops the tunnel, and does not claim to be off when that fails', async () => {
    const ok = served({ remoteTunnel: 'cloudflare' });
    await ok.ctl.disable();
    expect(ok.tunnel.log).toEqual(['stop']);
    expect(ok.config.remoteAccess).toBe(false);

    const failing = served({ remoteTunnel: 'cloudflare' });
    failing.tunnel.api.stop.mockRejectedValue(new TunnelError(500, 'Could not stop the tunnel service.'));
    await expect(failing.ctl.disable()).rejects.toThrow(/Could not stop/);
    expect(failing.config.remoteAccess).toBe(true);
    expect(restarts(failing)).toBe(0);
    expect(failing.exit).not.toHaveBeenCalled();
  });
});

describe('tunnel actions', () => {
  it('installs and cancels regardless of the transport', async () => {
    const t = served();
    expect((await t.ctl.tunnelAction('install')).state).toBe('downloading');
    expect((await t.ctl.tunnelAction('cancel')).state).toBe('not_installed');
  });

  it('retry stops before starting, so a failed tunnel is relaunched', async () => {
    const t = served({ remoteTunnel: 'cloudflare' });
    t.tunnel.current = 'failed';
    expect((await t.ctl.tunnelAction('retry')).state).toBe('starting');
    expect(t.tunnel.log).toEqual(['stop', 'start 7999']);
  });

  it('retry needs the tunnel selected, remote access on and a strong token', async () => {
    for (const config of [{}, { remoteTunnel: 'cloudflare' as const, remoteAccess: false }]) {
      await expect(served(config).ctl.tunnelAction('retry')).rejects.toMatchObject({ code: 'tunnel-not-selected' });
    }
    const weak = served({ remoteTunnel: 'cloudflare', authToken: 'short' });
    await expect(weak.ctl.tunnelAction('retry')).rejects.toMatchObject({ code: 'weak-token' });
    expect(weak.tunnel.log).toEqual([]);
  });
});

describe('syncTunnel', () => {
  const config = (over: Partial<DaemonConfig> = {}): DaemonConfig => ({
    host: '127.0.0.1', port: 7890, authToken: STRONG, projectsRoot: '/tmp', remoteTunnel: 'cloudflare', ...over,
  });

  it('starts on the listening port', async () => {
    const t = fakeTunnel();
    await syncTunnel(config(), t.api, 7999);
    expect(t.log).toEqual(['start 7999']);
  });

  it('only warns when starting fails', async () => {
    const t = fakeTunnel();
    t.api.start.mockRejectedValue(new TunnelError(409, 'cloudflared is not installed.'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await syncTunnel(config(), t.api, 7999);
    expect(warn).toHaveBeenCalledWith('[tunnel] cloudflared is not installed.');
    warn.mockRestore();
  });

  it.each([
    ['not selected', { remoteTunnel: undefined }],
    ['remote access is off', { remoteAccess: false }],
    ['the token is weak', { authToken: 'short' }],
  ])('stops only our own leftover tunnel when %s', async (_name, over) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const foreign = fakeTunnel('ready', false);
    await syncTunnel(config(over), foreign.api, 7999);
    expect(foreign.log).toEqual([]);
    const ours = fakeTunnel('ready', true);
    await syncTunnel(config(over), ours.api, 7999);
    expect(ours.log).toEqual(['stop']);
    warn.mockRestore();
  });
});

describe('/api/remote-access tunnel routes', () => {
  const headers = { authorization: `Bearer ${STRONG}` };
  const build = (t: ReturnType<typeof served>) =>
    buildServer({
      config: t.config,
      sessionManager: new SessionManager({}),
      remoteAccess: t.ctl,
    });

  it('selects a transport and runs tunnel actions', async () => {
    const t = served();
    const app = build(t);
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers, payload });
    for (const payload of [{ transport: 'ngrok' }, { transport: 'tailscale', enabled: true }]) {
      expect((await post('/api/remote-access', payload)).statusCode).toBe(400);
    }
    expect((await post('/api/remote-access/tunnel', { action: 'stop' })).statusCode).toBe(400);
    const retry = await post('/api/remote-access/tunnel', { action: 'retry' });
    expect([retry.statusCode, retry.json().code]).toEqual([409, 'tunnel-not-selected']);
    expect((await post('/api/remote-access', { transport: 'cloudflare' })).statusCode).toBe(202);
    expect((await post('/api/remote-access/tunnel', { action: 'install' })).json()).toMatchObject({ state: 'downloading' });
    t.tunnel.api.install.mockRejectedValue(new TunnelError(409, 'Quick tunnels are not supported on this platform.'));
    expect((await post('/api/remote-access/tunnel', { action: 'install' })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/remote-access/tunnel', payload: {} })).statusCode).toBe(401);
    await app.close();
  });
});

describe('resolveApkPath', () => {
  it('picks the existing file with the newest mtime or returns null', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tillr-apk-res-'));
    try {
      const prebuilt = path.join(dir, 'prebuilt.apk');
      const local = path.join(dir, 'local.apk');
      expect(resolveApkPath([prebuilt, local])).toBeNull();

      writeFileSync(prebuilt, 'prebuilt');
      expect(resolveApkPath([prebuilt, local])).toBe(prebuilt);

      writeFileSync(local, 'local');
      utimesSync(prebuilt, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
      utimesSync(local, new Date(1_700_000_010_000), new Date(1_700_000_010_000));
      expect(resolveApkPath([prebuilt, local])).toBe(local);

      utimesSync(prebuilt, new Date(1_700_000_020_000), new Date(1_700_000_020_000));
      expect(resolveApkPath([prebuilt, local])).toBe(prebuilt);

      utimesSync(local, new Date(1_700_000_020_000), new Date(1_700_000_020_000));
      expect(resolveApkPath([prebuilt, local])).toBe(prebuilt);
      expect(resolveApkPath([local, prebuilt])).toBe(local);

      const subdir = path.join(dir, 'dir.apk');
      mkdirSync(subdir);
      utimesSync(subdir, new Date(1_700_000_090_000), new Date(1_700_000_090_000));
      expect(resolveApkPath([subdir, prebuilt, local])).toBe(prebuilt);

      rmSync(prebuilt);
      expect(resolveApkPath([prebuilt, local])).toBe(local);

      rmSync(local);
      expect(resolveApkPath([prebuilt, local])).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
