import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultRunner } from './runner.js';
import type { CommandRunner, InstallOptions, ServiceManager } from './types.js';

export const WIN32_TASK_NAME = 'tillr-daemon';
export const WIN32_MARKER = '<!-- Managed by tillr -->';
const LAUNCHER_MARKER = 'rem Managed by tillr';

function xmlEscape(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s)) throw new Error('Refusing to write a task definition with control characters in a value.');
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** Windows paths use win32 rules; plain POSIX dirs (used by tests on Linux) keep the host rules. */
function pathFor(dir: string): typeof path.posix {
  return /^[A-Za-z]:|^\\\\/.test(dir) ? path.win32 : path;
}

export function win32Dir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const base = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
  return pathFor(base).join(base, 'tillr');
}

/**
 * Quotes one argument for a .cmd file (and the C runtime's argv parsing). `%` is doubled for batch expansion;
 * embedded double quotes cannot be represented safely for both cmd.exe and the CRT, so they are rejected.
 */
export function quoteCmdArg(arg: string): string {
  // Inside double quotes & | < > ^ are literal; trailing backslashes must be doubled so they do not escape the closing quote.
  return `"${cmdValue(arg).replace(/(\\+)$/, '$1$1')}"`;
}

/** Escapes a value placed inside double quotes in a .cmd file. */
function cmdValue(v: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(v)) throw new Error('Refusing to write a launcher with control characters in a value.');
  if (v.includes('"')) throw new Error('Refusing to write a launcher with a double quote in a value.');
  return v.replace(/%/g, '%%');
}

