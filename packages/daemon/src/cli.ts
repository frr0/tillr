import path from 'node:path';
import { formatPairingUri } from '@tillr/shared';
import { isLoopbackHost } from './bind.js';
import { activeRemoteAddress, activeRemoteTunnel, loadOrCreateConfigWithStatus, resolveEndpoint } from './config.js';
import { removeAgyHooks } from './extensions.js';
import { migrateLegacyConfigDir } from './legacy.js';
import { getServiceManager, UnsupportedPlatformError, type ServiceManager } from './platform/index.js';
import { isNodeSea } from './sea.js';
import { DAEMON_VERSION } from './version.js';

export const USAGE = `Usage: tillr-daemon [command] [options]

Commands:
  serve [--local-only] [--show-pairing]   Run the daemon (default)
  service install|uninstall|status        Manage the background service
  pair                                    Print the pairing URI and a QR code
  agy-hook                                Run the agy PreToolUse hook relay
  update [--check]                        Update tillr (--check: exit 10 if a newer release exists)
  version                                 Print the version
  --help                                  Show this help
`;

export type ParsedCommand =
  | { kind: 'serve'; localOnly: boolean; showPairing: boolean }
  | { kind: 'service'; action: 'install' | 'uninstall' | 'status' }
  | { kind: 'pair' }
  | { kind: 'agy-hook' }
  | { kind: 'update'; check: boolean }
  | { kind: 'version' }
  | { kind: 'help' }
  | { kind: 'error'; message: string };

export function parseArgs(argv: string[]): ParsedCommand {
  const [first, ...rest] = argv;
  if (first === undefined || first.startsWith('-')) {
    if (first === '--help' || first === '-h') return { kind: 'help' };
    if (first === '--version' || first === '-v') return { kind: 'version' };
    return parseServe(argv);
  }
  switch (first) {
    case 'serve':
      return parseServe(rest);
    case 'service': {
      const action = rest[0];
      if ((action === 'install' || action === 'uninstall' || action === 'status') && rest.length === 1) {
        return { kind: 'service', action };
      }
      return { kind: 'error', message: 'Usage: tillr-daemon service install|uninstall|status' };
    }
    case 'pair':
      return rest.length ? { kind: 'error', message: 'pair takes no arguments' } : { kind: 'pair' };
    case 'agy-hook':
      return rest.length ? { kind: 'error', message: 'agy-hook takes no arguments' } : { kind: 'agy-hook' };
    case 'update':
      if (rest.length === 0) return { kind: 'update', check: false };
      if (rest.length === 1 && rest[0] === '--check') return { kind: 'update', check: true };
      return { kind: 'error', message: 'Usage: tillr-daemon update [--check]' };
    case 'version':
      return { kind: 'version' };
    case 'help':
      return { kind: 'help' };
    default:
      return { kind: 'error', message: `Unknown command: ${first}` };
  }
}

function parseServe(args: string[]): ParsedCommand {
  let localOnly = false;
  let showPairing = false;
  for (const arg of args) {
    if (arg === '--local-only') localOnly = true;
    else if (arg === '--show-pairing') showPairing = true;
    else if (arg === '--help' || arg === '-h') return { kind: 'help' };
    else return { kind: 'error', message: `Unknown option: ${arg}` };
  }
  return { kind: 'serve', localOnly, showPairing };
}

/** Command line the service unit should run: the SEA binary itself, or node plus this script. */
export function resolveExecStart(
  sea: boolean = isNodeSea(),
  execPath: string = process.execPath,
  script: string | undefined = process.argv[1],
): string[] {
  if (sea || !script) return [execPath, 'serve'];
  if (script.endsWith('.ts')) {
    throw new Error(`Cannot install a service that runs TypeScript source (${script}). Run \`npm run build\` and use dist/index.js instead.`);
  }
  return [execPath, path.resolve(script), 'serve'];
}

