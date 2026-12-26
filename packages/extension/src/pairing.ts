import { parsePairingUri } from '@tillr/shared';
import { TillrClient, type ClientOptions, type ConnectionConfig } from '@tillr/shared/client';
import { wipeSites } from './browser/sites';
import { clearAll, saveConnection } from './storage';

export interface PairingForm {
  uri: string;
  host: string;
  port: string;
  token: string;
}

export function readPairingForm(form: PairingForm): ConnectionConfig {
  if (form.uri.trim()) return parsePairingUri(form.uri);
  const host = form.host.trim();
  const port = Number(form.port.trim() || '7890');
  const token = form.token.trim();
  if (!host) throw new Error('Host is required');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be between 1 and 65535');
  if (!token) throw new Error('Token is required');
  return { host, port, token };
}

/** Match pattern for the paired host only (ports are not part of match patterns). */
export function originPattern(host: string): string {
  const h = host.trim().toLowerCase();
  return `http://${h === '::1' ? '[::1]' : h}/*`;
}

/**
 * Asks Chrome for access to the daemon host, checks the token against the daemon and only then
 * saves. Must be called directly from a click or submit handler, as the permission prompt
 * requires a user gesture.
 */
export async function pair(config: ConnectionConfig, options?: ClientOptions): Promise<TillrClient> {
  // Throws for hosts outside Tailscale and localhost, before any permission is requested.
  const client = new TillrClient(config, options);
  const origins = [originPattern(config.host)];
  // Both calls start in this tick: awaiting `contains` first could lose the user gesture that
  // `request` needs. Chrome handles them in order, so `contains` sees the state before the
  // request. If it fails, the permission is assumed to be older and is kept.
  const hadBefore = chrome.permissions.contains({ origins }).catch(() => true);
  const request = chrome.permissions.request({ origins });
  const [had, granted] = await Promise.all([hadBefore, request]);
  if (!granted) throw new Error('Chrome did not grant access to the daemon host');
  try {
    await verify(client);
    await saveConnection(config);
  } catch (err) {
    if (!had) await chrome.permissions.remove({ origins }).catch(() => false);
    throw err;
  }
  return client;
}

async function verify(client: TillrClient): Promise<void> {
  try {
    await client.health();
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 401) throw new Error('The daemon rejected the token');
    if (status) throw new Error(`The daemon refused the request (HTTP ${status}). Is it up to date?`);
    throw new Error('Cannot reach the daemon. Check the host, the port and that it is running.');
  }
}

export async function unpair(config: ConnectionConfig): Promise<void> {
  await clearAll();
  // Also done by the worker; here it does not depend on the worker being up.
  await wipeSites(config.host);
  await chrome.permissions.remove({ origins: [originPattern(config.host)] }).catch(() => false);
}
