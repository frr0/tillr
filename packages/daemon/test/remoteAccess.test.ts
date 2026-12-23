import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DaemonConfig } from '../src/config.js';
import { createRemoteAccessController, RemoteAccessError, type RemoteAccessDeps } from '../src/remoteAccess.js';
import { resolveTailscaleBin, MAC_TAILSCALE_APP_CLI } from '../src/config.js';
import { renderPlist } from '../src/platform/darwin.js';
import { isTillrManagedUnit, renderUnit, UNIT_MARKER } from '../src/platform/linux.js';
import { buildServer } from '../src/server.js';
import { SessionManager } from '../src/sessions/sessionManager.js';

const HELM_UNIT = renderUnit({ execStart: ['/usr/bin/helm-daemon', 'serve'], pathEnv: '/usr/bin' });
const EXTERNAL_UNIT = '[Unit]\nDescription=My own daemon\n[Service]\nExecStart=/opt/x\n';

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
  const ctl = createRemoteAccessController({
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
  return { ctl, config, calls, exit, save, install, run };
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

  it('is unsupported off Linux and macOS', async () => {
    const { ctl, run } = setup({ platform: 'win32' });
    expect(await ctl.status()).toMatchObject({ supported: false, service: 'not-installed' });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('remote access enable', () => {
  it('rejects unsupported platforms, missing tailscale and external units with 409 codes', async () => {
    await expect(setup({ platform: 'win32' }).ctl.enable()).rejects.toMatchObject({ status: 409, code: 'unsupported-platform' });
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

describe('tailscale CLI resolution', () => {
  it('prefers PATH, falls back to the macOS app bundle only on darwin', () => {
    const only = (p: string) => (x: string) => x === p;
    expect(resolveTailscaleBin('darwin', { PATH: '/usr/bin' }, only('/usr/bin/tailscale'))).toBe('tailscale');
    expect(resolveTailscaleBin('darwin', { PATH: '/usr/bin' }, only(MAC_TAILSCALE_APP_CLI))).toBe(MAC_TAILSCALE_APP_CLI);
    expect(resolveTailscaleBin('linux', { PATH: '/usr/bin' }, only(MAC_TAILSCALE_APP_CLI))).toBe('tailscale');
    expect(resolveTailscaleBin('darwin', { PATH: '/usr/bin' }, () => false)).toBe('tailscale');
  });
});