export function renderLauncher(opts: InstallOptions, logPath?: string): string {
  // Quoted PATH entries are common on Windows and meaningless to the launcher: drop the quotes before validating.
  const pathEnv = cmdValue(opts.pathEnv.replace(/"/g, ''));
  const redirect = logPath ? ` >> "${cmdValue(logPath)}" 2>&1` : '';
  return [
    '@echo off',
    'chcp 65001 >nul',
    `${LAUNCHER_MARKER}: edits are overwritten by "tillr-daemon service install".`,
    `set "PATH=${pathEnv}"`,
    'set "TILLR_SERVICE=schtasks"',
    opts.execStart.map(quoteCmdArg).join(' ') + redirect,
    '',
  ].join('\r\n');
}

export function renderTaskXml(launcherPath: string, userId: string, workingDir?: string): string {
  // cmd.exe /c "<path>" breaks on quotes and line breaks even inside the extra outer quotes.
  if (/["\r\n]/.test(launcherPath)) throw new Error('Refusing to register a launcher path with quotes or line breaks.');
  const user = userId ? xmlEscape(userId) : '';
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    WIN32_MARKER,
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Description>tillr daemon (managed by tillr-daemon service install)</Description>',
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    ...(user ? [`      <UserId>${user}</UserId>`] : []),
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    ...(user ? [`      <UserId>${user}</UserId>`] : []),
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <RestartOnFailure>',
    '      <Interval>PT1M</Interval>',
    '      <Count>999</Count>',
    '    </RestartOnFailure>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    '      <Command>conhost.exe</Command>',
    `      <Arguments>${xmlEscape(`--headless cmd.exe /d /c ""${launcherPath}""`)}</Arguments>`,
    ...(workingDir ? [`      <WorkingDirectory>${xmlEscape(workingDir)}</WorkingDirectory>`] : []),
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

/** Task Scheduler only reliably imports UTF-16 LE with a BOM. */
export function encodeUtf16(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

export function decodeText(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  return buf.toString('utf8');
}

const psQuote = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/** Reads the English enum name printed by `(Get-ScheduledTask).State` (Running/Ready/Disabled/Queued). */
export function parseTaskState(stdout: string): string | undefined {
  return stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => /^[A-Za-z]+$/.test(l));
}

export interface Win32ServiceOptions {
  run?: CommandRunner;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Directory holding tillr-daemon.xml and tillr-daemon.cmd (default %LOCALAPPDATA%\tillr). */
  dir?: string;
  /** Explicit task XML path; overrides the dir derived default. */
  unitPath?: string;
}

export function createWin32ServiceManager(options: Win32ServiceOptions = {}): ServiceManager {
  const run = options.run ?? defaultRunner;
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const baseDir = options.dir ?? win32Dir(env, home);
  const p = pathFor(options.unitPath ?? baseDir);
  const xmlPath = options.unitPath ?? p.join(baseDir, `${WIN32_TASK_NAME}.xml`);
  const dir = p.dirname(xmlPath);
  const cmdPath = p.join(dir, `${WIN32_TASK_NAME}.cmd`);
  const logPath = p.join(dir, `${WIN32_TASK_NAME}.log`);
  const userId = env.USERNAME ? (env.USERDOMAIN ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME) : '';
  const schtasks = (...args: string[]) => run('schtasks', args);

  const must = async (...args: string[]): Promise<void> => {
    const r = await schtasks(...args);
    if (r.code !== 0) throw new Error(`schtasks ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
  };

  const readText = (file: string): string | undefined => {
    try {
      return decodeText(fs.readFileSync(file));
    } catch {
      return undefined;
    }
  };

  /**
   * Runs a PowerShell script after a delay through WMI (Win32_Process.Create), so the helper lives outside the
   * Task Scheduler job object that kills the daemon's children when the task ends. Win32_Process.Create returns
   * right away, so the outer PowerShell is awaited and a failed launch surfaces as an error.
   */
  const detached = async (delaySec: number, script: string): Promise<void> => {
    const full = `Start-Sleep -Seconds ${Math.max(0, Math.floor(delaySec))}; ${script}`;
    const encoded = Buffer.from(full, 'utf16le').toString('base64');
    const inner = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encoded}`;
    const r = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -ErrorAction Stop -Arguments @{CommandLine=${psQuote(inner)}}; if ($null -eq $r) { exit 1 }; exit ([int]$r.ReturnValue)`,
    ]);
    if (r.code !== 0) throw new Error(`Could not launch the detached helper (exit ${r.code}): ${(r.stderr || r.stdout).trim()}`);
  };
  /**
   * Task Scheduler's /End does not kill the daemon: it runs outside the task's job object (conhost -> cmd -> node).
   * Kill the launcher's cmd.exe tree first (.Contains, not -like: brackets in a path would act as wildcards).
   */
  const endTask =
    `Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains(${psQuote(cmdPath)}) } | ` +
    `ForEach-Object { taskkill.exe /PID $_.ProcessId /T /F | Out-Null }; schtasks /End /TN ${WIN32_TASK_NAME}`;
  const runTask = `schtasks /Run /TN ${WIN32_TASK_NAME}`;

  /** One locale-independent probe: the ScheduledTask State enum (a missing task makes PowerShell exit non-zero). */
  const state = async () => {
    const r = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-ScheduledTask -TaskName ${psQuote(WIN32_TASK_NAME)} -ErrorAction Stop).State`,
    ]);
    const exists = r.code === 0;
    const raw = exists ? parseTaskState(r.stdout) : undefined;
    return { exists, raw, active: raw === 'Running', enabled: exists && raw !== 'Disabled' };
  };

  return {
    unitPath: () => xmlPath,
    serviceName: () => WIN32_TASK_NAME,
    isManaged: (content) => content.includes(WIN32_MARKER),
    async queryState() {
      const { active, enabled } = await state();
      return { active, enabled };
    },
    async isCurrentProcessService() {
      return env.TILLR_SERVICE === 'schtasks';
    },
    scheduleStart: (delaySec) => detached(delaySec, runTask),
    scheduleRestart: (delaySec) => detached(delaySec, `${endTask}; Start-Sleep -Seconds 1; ${runTask}`),
    scheduleUninstall: (delaySec) =>
      detached(
        delaySec,
        `${endTask}; schtasks /Delete /TN ${WIN32_TASK_NAME} /F; Remove-Item -Force -LiteralPath ${psQuote(xmlPath)}, ${psQuote(cmdPath)}`,
      ),
    async install(opts) {
      const notes: string[] = [];
      for (const [file, label, marker] of [[xmlPath, 'task definition', WIN32_MARKER], [cmdPath, 'launcher', LAUNCHER_MARKER]] as const) {
        const prev = readText(file);
        if (prev !== undefined && !prev.includes(marker)) {
          throw new Error(`Refusing to overwrite ${file}: existing ${label} was not written by tillr.`);
        }
        if (prev !== undefined && file === cmdPath) {
          const prevExec = prev.split(/\r?\n/).filter((l) => l.trim()).pop();
          notes.push(`Overwriting existing launcher; previous command: ${prevExec ?? '<none>'}`);
        }
      }
      const launcher = renderLauncher(opts, logPath);
      const xml = renderTaskXml(cmdPath, userId, dir);
      fs.mkdirSync(p.dirname(xmlPath), { recursive: true });
      fs.writeFileSync(cmdPath, launcher);
      fs.writeFileSync(xmlPath, encodeUtf16(xml));
      const wasActive = (await state()).active;
      await must('/Create', '/TN', WIN32_TASK_NAME, '/XML', xmlPath, '/F');
      const out = [...notes, `Installed ${xmlPath}`, `Installed ${cmdPath}`];
      if (opts.start !== false) {
        if (wasActive) {
          out.push(`${WIN32_TASK_NAME} was already running: apply the new launcher with tillr-daemon service uninstall followed by service install, or sign out and back in.`);
        } else {
          await must('/Run', '/TN', WIN32_TASK_NAME);
        }
        out.push(`Registered and started ${WIN32_TASK_NAME}`);
      } else {
        out.push(`Registered ${WIN32_TASK_NAME}; it starts at next logon`);
      }
      return out;
    },
    async uninstall() {
      const existed = fs.existsSync(xmlPath) || fs.existsSync(cmdPath);
      // Best effort: kill the daemon tree and end the task; either may not be running.
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(endTask, 'utf16le').toString('base64')]);
      const del = await schtasks('/Delete', '/TN', WIN32_TASK_NAME, '/F');
      fs.rmSync(xmlPath, { force: true });
      fs.rmSync(cmdPath, { force: true });
      if (del.code !== 0 && !existed) return [`${WIN32_TASK_NAME} was not installed`];
      return [`Removed ${WIN32_TASK_NAME} and ${xmlPath}`];
    },
    async status() {
      const installed = fs.existsSync(xmlPath);
      const st = await state();
      return [
        `Task:      ${WIN32_TASK_NAME}`,
        `Unit:      ${xmlPath}`,
        `Launcher:  ${cmdPath}`,
        `Log:       ${logPath}`,
        `Installed: ${installed ? 'yes' : 'no'}`,
        `Registered: ${st.exists ? 'yes' : 'no'}`,
        `Enabled:   ${st.enabled ? 'enabled' : 'disabled'}`,
        `Active:    ${st.active ? 'active' : st.raw ? st.raw.toLowerCase() : 'inactive'}`,
      ];
    },
  };
}
