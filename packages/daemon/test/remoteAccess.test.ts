import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DaemonConfig } from '../src/config.js';
import { createRemoteAccessController, RemoteAccessError, type RemoteAccessDeps } from '../src/remoteAccess.js';
import { resolveTailscaleBin, MAC_TAILSCALE_APP_CLI } from '../src/config.js';
import { renderPlist } from '../src/platform/darwin.js';
import { isTillrManagedUnit, renderUnit, UNIT_MARKER } from '../src/platform/linux.js';
import { encodeUtf16, renderTaskXml } from '../src/platform/win32.js';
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
