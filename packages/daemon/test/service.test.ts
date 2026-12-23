import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getServiceManager } from '../src/platform/index.js';
import { createLinuxServiceManager, linuxUnitPath, quoteSystemdArg, renderUnit } from '../src/platform/linux.js';
import type { CommandRunner } from '../src/platform/types.js';

describe('renderUnit', () => {
  it('renders the unit with quoted paths', () => {
    const unit = renderUnit({
      execStart: ['/opt/my node/bin/node', '/home/u/my app/dist/index.js', 'serve'],
      pathEnv: '/usr/bin:/home/u/my bin',
    });
    expect(unit).toContain('ExecStart="/opt/my node/bin/node" "/home/u/my app/dist/index.js" serve\n');
    expect(unit).toContain('Environment="PATH=/usr/bin:/home/u/my bin"\n');
    expect(unit).toContain('WorkingDirectory=%h\n');
    expect(unit).toContain('Restart=always\n');
    expect(unit).toContain('WantedBy=default.target\n');
  });
  it('keeps simple paths unquoted and escapes specials', () => {
    expect(quoteSystemdArg('/usr/bin/node')).toBe('/usr/bin/node');
    expect(quoteSystemdArg('a"b')).toBe('"a\\"b"');
    expect(quoteSystemdArg('50%')).toBe('50%%');
    expect(() => quoteSystemdArg('a\nExecStartPre=evil')).toThrow(/control/);
    expect(quoteSystemdArg('$HOME x')).toBe('"$$HOME x"');
  });
});

describe('linux service manager', () => {
  let dir: string;
  let calls: string[];
  const run: CommandRunner = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    return { code: 0, stdout: args.includes('is-active') ? 'active\n' : 'enabled\n', stderr: '' };
  };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-svc-'));
    calls = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mk = () => createLinuxServiceManager({ run, env: { XDG_CONFIG_HOME: dir }, home: '/nonexistent' });
  const unit = () => path.join(dir, 'systemd', 'user', 'tillr-daemon.service');

  it('targets a legacy helm-daemon.service when it is the installed unit', async () => {
    const legacy = path.join(dir, 'systemd', 'user', 'helm-daemon.service');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, '# Managed by helm-daemon\n[Unit]\n');
    expect(linuxUnitPath({ XDG_CONFIG_HOME: dir }, '/nonexistent')).toBe(legacy);
    const out = await mk().status();
    expect(out).toContain(`Unit:      ${legacy}`);
    expect(calls).toEqual(['systemctl --user is-enabled helm-daemon.service', 'systemctl --user is-active helm-daemon.service']);
    calls = [];
    await mk().uninstall();
    expect(calls[0]).toBe('systemctl --user disable --now helm-daemon.service');
    expect(fs.existsSync(legacy)).toBe(false);
  });

  it('prefers tillr-daemon.service when both units exist', () => {
    const base = path.join(dir, 'systemd', 'user');
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, 'helm-daemon.service'), 'x');
    fs.writeFileSync(path.join(base, 'tillr-daemon.service'), 'x');
    expect(linuxUnitPath({ XDG_CONFIG_HOME: dir }, '/nonexistent')).toBe(path.join(base, 'tillr-daemon.service'));
  });

  it('install({start:false}) enables without --now and never starts', async () => {
    await mk().install({ execStart: ['/usr/bin/node', 'serve'], pathEnv: '/usr/bin', start: false });
    expect(calls).toEqual(['systemctl --user daemon-reload', 'systemctl --user enable tillr-daemon.service']);
    expect(calls.join('\n')).not.toMatch(/--now|start/);
  });

  it('honours an explicit unitPath', async () => {
    const custom = path.join(dir, 'custom.service');
    await createLinuxServiceManager({ run, unitPath: custom }).install({ execStart: ['/x', 'serve'], pathEnv: '/usr/bin' });
    expect(fs.existsSync(custom)).toBe(true);
  });

  it('installs, enables and starts', async () => {
    await mk().install({ execStart: ['/usr/bin/node', '/x/index.js', 'serve'], pathEnv: '/usr/bin' });
    expect(fs.readFileSync(unit(), 'utf8')).toContain('ExecStart=/usr/bin/node /x/index.js serve');
    expect(calls).toEqual(['systemctl --user daemon-reload', 'systemctl --user enable --now tillr-daemon.service']);
  });
  it('reports the previous ExecStart and a restart note when overwriting a running unit', async () => {
    const sm = mk();
    await sm.install({ execStart: ['/usr/bin/node', '/old.js', 'serve'], pathEnv: '' });
    const out = (await sm.install({ execStart: ['/usr/bin/node', '/new.js', 'serve'], pathEnv: '' })).join('\n');
    expect(out).toContain('previous ExecStart=/usr/bin/node /old.js serve');
    expect(out).toMatch(/restart/);
  });
  it('uninstalls and is idempotent', async () => {
    const sm = mk();
    await sm.install({ execStart: ['/usr/bin/node', 'serve'], pathEnv: '' });
    calls = [];
    await sm.uninstall();
    expect(fs.existsSync(unit())).toBe(false);
    expect(calls).toEqual(['systemctl --user disable --now tillr-daemon.service', 'systemctl --user daemon-reload']);
    const again = await sm.uninstall();
    expect(again[0]).toMatch(/not installed/);
  });
  it('reports status', async () => {
    const sm = mk();
    expect((await sm.status()).join('\n')).toContain('Installed: no');
    await sm.install({ execStart: ['/usr/bin/node', 'serve'], pathEnv: '' });
    const out = (await sm.status()).join('\n');
    expect(out).toContain(unit());
    expect(out).toContain('Installed: yes');
    expect(out).toContain('Enabled:   enabled');
    expect(out).toContain('Active:    active');
  });
  it('fails install when systemctl fails', async () => {
    const bad = createLinuxServiceManager({ run: async () => ({ code: 1, stdout: '', stderr: 'boom' }), env: { XDG_CONFIG_HOME: dir } });
    await expect(bad.install({ execStart: ['/n', 'serve'], pathEnv: '' })).rejects.toThrow(/boom/);
  });
});

describe('getServiceManager', () => {
  it('rejects unsupported platforms', () => {
    expect(() => getServiceManager('darwin')).toThrow(/not supported yet/);
    expect(() => getServiceManager('win32')).toThrow(/not supported yet/);
  });
});
