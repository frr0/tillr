import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createWin32ServiceManager,
  decodeText,
  parseQueryStatus,
  quoteCmdArg,
  renderLauncher,
  renderTaskXml,
} from '../src/platform/win32.js';
import type { CommandRunner } from '../src/platform/types.js';

const env = { USERDOMAIN: 'WORK', USERNAME: 'al&ice', TILLR_SERVICE: undefined } as NodeJS.ProcessEnv;
const csv = (status: string) => `"\\tillr-daemon","N/A","${status}"\r\n`;

describe('win32 rendering', () => {
  it('quotes cmd arguments', () => {
    expect(quoteCmdArg('C:\\Program Files\\node.exe')).toBe('"C:\\Program Files\\node.exe"');
    expect(quoteCmdArg('50%')).toBe('"50%%"');
    expect(quoteCmdArg('a&b|c<d>e^f')).toBe('"a&b|c<d>e^f"');
    expect(quoteCmdArg('C:\\dir\\')).toBe('"C:\\dir\\\\"');
    expect(() => quoteCmdArg('a"b')).toThrow(/double quote/);
    expect(() => quoteCmdArg('a\nb')).toThrow(/control/);
  });
  it('renders the launcher', () => {
    const l = renderLauncher({ execStart: ['C:\\t\\tillr-daemon.exe', 'serve'], pathEnv: 'C:\\bin;C:\\x y' });
    expect(l.split('\r\n')).toEqual([
      '@echo off',
      'rem Managed by tillr: edits are overwritten by "tillr-daemon service install".',
      'set "PATH=C:\\bin;C:\\x y"',
      'set "TILLR_SERVICE=schtasks"',
      '"C:\\t\\tillr-daemon.exe" "serve"',
      '',
    ]);
  });
  it('renders the task xml with escaping', () => {
    const x = renderTaskXml('C:\\Users\\a&b\\tillr-daemon.cmd', 'WORK\\al&ice');
    expect(x).toContain('<!-- Managed by tillr -->');
    expect(x).toContain('<UserId>WORK\\al&amp;ice</UserId>');
    expect(x).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(x).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(x).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
    expect(x).toContain('<Count>999</Count>');
    expect(x).toContain('<Command>conhost.exe</Command>');
    expect(x).toContain('<Arguments>--headless cmd.exe /d /c &quot;C:\\Users\\a&amp;b\\tillr-daemon.cmd&quot;</Arguments>');
  });
  it('parses schtasks CSV output', () => {
    expect(parseQueryStatus(csv('Running'))).toBe('Running');
    expect(parseQueryStatus('')).toBeUndefined();
  });
});

