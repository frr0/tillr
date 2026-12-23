import http from 'node:http';
import type { Server } from 'node:http';

export const LOOPBACK_HOST = '127.0.0.1';

export interface BindPlan {
  /** Host Fastify listens on. */
  primary: string;
  /** Optional secondary host served through a forwarding http.Server. */
  extra?: string;
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

function isWildcardHost(host: string): boolean {
  const h = host.trim().replace(/^\[|\]$/g, '');
  return h === '0.0.0.0' || h === '::';
}

/**
 * Loopback is always served. The configured host is served too unless it is
 * itself loopback or `--local-only` was requested. Wildcard hosts already cover
 * loopback, so they are bound alone (a second bind would hit EADDRINUSE).
 */
export function selectBindHosts(configHost: string, localOnly: boolean): BindPlan {
  if (localOnly) return { primary: LOOPBACK_HOST };
  if (isWildcardHost(configHost)) return { primary: configHost.trim() };
  if (isLoopbackHost(configHost)) return { primary: LOOPBACK_HOST };
  return { primary: LOOPBACK_HOST, extra: configHost.trim() };
}

/**
 * Serves `target` (fastify.server) on an additional host by forwarding `request`
 * and `upgrade` events. Resolves to the extra server, or null if the bind failed.
 */
export function listenExtra(
  target: Server,
  host: string,
  port: number,
  warn: (msg: string) => void = console.warn,
): Promise<Server | null> {
  return new Promise((resolve) => {
    const extra = http.createServer();
    extra.on('request', (req, res) => target.emit('request', req, res));
    extra.on('upgrade', (req, socket, head) => target.emit('upgrade', req, socket, head));
    extra.once('error', (err) => {
      warn(`Could not bind ${host}:${port} (${(err as Error).message}); serving on loopback only.`);
      resolve(null);
    });
    extra.listen({ host, port }, () => {
      extra.removeAllListeners('error');
      resolve(extra);
    });
  });
}
