import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultRunner } from './runner.js';
import type { CommandRunner, InstallOptions, ServiceManager } from './types.js';

export { defaultRunner };
export const SERVICE_NAME = 'tillr-daemon.service';
/** First line of every unit tillr writes; used to tell it apart from hand-written units. */
export const UNIT_MARKER = '# Managed by tillr-daemon';
/** Pre-rename (helm) unit name and marker: still recognised, never written. */
export const LEGACY_SERVICE_NAME = 'helm-daemon.service';
export const LEGACY_UNIT_MARKER = '# Managed by helm-daemon';

/** True when the unit text was written by tillr or by a pre-rename helm (marker, or the Description of pre-marker units). */
export function isTillrManagedUnit(content: string): boolean {
  const lines = content.split('\n').map((l) => l.trim());
  return (
    lines.includes(UNIT_MARKER) ||
    lines.includes(LEGACY_UNIT_MARKER) ||
    lines.includes('Description=tillr daemon') ||
    lines.includes('Description=Helm daemon')
  );
}

/** Service name for a unit path: the legacy name only when the file is the legacy unit. */
export function serviceNameForUnitPath(unitPath: string): string {
  return path.basename(unitPath) === LEGACY_SERVICE_NAME ? LEGACY_SERVICE_NAME : SERVICE_NAME;
}

/** Quotes one systemd word (ExecStart argument or Environment assignment). */
export function quoteSystemdArg(arg: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(arg)) throw new Error('Refusing to write a systemd unit with control characters in an argument.');
  const escaped = arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$');
  return /^[A-Za-z0-9_@%:.,/+=-]+$/.test(arg) && !arg.includes('$') ? escaped : `"${escaped}"`;
}

export function renderUnit(opts: InstallOptions): string {
  const exec = opts.execStart.map(quoteSystemdArg).join(' ');
  return [
    UNIT_MARKER,
    '[Unit]',
    'Description=tillr daemon',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${exec}`,
    'WorkingDirectory=%h',
    `Environment=${quoteSystemdArg(`PATH=${opts.pathEnv}`)}`,
    'Restart=always',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export interface LinuxServiceOptions {
  run?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Explicit unit path; overrides the env/home derived default. */
  unitPath?: string;
}

/** The tillr unit path, or the legacy helm one when only that is installed. */
export function linuxUnitPath(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const base = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
  const dir = path.join(base, 'systemd', 'user');
  const next = path.join(dir, SERVICE_NAME);
  const legacy = path.join(dir, LEGACY_SERVICE_NAME);
  return !fs.existsSync(next) && fs.existsSync(legacy) ? legacy : next;
}

export function createLinuxServiceManager(options: LinuxServiceOptions = {}): ServiceManager {
  const run = options.run ?? defaultRunner;
  const unitPath = options.unitPath ?? linuxUnitPath(options.env, options.home);
  const SERVICE_NAME = serviceNameForUnitPath(unitPath);
  const systemctl = (...args: string[]) => run('systemctl', ['--user', ...args]);

  const must = async (...args: string[]): Promise<void> => {
    const r = await systemctl(...args);
    if (r.code !== 0) {
      throw new Error(`systemctl --user ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
    }
  };

  /** Runs a command from a transient systemd unit, outside this process's cgroup. */
  const detached = async (delaySec: number, cmd: string[]): Promise<void> => {
    const r = await run('systemd-run', ['--user', `--on-active=${delaySec}s`, '--collect', '--quiet', '--', ...cmd]);
    if (r.code !== 0) throw new Error(`systemd-run failed: ${(r.stderr || r.stdout).trim()}`);
  };

  return {
    unitPath: () => unitPath,
    serviceName: () => SERVICE_NAME,
    isManaged: isTillrManagedUnit,
    async queryState() {
      const active = (await systemctl('is-active', SERVICE_NAME)).stdout.trim() === 'active';
      const enabled = (await systemctl('is-enabled', SERVICE_NAME)).stdout.trim() === 'enabled';
      return { active, enabled };
    },
    async isCurrentProcessService() {
      const r = await systemctl('show', '--property=MainPID', '--value', SERVICE_NAME);
      return r.code === 0 && r.stdout.trim() === String(process.pid);
    },
    scheduleStart: (delaySec) => detached(delaySec, ['systemctl', '--user', 'start', SERVICE_NAME]),
    scheduleRestart: (delaySec) => detached(delaySec, ['systemctl', '--user', 'restart', SERVICE_NAME]),
    scheduleUninstall: (delaySec) =>
      detached(delaySec, [
        '/bin/sh', '-c', 'systemctl --user disable --now "$1"; rm -f "$2"; systemctl --user daemon-reload', 'sh', SERVICE_NAME, unitPath,
      ]),
    async install(opts) {
      const content = renderUnit(opts);
      const notes: string[] = [];
      let previous: string | undefined;
      try {
        previous = fs.readFileSync(unitPath, 'utf8');
      } catch {
        // No existing unit.
      }
      if (previous !== undefined) {
        const prevExec = previous.split('\n').find((l) => l.startsWith('ExecStart='));
        notes.push(`Overwriting existing unit; previous ${prevExec ?? 'ExecStart=<none>'}`);
      }
      fs.mkdirSync(path.dirname(unitPath), { recursive: true });
      fs.writeFileSync(unitPath, content, { mode: 0o644 });
      await must('daemon-reload');
      const wasActive = previous !== undefined && (await systemctl('is-active', SERVICE_NAME)).stdout.trim() === 'active';
      const start = opts.start !== false;
      await must('enable', ...(start ? ['--now'] : []), SERVICE_NAME);
      const out = [...notes, `Installed ${unitPath}`, start ? `Enabled and started ${SERVICE_NAME}` : `Enabled ${SERVICE_NAME}`];
      if (wasActive && start) {
        out.push(
          `The service was already running: restart it to apply the new unit (systemctl --user restart ${SERVICE_NAME}, or npm run restart:daemon from inside tillr).`,
        );
      }
      return out;
    },
    async uninstall() {
      const existed = fs.existsSync(unitPath);
      await systemctl('disable', '--now', SERVICE_NAME); // best effort: may not be loaded
      fs.rmSync(unitPath, { force: true });
      await must('daemon-reload');
      return [existed ? `Removed ${unitPath}` : `${SERVICE_NAME} was not installed`];
    },
    async status() {
      const installed = fs.existsSync(unitPath);
      const enabled = (await systemctl('is-enabled', SERVICE_NAME)).stdout.trim() || 'unknown';
      const active = (await systemctl('is-active', SERVICE_NAME)).stdout.trim() || 'unknown';
      return [`Unit:      ${unitPath}`, `Installed: ${installed ? 'yes' : 'no'}`, `Enabled:   ${enabled}`, `Active:    ${active}`];
    },
  };
}
