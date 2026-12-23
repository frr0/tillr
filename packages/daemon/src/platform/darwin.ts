import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultRunner, defaultSpawnDetached } from './runner.js';
import type { CommandRunner, DetachedSpawner, InstallOptions, ServiceManager } from './types.js';

export const LAUNCHD_LABEL = 'dev.tillr.daemon';

export function xmlEscape(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s)) throw new Error('Refusing to write a plist with control characters in a value.');
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function darwinPlistPath(home: string = os.homedir()): string {
  return path.join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
}

export function darwinLogPath(home: string = os.homedir()): string {
  return path.join(home, 'Library', 'Logs', 'tillr', 'daemon.log');
}

export function renderPlist(opts: InstallOptions, home: string = os.homedir()): string {
  const log = xmlEscape(darwinLogPath(home));
  const args = opts.execStart.map((a) => `    <string>${xmlEscape(a)}</string>`).join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<!-- Managed by tillr-daemon -->',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${LAUNCHD_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    args,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlEscape(home)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${xmlEscape(opts.pathEnv)}</string>`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>AbandonProcessGroup</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>3</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${log}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${log}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export interface DarwinServiceOptions {
  run?: CommandRunner;
  home?: string;
  uid?: number;
  /** Starts the detached helper scripts (default: setsid-style child_process.spawn). */
  spawnDetached?: DetachedSpawner;
  /** Explicit plist path; overrides the home derived default. */
  plistPath?: string;
}

export function createDarwinServiceManager(options: DarwinServiceOptions = {}): ServiceManager {
  const run = options.run ?? defaultRunner;
  const home = options.home ?? os.homedir();
  const plistPath = options.plistPath ?? darwinPlistPath(home);
  const uid = options.uid ?? process.getuid?.() ?? 0;
  const domain = `gui/${uid}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  const launchctl = (...args: string[]) => run('launchctl', args);

  const must = async (...args: string[]): Promise<void> => {
    const r = await launchctl(...args);
    if (r.code !== 0) throw new Error(`launchctl ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
  };

  const RELOAD = 'launchctl bootout "$1" 2>/dev/null; launchctl bootstrap "$2" "$3"';
  const spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
  /** Runs a shell script after a delay in its own session, so it outlives the daemon being killed. */
  const detached = async (delaySec: number, script: string, ...args: string[]): Promise<void> => {
    spawnDetached('/bin/sh', ['-c', `sleep ${Math.max(0, Math.floor(delaySec))}; ${script}`, 'sh', ...args]);
  };

  return {
    unitPath: () => plistPath,
    serviceName: () => LAUNCHD_LABEL,
    isManaged: (content) => content.includes('<!-- Managed by tillr-daemon -->'),
    async queryState() {
      const r = await launchctl('print', target);
      const active = r.code === 0 && /^\s*state = running$/m.test(r.stdout);
      const dis = await launchctl('print-disabled', domain);
      const enabled = dis.code === 0 && !new RegExp(`"${LAUNCHD_LABEL.replace(/\./g, '\\.')}"\\s*=>\\s*(true|disabled)`).test(dis.stdout);
      return { active, enabled };
    },
    async isCurrentProcessService() {
      const r = await launchctl('print', target);
      return r.code === 0 && /^\s*pid = (\d+)/m.exec(r.stdout)?.[1] === String(process.pid);
    },
    // bootout (best effort) then bootstrap: loads a not-yet-loaded job and picks up a rewritten plist; RunAtLoad starts it.
    scheduleStart: (delaySec) => detached(delaySec, RELOAD, target, domain, plistPath),
    scheduleRestart: (delaySec) => detached(delaySec, RELOAD, target, domain, plistPath),
    // Plist first: bootout takes the service target, and removing it first leaves nothing stale if launchd kills the shell.
    scheduleUninstall: (delaySec) => detached(delaySec, 'rm -f "$2"; launchctl bootout "$1"', target, plistPath),
    async install(opts) {
      const notes: string[] = [];
      try {
        const prev = fs.readFileSync(plistPath, 'utf8');
        const m = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(prev);
        notes.push(`Overwriting existing plist${m ? `; previous ProgramArguments: ${m[1].replace(/\s+/g, ' ').trim()}` : ''}`);
      } catch {
        // No existing plist.
      }
      fs.mkdirSync(path.dirname(plistPath), { recursive: true });
      fs.mkdirSync(path.dirname(darwinLogPath(home)), { recursive: true });
      fs.writeFileSync(plistPath, renderPlist(opts, home), { mode: 0o644 });
      const start = opts.start !== false;
      const out = [...notes, `Installed ${plistPath}`];
      if (start) {
        await launchctl('bootout', target); // best effort: may not be loaded
        await must('enable', target); // a previously disabled label would make bootstrap fail
        await must('bootstrap', domain, plistPath);
        out.push(`Enabled and started ${LAUNCHD_LABEL}`);
      } else {
        await must('enable', target);
        out.push(`Enabled ${LAUNCHD_LABEL}; it starts at next login`);
      }
      return out;
    },
    async uninstall() {
      const existed = fs.existsSync(plistPath);
      await launchctl('bootout', target); // best effort: may not be loaded
      fs.rmSync(plistPath, { force: true });
      return [existed ? `Removed ${plistPath}` : `${LAUNCHD_LABEL} was not installed`];
    },
    async status() {
      const installed = fs.existsSync(plistPath);
      const r = await launchctl('print', target);
      const loaded = r.code === 0;
      const state = /^\s*state = (.+)$/m.exec(r.stdout)?.[1]?.trim();
      const pid = /^\s*pid = (\d+)/m.exec(r.stdout)?.[1];
      const active = !loaded ? 'inactive' : state === 'running' ? 'active' : (state ?? 'unknown');
      return [
        `Plist:     ${plistPath}`,
        `Installed: ${installed ? 'yes' : 'no'}`,
        `Loaded:    ${loaded ? 'yes' : 'no'}`,
        `Active:    ${active}${pid ? ` (pid ${pid})` : ''}`,
      ];
    },
  };
}
