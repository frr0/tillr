import { parsePairingUri } from '@tillr/shared';
import { TillrClient, type ClientOptions, type ConnectionConfig } from '@tillr/shared/client';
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
  const granted = await chrome.permissions.request({ origins: [originPattern(config.host)] });
  if (!granted) throw new Error('Chrome did not grant access to the daemon host');
  try {
    await client.health();
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 401) throw new Error('The daemon rejected the token');
    if (status) throw new Error(`The daemon refused the request (HTTP ${status}). Is it up to date?`);
    throw new Error('Cannot reach the daemon. Check the host, the port and that it is running.');
  }
  await saveConnection(config);
  return client;
}

export async function unpair(config: ConnectionConfig): Promise<void> {
  await clearAll();
  await chrome.permissions.remove({ origins: [originPattern(config.host)] }).catch(() => false);
}
