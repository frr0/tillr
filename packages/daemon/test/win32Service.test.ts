import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createWin32ServiceManager,
  decodeText,
  parseTaskState,
  quoteCmdArg,
  renderLauncher,
  renderTaskXml,
} from '../src/platform/win32.js';
import type { CommandRunner } from '../src/platform/types.js';

const env = { USERDOMAIN: 'WORK', USERNAME: 'al&ice', TILLR_SERVICE: undefined } as NodeJS.ProcessEnv;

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
      'chcp 65001 >nul',
      'rem Managed by tillr: edits are overwritten by "tillr-daemon service install".',
      'set "PATH=C:\\bin;C:\\x y"',
      'set "TILLR_SERVICE=schtasks"',
      '"C:\\t\\tillr-daemon.exe" "serve"',
      '',
    ]);
  });
  it('redirects output to the log and tolerates quoted PATH entries', () => {
    const l = renderLauncher({ execStart: ['C:\\t\\d.exe', 'serve'], pathEnv: '"C:\\Program Files\\x";C:\\y' }, 'C:\\L\\d.log');
    expect(l).toContain('set "PATH=C:\\Program Files\\x;C:\\y"');
    expect(l).toContain('"C:\\t\\d.exe" "serve" >> "C:\\L\\d.log" 2>&1\r\n');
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
    expect(x).toContain('<Arguments>--headless cmd.exe /d /c &quot;&quot;C:\\Users\\a&amp;b\\tillr-daemon.cmd&quot;&quot;</Arguments>');
    expect(renderTaskXml('C:\\a\\b.cmd', 'U', 'C:\\a')).toContain('<WorkingDirectory>C:\\a</WorkingDirectory>');
    expect(() => renderTaskXml('C:\\a"b.cmd', 'U')).toThrow(/Refusing/);
    expect(() => renderTaskXml('C:\\a\nb.cmd', 'U')).toThrow(/Refusing/);
  });
  it('parses the scheduled task state', () => {
    expect(parseTaskState('Running\r\n')).toBe('Running');
    expect(parseTaskState('')).toBeUndefined();
  });
});

