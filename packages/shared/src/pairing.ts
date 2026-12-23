export interface PairingConfig {
  host: string;
  port: number;
  token: string;
}

export function formatPairingUri(config: PairingConfig): string {
  const host = config.host.trim();
  if (!host) throw new Error('Host is required');
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    throw new Error('Port must be an integer between 1 and 65535');
  }
  if (!config.token.trim()) throw new Error('Token is required');
  return `tillr://${host}:${config.port}?token=${encodeURIComponent(config.token)}`;
}

export function parsePairingUri(uri: string): PairingConfig {
  const trimmed = uri.trim();
  // `helm://` and `shellgui://` are pre-rename schemes and are still accepted.
  if (!/^(tillr|helm|shellgui):\/\//.test(trimmed)) {
    throw new Error('Pairing URI must start with tillr://');
  }
  const normalized = trimmed.replace(/^(?:tillr|helm|shellgui):\/\//, 'http://');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error('Invalid pairing URI');
  }
  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : 7890;
  const token = parsed.searchParams.get('token')?.trim() ?? '';

  if (!host) throw new Error('Missing host in pairing URI');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid port in pairing URI');
  }
  if (!token) throw new Error('Missing token in pairing URI');

  return { host, port, token };
}
