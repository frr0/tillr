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
  if (configHost.trim().replace(/^\[|\]$/g, '') === '::1') return { primary: LOOPBACK_HOST, extra: '::1' };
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
    extra.requestTimeout = target.requestTimeout;
    extra.headersTimeout = target.headersTimeout;
    extra.keepAliveTimeout = target.keepAliveTimeout;
    extra.timeout = target.timeout;
    extra.on('request', (req, res) => target.emit('request', req, res));
    extra.on('upgrade', (req, socket, head) => target.emit('upgrade', req, socket, head));
    extra.once('error', (err) => {
      warn(`Could not bind ${host}:${port} (${(err as Error).message}); serving on loopback only.`);
      extra.close();
      resolve(null);
    });
    extra.listen({ host, port }, () => {
      extra.removeAllListeners('error');
      resolve(extra);
    });
  });
}

export interface ExtraListenerHandle {
  /** Stops retrying and closes the extra server, dropping open connections. */
  close(): Promise<void>;
  readonly server: Server | null;
}

export interface RetryOptions {
  warn?: (msg: string) => void;
  log?: (msg: string) => void;
  listen?: (target: Server, host: string, port: number, warn: (msg: string) => void) => Promise<Server | null>;
  initialDelayMs?: number;
  maxDelayMs?: number;
}

/** Binds the extra host, retrying in the background with capped exponential backoff until it succeeds. */
export function listenExtraWithRetry(
  target: Server,
  host: string,
  port: number,
  opts: RetryOptions = {},
): ExtraListenerHandle {
  const warn = opts.warn ?? console.warn;
  const log = opts.log ?? console.log;
  const listen = opts.listen ?? listenExtra;
  const maxDelay = opts.maxDelayMs ?? 60_000;
  let delay = opts.initialDelayMs ?? 2_000;
  let current: Server | null = null;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let failures = 0;

  const attempt = async (): Promise<void> => {
    timer = undefined;
    if (stopped) return;
    const srv = await listen(target, host, port, (m) => {
      if (failures === 0) warn(m);
    });
    if (stopped) {
      srv?.close();
      srv?.closeAllConnections();
      return;
    }
    if (srv) {
      current = srv;
      if (failures > 0) log(`Now also listening on http://${host}:${port}`);
      return;
    }
    failures++;
    timer = setTimeout(() => void attempt(), delay);
    timer.unref?.();
    delay = Math.min(delay * 2, maxDelay);
  };
  const first = attempt();

  return {
    get server() {
      return current;
    },
    async close() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await first;
      if (current) {
        current.close();
        current.closeAllConnections();
        current = null;
      }
    },
  };
}