describe('win32 service manager', () => {
  let dir: string;
  let calls: string[];
  let spawned: [string, string[]][];
  let state: { exists: boolean; status: string; xml: string };
  const run: CommandRunner = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === '/Query') {
      if (!state.exists) return { code: 1, stdout: '', stderr: 'ERROR: The system cannot find the file specified.' };
      return { code: 0, stdout: args.includes('/XML') ? state.xml : csv(state.status), stderr: '' };
    }
    if (args[0] === '/Delete' && !state.exists) return { code: 1, stdout: '', stderr: 'not found' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const mk = (over = {}) =>
    createWin32ServiceManager({ run, env, dir, spawnDetached: (c, a) => spawned.push([c, a]), ...over });
  const xml = () => path.join(dir, 'tillr-daemon.xml');
  const cmd = () => path.join(dir, 'tillr-daemon.cmd');
  const opts = { execStart: ['C:\\t\\tillr-daemon.exe', 'serve'], pathEnv: 'C:\\bin' };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-win-'));
    calls = [];
    spawned = [];
    state = { exists: false, status: 'Ready', xml: '' };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('installs, writing UTF-16 xml and the launcher, then registers and runs the task', async () => {
    const out = await mk().install(opts);
    const raw = fs.readFileSync(xml());
    expect([raw[0], raw[1]]).toEqual([0xff, 0xfe]);
    const text = decodeText(raw);
    expect(text).toContain('<?xml version="1.0" encoding="UTF-16"?>');
    expect(text).toContain('<UserId>WORK\\al&amp;ice</UserId>');
    expect(fs.readFileSync(cmd(), 'utf8')).toContain('set "TILLR_SERVICE=schtasks"');
    expect(calls).toEqual([
      'schtasks /Query /TN tillr-daemon /FO CSV /NH',
      `schtasks /Create /TN tillr-daemon /XML ${xml()} /F`,
      'schtasks /Run /TN tillr-daemon',
    ]);
    expect(out.join('\n')).toContain(`Installed ${xml()}`);
  });
  it('does not run the task with start:false', async () => {
    await mk().install({ ...opts, start: false });
    expect(calls.some((c) => c.includes('/Run'))).toBe(false);
  });
  it('refuses to overwrite unmanaged files', async () => {
    fs.writeFileSync(cmd(), '@echo hi\r\n');
    await expect(mk().install(opts)).rejects.toThrow(/Refusing to overwrite/);
    fs.rmSync(cmd());
    fs.writeFileSync(xml(), '<Task/>');
    await expect(mk().install(opts)).rejects.toThrow(/Refusing to overwrite/);
    expect(calls).toEqual([]);
  });
  it('overwrites managed files and notes a running task', async () => {
    await mk().install({ ...opts, start: false });
    calls = [];
    state = { exists: true, status: 'Running', xml: '' };
    const out = (await mk().install(opts)).join('\n');
    expect(out).toContain('Overwriting existing launcher');
    expect(out).toContain('already running');
    expect(calls.some((c) => c.includes('/Run'))).toBe(false);
  });
  it('fails install when schtasks fails', async () => {
    const bad = mk({ run: async () => ({ code: 1, stdout: '', stderr: 'boom' }) });
    await expect(bad.install(opts)).rejects.toThrow(/boom/);
  });
  it('uninstalls', async () => {
    await mk().install({ ...opts, start: false });
    state.exists = true;
    calls = [];
    await mk().uninstall();
    expect(calls).toEqual(['schtasks /End /TN tillr-daemon', 'schtasks /Delete /TN tillr-daemon /F']);
    expect(fs.existsSync(xml())).toBe(false);
    expect(fs.existsSync(cmd())).toBe(false);
    state.exists = false;
    expect((await mk().uninstall()).join()).toContain('was not installed');
  });
  it('queries state', async () => {
    const sm = mk();
    expect(await sm.queryState()).toEqual({ active: false, enabled: false });
    state = { exists: true, status: 'Running', xml: '<Settings><Enabled>true</Enabled></Settings>' };
    expect(await sm.queryState()).toEqual({ active: true, enabled: true });
    state = { exists: true, status: 'Ready', xml: '' };
    expect(await sm.queryState()).toEqual({ active: false, enabled: true });
    state = { exists: true, status: 'Disabled', xml: '' };
    expect(await sm.queryState()).toEqual({ active: false, enabled: false });
    state = { exists: true, status: 'Bereit', xml: '<Settings><Enabled>false</Enabled></Settings>' };
    expect(await sm.queryState()).toEqual({ active: false, enabled: false });
  });
  it('reports status', async () => {
    state = { exists: true, status: 'Running', xml: '' };
    const out = (await mk().status()).join('\n');
    expect(out).toContain(`Unit:      ${xml()}`);
    expect(out).toContain('Active:    active');
  });
  it('detects the service process through the environment', async () => {
    expect(await mk().isCurrentProcessService()).toBe(false);
    expect(await mk({ env: { TILLR_SERVICE: 'schtasks' } }).isCurrentProcessService()).toBe(true);
  });
  it('schedules detached actions through WMI with an encoded script', async () => {
    const decode = (args: string[]) => {
      expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
      const m = /CommandLine='(.*)'}$/.exec(args[3])!;
      const enc = /-EncodedCommand (\S+)$/.exec(m[1].replace(/''/g, "'"))!;
      expect(args[3]).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create');
      return Buffer.from(enc[1], 'base64').toString('utf16le');
    };
    await mk().scheduleRestart(3.7);
    await mk().scheduleStart(2);
    await mk().scheduleUninstall(1);
    expect(spawned.every(([c]) => c === 'powershell.exe')).toBe(true);
    expect(decode(spawned[0][1])).toBe('Start-Sleep -Seconds 3; schtasks /End /TN tillr-daemon; Start-Sleep -Seconds 1; schtasks /Run /TN tillr-daemon');
    expect(decode(spawned[1][1])).toBe('Start-Sleep -Seconds 2; schtasks /Run /TN tillr-daemon');
    const un = decode(spawned[2][1]);
    expect(un).toContain('schtasks /Delete /TN tillr-daemon /F');
    expect(un).toContain(`Remove-Item -Force -LiteralPath '${xml()}', '${cmd()}'`);
  });
});
