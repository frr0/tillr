export type ConnectionScheme = 'http' | 'https';

/** `needs-consent`: cleartext HTTP to a private IP, allowed only when the user agrees. */
export type HostPolicy = 'ok' | 'needs-consent' | 'forbidden';

const TS_NET_HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.ts\.net$/;
const HOSTNAME = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*\.?$/i;
// No leading zeros: URL parsers read them as octal, which would turn the address into another one.
const OCTET = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);

export function isAllowedTailscaleHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
  if (TS_NET_HOSTNAME.test(h)) return true;

  // Tailscale CGNAT range: 100.64.0.0/10 (100.64.0.0 – 100.127.255.255)
  // IPV4 refuses leading zeros: URLs read them as octal, so 100.064.0.1 would reach 100.52.0.1.
  const ipv4 = IPV4.exec(h);
  if (!ipv4) return false;
  const [a, b] = ipv4.slice(1).map(Number);
  return a === 100 && b >= 64 && b <= 127;
}

/** The canonical bracketed form of an IPv6 literal (bracketed or not), or null. */
function parseIpv6(host: string): string | null {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (!bare.includes(':') || !/^[0-9a-f:.]+$/i.test(bare)) return null;
  try {
    return new URL(`http://[${bare}]`).hostname;
  } catch {
    return null;
  }
}

/** A bare hostname or IP literal: nothing that could change where a URL built from it points. */
function isValidHost(host: string): boolean {
  if (parseIpv6(host)) return true;
  if (host.length > 253 || !HOSTNAME.test(host)) return false;
  try {
    new URL(`https://${host}`);
    return true;
  } catch {
    return false;
  }
}

function isPrivateIp(host: string): boolean {
  const ipv4 = IPV4.exec(host);
  if (ipv4) {
    const [a, b] = ipv4.slice(1).map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  // IPv6 unique local addresses, fc00::/7.
  return /^\[f[cd][0-9a-f]{2}:/.test(parseIpv6(host) ?? '');
}

/** Whether a client may talk to `host`; a missing scheme means http. */
export function checkHost(host: string, scheme?: string): HostPolicy {
  if (scheme === 'https') return isValidHost(host) ? 'ok' : 'forbidden';
  if (scheme !== undefined && scheme !== 'http') return 'forbidden';
  if (isAllowedTailscaleHost(host)) return 'ok';
  return isPrivateIp(host.trim()) ? 'needs-consent' : 'forbidden';
}

export function formatHostForUrl(host: string): string {
  const h = host.trim();
  return h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
}

export const defaultPort = (scheme?: ConnectionScheme): number => (scheme === 'https' ? 443 : 7890);

export interface HostInput {
  /** Set only for https, like in the saved configs. */
  scheme?: 'https';
  host: string;
  /** Set only when the input itself carries one. */
  port?: number;
}

export const isHttpsInput = (input: string): boolean => /^\s*https:\/\//i.test(input);

/** Reads a Host field: a bare host, or `https://host[:port]`. Throws on an unusable https URL. */
export function parseHostInput(input: string): HostInput {
  const value = input.trim();
  if (!isHttpsInput(value)) return { host: value };
  const [, authority, rest] = /^([^/?#\\]*)(.*)$/.exec(value.slice('https://'.length))!;
  if (rest !== '' && rest !== '/') {
    throw new Error('Base paths and queries are not supported: use https://host[:port]');
  }
  const match = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(authority);
  if (!match || checkHost(match[1], 'https') !== 'ok') throw new Error('Invalid https URL');
  if (!match[2]) return { scheme: 'https', host: match[1] };
  const port = Number(match[2]);
  if (port < 1 || port > 65535) throw new Error('Port must be between 1 and 65535');
  return { scheme: 'https', host: match[1], port };
}
