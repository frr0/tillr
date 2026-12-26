/** Which pages the agent may reach. Everything is decided on the URL parser's normalized form. */

const STORE_HOSTS = ['chromewebstore.google.com', 'chrome.google.com'];
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.ts.net', '.home.arpa'];

function isPrivateIpv4(host: string): boolean {
  const [a, b, c] = host.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Only global unicast (2000::/3) without embedded IPv4 is allowed: no loopback, mapped, ULA or link-local. */
function isPrivateIpv6(host: string): boolean {
  const [head, second] = host.slice(1, -1).split(':');
  const first = parseInt(head || '0', 16);
  if (first < 0x2000 || first > 0x3fff) return true;
  // 6to4 and Teredo carry an IPv4 address inside.
  return first === 0x2002 || (first === 0x2001 && parseInt(second || '0', 16) === 0);
}

/**
 * Returns the parsed URL when the agent may go there, `null` otherwise. `daemonHost` is the
 * paired daemon, which is never reachable.
 */
export function checkUrl(raw: string, daemonHost: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname;
  if (!host || host.endsWith('.')) return null;
  if (host === normalizeHost(daemonHost)) return null;
  if (host.startsWith('[')) return isPrivateIpv6(host) ? null : url;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isPrivateIpv4(host) ? null : url;
  if (!host.includes('.') || host === 'localhost') return null;
  if (LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null;
  if (STORE_HOSTS.includes(host)) return null;
  return url;
}

function normalizeHost(host: string): string {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  try {
    return new URL(`http://${h.includes(':') && !h.startsWith('[') ? `[${h}]` : h}`).hostname;
  } catch {
    return h;
  }
}

/** A grant covers a hostname and its `www.` form, nothing else. */
export const siteOf = (url: URL): string => url.hostname.replace(/^www\./, '');

/** Chrome match patterns for exactly the hosts a site grant covers. */
export function sitePatterns(site: string): string[] {
  const isAddress = site.startsWith('[') || /^[\d.]+$/.test(site);
  const hosts = isAddress ? [site] : [site, `www.${site}`];
  return hosts.flatMap((host) => [`http://${host}/*`, `https://${host}/*`]);
}