export interface CliDeps {
  out: (line: string) => void;
  err: (line: string) => void;
  serviceManager: () => ServiceManager;
  serve: (opts: { localOnly: boolean; showPairing: boolean }) => Promise<void>;
  pair: () => Promise<void>;
  agyHook: () => Promise<void>;
  removeAgyHooks: () => boolean;
  stopTunnel: () => Promise<void>;
  update: (opts: { check: boolean }) => Promise<number>;
}

async function pairCommand(out: (line: string) => void, err: (line: string) => void): Promise<void> {
  migrateLegacyConfigDir();
  const { config } = await loadOrCreateConfigWithStatus();
  if (activeRemoteTunnel(config)) {
    err('Cloudflare tunnel selected: get the pairing URI from GET /api/remote-access.');
    return;
  }
  const uri = formatPairingUri({ ...resolveEndpoint(config, config.host)!, token: config.authToken });
  if (!activeRemoteAddress(config) && isLoopbackHost(config.host)) {
    err(
      `Warning: host ${config.host} is loopback, so remote clients cannot reach it. ` +
        'Set TILLR_HOST or join Tailscale, then update host in the config file.',
    );
  }
  const { default: QRCode } = await import('qrcode');
  out(await QRCode.toString(uri, { type: 'terminal', small: true }));
  out(`Pairing URI: ${uri}`);
}

const defaultDeps: CliDeps = {
  out: (l) => console.log(l),
  err: (l) => console.error(l),
  serviceManager: () => getServiceManager(),
  serve: async (opts) => (await import('./serve.js')).serve(opts),
  pair: () => pairCommand((l) => console.log(l), (l) => console.error(l)),
  agyHook: async () => (await import('./tillrMcp/agyHook.js')).runAgyHook(),
  removeAgyHooks: () => removeAgyHooks(),
  stopTunnel: async () => {
    const tunnel = new (await import('./tunnel.js')).TunnelManager();
    if (tunnel.hasState()) await tunnel.stop();
  },
  update: async (opts) =>
    (await import('./update.js')).runUpdate(opts, {
      out: (l) => console.log(l),
      err: (l) => console.error(l),
      version: DAEMON_VERSION,
      serviceManager: () => getServiceManager(),
    }),
};

/** Returns an exit code, or null when a long-running `serve` took over the process. */
export async function runCli(argv: string[], overrides: Partial<CliDeps> = {}): Promise<number | null> {
  const deps = { ...defaultDeps, ...overrides };
  const cmd = parseArgs(argv);
  switch (cmd.kind) {
    case 'error':
      deps.err(cmd.message);
      deps.err(USAGE);
      return 2;
    case 'help':
      deps.out(USAGE);
      return 0;
    case 'version':
      deps.out(`tillr-daemon ${DAEMON_VERSION}`);
      return 0;
    case 'update':
      return deps.update({ check: cmd.check });
    case 'serve':
      await deps.serve({ localOnly: cmd.localOnly, showPairing: cmd.showPairing });
      return null;
    case 'pair':
      await deps.pair();
      return 0;
    case 'agy-hook':
      await deps.agyHook();
      return 0;
    case 'service':
      try {
        const sm = deps.serviceManager();
        const lines =
          cmd.action === 'install'
            ? await sm.install({ execStart: resolveExecStart(), pathEnv: process.env.PATH ?? '' })
            : cmd.action === 'uninstall'
              ? await sm.uninstall()
              : await sm.status();
        if (cmd.action === 'uninstall') {
          try {
            deps.removeAgyHooks();
          } catch (err) {
            deps.err(`Warning: could not remove agy hook: ${(err as Error).message}`);
          }
          // Without the daemon the tunnel would point at a dead port.
          try {
            await deps.stopTunnel();
          } catch (err) {
            deps.err(`Warning: could not stop the tunnel: ${(err as Error).message}`);
          }
        }
        for (const l of lines) deps.out(l);
        return 0;
      } catch (e) {
        deps.err(e instanceof UnsupportedPlatformError ? e.message : `Error: ${(e as Error).message}`);
        return 1;
      }
  }
}