describe('win32 service manager', () => {
  let dir: string;
  let calls: string[];
  let spawned: [string, string[]][];
  let state: { exists: boolean; status: string };
  let helperCode = 0;
  const run: CommandRunner = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'powershell.exe' && args.join(' ').includes('Get-ScheduledTask')) {
      if (!state.exists) return { code: 1, stdout: '', stderr: 'No MSFT_ScheduledTask objects found' };
      return { code: 0, stdout: `${state.status}\r\n`, stderr: '' };
    }
    if (cmd === 'powershell.exe') {
      spawned.push([cmd, args]);
      return { code: helperCode, stdout: '', stderr: helperCode ? 'denied' : '' };
    }
    if (args[0] === '/Delete' && !state.exists) return { code: 1, stdout: '', stderr: 'not found' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const mk = (over = {}) => createWin32ServiceManager({ run, env, dir, ...over });
  const xml = () => path.join(dir, 'tillr-daemon.xml');
  const cmd = () => path.join(dir, 'tillr-daemon.cmd');
  const opts = { execStart: ['C:\\t\\tillr-daemon.exe', 'serve'], pathEnv: 'C:\\bin' };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-win-'));
    calls = [];
    spawned = [];
    state = { exists: false, status: 'Ready' };
    helperCode = 0;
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
      expect.stringContaining('Get-ScheduledTask'),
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
    state = { exists: true, status: 'Running' };
    const out = (await mk().install(opts)).join('\n');
    expect(out).toContain('Overwriting existing launcher');
    expect(out).toContain('already running');
    expect(out).toContain('tillr-daemon service uninstall followed by service install');
    expect(out).not.toContain('/End');
    expect(out).not.toContain('restart:daemon');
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
    spawned = [];
    await mk().uninstall();
    expect(calls).toEqual([expect.stringContaining('powershell.exe -NoProfile -NonInteractive -EncodedCommand'), 'schtasks /Delete /TN tillr-daemon /F']);
    const kill = Buffer.from(spawned[0][1][3], 'base64').toString('utf16le');
    expect(kill).toContain(`CommandLine.Contains('${cmd()}')`);
    expect(kill).toContain('taskkill.exe /PID $_.ProcessId /T /F');
    expect(kill.endsWith('; schtasks /End /TN tillr-daemon')).toBe(true);
    expect(fs.existsSync(xml())).toBe(false);
    expect(fs.existsSync(cmd())).toBe(false);
    state.exists = false;
    expect((await mk().uninstall()).join()).toContain('was not installed');
  });
  it('queries state', async () => {
    const sm = mk();
    expect(await sm.queryState()).toEqual({ active: false, enabled: false });
    state = { exists: true, status: 'Running' };
    expect(await sm.queryState()).toEqual({ active: true, enabled: true });
    state = { exists: true, status: 'Ready' };
    expect(await sm.queryState()).toEqual({ active: false, enabled: true });
    state = { exists: true, status: 'Disabled' };
    expect(await sm.queryState()).toEqual({ active: false, enabled: false });
    state = { exists: true, status: 'Queued' };
    expect(await sm.queryState()).toEqual({ active: false, enabled: true });
  });
  it('honours unitPath without dir and places the launcher and log next to it', async () => {
    const sm = createWin32ServiceManager({ run, env, unitPath: path.join(dir, 'x.xml') });
    await sm.install({ ...opts, start: false });
    expect(fs.existsSync(path.join(dir, 'tillr-daemon.cmd'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'tillr-daemon.cmd'), 'utf8')).toContain(path.join(dir, 'tillr-daemon.log'));
    expect(fs.readFileSync(path.join(dir, 'tillr-daemon.cmd')).subarray(0, 3)).not.toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  });
  it('checks each file against its own marker', async () => {
    fs.writeFileSync(xml(), '<!-- Managed by tillr -->');
    fs.writeFileSync(cmd(), '@echo off\r\n<!-- Managed by tillr -->\r\n');
    await expect(mk().install(opts)).rejects.toThrow(/launcher was not written/);
  });
  it('probes the state once per status call', async () => {
    state = { exists: true, status: 'Ready' };
    const out = (await mk().status()).join('\n');
    expect(calls.filter((c) => c.includes('Get-ScheduledTask'))).toHaveLength(1);
    expect(out).toContain(`Log:       ${path.join(dir, 'tillr-daemon.log')}`);
  });
  it('surfaces a failing detached helper', async () => {
    helperCode = 5;
    await expect(mk().scheduleRestart(1)).rejects.toThrow(/detached helper.*denied/);
  });
  it('quotes a launcher path containing a single quote in the kill snippet', async () => {
    const sm = mk({ dir: undefined, unitPath: path.join(dir, "it's [x]", 'tillr-daemon.xml') });
    await sm.scheduleRestart(0);
    const m = /-EncodedCommand (\S+)$/.exec(/CommandLine='(.*)'}; if/.exec(spawned[0][1][3])![1].replace(/''/g, "'"))!;
    const script = Buffer.from(m[1], 'base64').toString('utf16le');
    expect(script).toContain(`CommandLine.Contains('${path.join(dir, "it''s [x]", 'tillr-daemon.cmd')}')`);
  });
  it('reports status', async () => {
    state = { exists: true, status: 'Running' };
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
      const m = /CommandLine='(.*)'}; if \(\$null -eq \$r\) \{ exit 1 \}; exit \(\[int\]\$r.ReturnValue\)$/.exec(args[3])!;
      const enc = /-EncodedCommand (\S+)$/.exec(m[1].replace(/''/g, "'"))!;
      expect(args[3]).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create -ErrorAction Stop');
      return Buffer.from(enc[1], 'base64').toString('utf16le');
    };
    await mk().scheduleRestart(3.7);
    await mk().scheduleStart(2);
    await mk().scheduleUninstall(1);
    expect(spawned.every(([c]) => c === 'powershell.exe')).toBe(true);
    const killSnippet = (script: string) => script.slice(script.indexOf('Get-CimInstance'), script.indexOf('schtasks /End /TN tillr-daemon') + 'schtasks /End /TN tillr-daemon'.length);
    const restart = decode(spawned[0][1]);
    expect(restart.startsWith('Start-Sleep -Seconds 3; Get-CimInstance Win32_Process -Filter "Name=\'cmd.exe\'"')).toBe(true);
    expect(restart.endsWith('schtasks /End /TN tillr-daemon; Start-Sleep -Seconds 1; schtasks /Run /TN tillr-daemon')).toBe(true);
    expect(restart).toContain(`CommandLine.Contains('${cmd()}')`);
    expect(killSnippet(decode(spawned[2][1]))).toBe(killSnippet(restart));
    expect(decode(spawned[1][1])).toBe('Start-Sleep -Seconds 2; schtasks /Run /TN tillr-daemon');
    const un = decode(spawned[2][1]);
    expect(un).toContain('schtasks /Delete /TN tillr-daemon /F');
    expect(un).toContain(`Remove-Item -Force -LiteralPath '${xml()}', '${cmd()}'`);
  });
});
