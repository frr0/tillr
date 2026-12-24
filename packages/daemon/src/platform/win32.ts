import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { xmlEscape } from './darwin.js';
import { defaultRunner, defaultSpawnDetached } from './runner.js';
import type { CommandRunner, DetachedSpawner, InstallOptions, ServiceManager } from './types.js';

export const WIN32_TASK_NAME = 'tillr-daemon';
export const WIN32_MARKER = '<!-- Managed by tillr -->';
const LAUNCHER_MARKER = 'rem Managed by tillr';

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

export function renderLauncher(opts: InstallOptions): string {
  const pathEnv = cmdValue(opts.pathEnv);
  return [
    '@echo off',
    `${LAUNCHER_MARKER}: edits are overwritten by "tillr-daemon service install".`,
    `set "PATH=${pathEnv}"`,
    'set "TILLR_SERVICE=schtasks"',
    opts.execStart.map(quoteCmdArg).join(' '),
    '',
  ].join('\r\n');
}

export function renderTaskXml(launcherPath: string, userId: string): string {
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
    `      <Arguments>${xmlEscape(`--headless cmd.exe /d /c "${launcherPath}"`)}</Arguments>`,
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

/** Parses the Status column of `schtasks /Query /FO CSV /NH` (TaskName, Next Run Time, Status). */
export function parseQueryStatus(stdout: string): string | undefined {
  const line = stdout.split(/\r?\n/).find((l) => l.trim().startsWith('"'));
  if (!line) return undefined;
  const cols = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1].replace(/""/g, '"'));
  return cols[2];
}

export interface Win32ServiceOptions {
  run?: CommandRunner;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Starts the detached helper (default: detached child_process.spawn). */
  spawnDetached?: DetachedSpawner;
  /** Directory holding tillr-daemon.xml and tillr-daemon.cmd (default %LOCALAPPDATA%\tillr). */
  dir?: string;
  /** Explicit task XML path; overrides the dir derived default. */
  unitPath?: string;
}

export function createWin32ServiceManager(options: Win32ServiceOptions = {}): ServiceManager {
  const run = options.run ?? defaultRunner;
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const dir = options.dir ?? win32Dir(env, home);
  const p = pathFor(dir);
  const xmlPath = options.unitPath ?? p.join(dir, `${WIN32_TASK_NAME}.xml`);
  const cmdPath = p.join(p.dirname(xmlPath), `${WIN32_TASK_NAME}.cmd`);
  const userId = env.USERNAME ? (env.USERDOMAIN ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME) : '';
  const spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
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
   * Task Scheduler job object that kills the daemon's children when the task ends.
   */
  const detached = async (delaySec: number, script: string): Promise<void> => {
    const full = `Start-Sleep -Seconds ${Math.max(0, Math.floor(delaySec))}; ${script}`;
    const encoded = Buffer.from(full, 'utf16le').toString('base64');
    const inner = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encoded}`;
    spawnDetached('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=${psQuote(inner)}}`,
    ]);
  };
  const endTask = `schtasks /End /TN ${WIN32_TASK_NAME}`;
  const runTask = `schtasks /Run /TN ${WIN32_TASK_NAME}`;

  const query = async () => {
    const r = await schtasks('/Query', '/TN', WIN32_TASK_NAME, '/FO', 'CSV', '/NH');
    return { exists: r.code === 0, status: r.code === 0 ? parseQueryStatus(r.stdout) : undefined };
  };

  return {
    unitPath: () => xmlPath,
    serviceName: () => WIN32_TASK_NAME,
    isManaged: (content) => content.includes(WIN32_MARKER),
    async queryState() {
      const { exists, status } = await query();
      if (!exists) return { active: false, enabled: false };
      const active = status === 'Running';
      let enabled = status !== 'Disabled';
      // The XML export is locale independent, unlike the localized Status column.
      const x = await schtasks('/Query', '/TN', WIN32_TASK_NAME, '/XML');
      if (x.code === 0 && /<Settings>[\s\S]*?<Enabled>\s*false\s*<\/Enabled>/i.test(x.stdout)) enabled = false;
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
      for (const [file, label] of [[xmlPath, 'task definition'], [cmdPath, 'launcher']] as const) {
        const prev = readText(file);
        if (prev !== undefined && !prev.includes(WIN32_MARKER) && !prev.includes(LAUNCHER_MARKER)) {
          throw new Error(`Refusing to overwrite ${file}: existing ${label} was not written by tillr.`);
        }
        if (prev !== undefined && file === cmdPath) {
          const prevExec = prev.split(/\r?\n/).filter((l) => l.trim()).pop();
          notes.push(`Overwriting existing launcher; previous command: ${prevExec ?? '<none>'}`);
        }
      }
      const launcher = renderLauncher(opts);
      const xml = renderTaskXml(cmdPath, userId);
      fs.mkdirSync(p.dirname(xmlPath), { recursive: true });
      fs.writeFileSync(cmdPath, launcher);
      fs.writeFileSync(xmlPath, encodeUtf16(xml));
      const wasActive = (await query()).status === 'Running';
      await must('/Create', '/TN', WIN32_TASK_NAME, '/XML', xmlPath, '/F');
      const out = [...notes, `Installed ${xmlPath}`, `Installed ${cmdPath}`];
      if (opts.start !== false) {
        if (wasActive) {
          out.push(`${WIN32_TASK_NAME} was already running: restart it to apply the new launcher (tillr-daemon service restart or npm run restart:daemon from inside tillr).`);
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
      await schtasks('/End', '/TN', WIN32_TASK_NAME); // best effort: may not be running
      const del = await schtasks('/Delete', '/TN', WIN32_TASK_NAME, '/F');
      fs.rmSync(xmlPath, { force: true });
      fs.rmSync(cmdPath, { force: true });
      if (del.code !== 0 && !existed) return [`${WIN32_TASK_NAME} was not installed`];
      return [`Removed ${WIN32_TASK_NAME} and ${xmlPath}`];
    },
    async status() {
      const installed = fs.existsSync(xmlPath);
      const { exists, status } = await query();
      const state = await this.queryState();
      return [
        `Task:      ${WIN32_TASK_NAME}`,
        `Unit:      ${xmlPath}`,
        `Launcher:  ${cmdPath}`,
        `Installed: ${installed ? 'yes' : 'no'}`,
        `Registered: ${exists ? 'yes' : 'no'}`,
        `Enabled:   ${state.enabled ? 'enabled' : 'disabled'}`,
        `Active:    ${state.active ? 'active' : status ? status.toLowerCase() : 'inactive'}`,
      ];
    },
  };
}
