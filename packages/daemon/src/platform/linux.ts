import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { CommandRunner, InstallOptions, ServiceManager } from './types.js';

export const SERVICE_NAME = 'helm-daemon.service';
/** First line of every unit Helm writes; used to tell it apart from hand-written units. */
export const UNIT_MARKER = '# Managed by helm-daemon';

/** True when the unit text was written by Helm (marker, or the Description of pre-marker Helm units). */
export function isHelmManagedUnit(content: string): boolean {
  const lines = content.split('\n').map((l) => l.trim());
  return lines.includes(UNIT_MARKER) || lines.includes('Description=Helm daemon');
}

export const defaultRunner: CommandRunner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === 'number' ? ((err as unknown as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? err?.message ?? '') });
    });
  });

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
    'Description=Helm daemon',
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

export function linuxUnitPath(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const base = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
  return path.join(base, 'systemd', 'user', SERVICE_NAME);
}

export function createLinuxServiceManager(options: LinuxServiceOptions = {}): ServiceManager {
  const run = options.run ?? defaultRunner;
  const unitPath = options.unitPath ?? linuxUnitPath(options.env, options.home);
  const systemctl = (...args: string[]) => run('systemctl', ['--user', ...args]);

  const must = async (...args: string[]): Promise<void> => {
    const r = await systemctl(...args);
    if (r.code !== 0) {
      throw new Error(`systemctl --user ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
    }
  };

  return {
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
          'The service was already running: restart it to apply the new unit (systemctl --user restart helm-daemon, or npm run restart:daemon from inside Helm).',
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
