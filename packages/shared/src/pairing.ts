import { checkHost, formatHostForUrl, type ConnectionScheme } from './hosts.js';

export interface PairingConfig {
  host: string;
  port: number;
  token: string;
  /** Missing means http. */
  scheme?: ConnectionScheme;
}

export function formatPairingUri(config: PairingConfig): string {
  const host = config.host.trim();
  if (!host) throw new Error('Host is required');
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    throw new Error('Port must be an integer between 1 and 65535');
  }
  if (!config.token.trim()) throw new Error('Token is required');
  const query = `?token=${encodeURIComponent(config.token)}`;
  if (config.scheme === 'https') {
    if (checkHost(host, 'https') !== 'ok') throw new Error('Invalid host');
    const port = config.port === 443 ? '' : `:${config.port}`;
    return `tillrs://${formatHostForUrl(host)}${port}${query}`;
  }
  if (config.scheme !== undefined && config.scheme !== 'http') throw new Error('Unknown scheme');
  return `tillr://${formatHostForUrl(host)}:${config.port}${query}`;
}

export function parsePairingUri(uri: string): PairingConfig {
  const trimmed = uri.trim();
  // `helm://` and `shellgui://` are pre-rename schemes and are still accepted.
  // `tillrs://` is the TLS form: a separate scheme, so that older clients reject it.
  const tls = /^tillrs:\/\//i.test(trimmed);
  if (!tls && !/^(tillr|helm|shellgui):\/\//i.test(trimmed)) {
    throw new Error('Pairing URI must start with tillr:// or tillrs://');
  }
  const normalized = trimmed.replace(/^(?:tillrs|tillr|helm|shellgui):\/\//i, tls ? 'https://' : 'http://');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error('Invalid pairing URI');
  }
  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : tls ? 443 : 7890;
  const token = parsed.searchParams.get('token')?.trim() ?? '';

  if (!host) throw new Error('Missing host in pairing URI');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid port in pairing URI');
  }
  if (!token) throw new Error('Missing token in pairing URI');
  if (!tls) return { host, port, token };

  if (parsed.username || parsed.password || trimmed.includes('\\') || checkHost(host, 'https') !== 'ok') {
    throw new Error('Invalid pairing URI');
  }
  if (parsed.pathname !== '/') throw new Error('Base paths are not supported in pairing URIs');
  return { scheme: 'https', host, port, token };
}
