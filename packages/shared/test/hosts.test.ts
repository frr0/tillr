import { describe, it, expect, vi } from 'vitest';
import { TillrClient, type ConnectionConfig } from '../src/client.js';
import { checkHost, parseHostInput } from '../src/hosts.js';
import { formatPairingUri, parsePairingUri } from '../src/pairing.js';

describe('tillrs pairing URIs', () => {
  it('round-trips with port 443 implicit', () => {
    const config = { scheme: 'https' as const, host: 'pc.example.com', port: 443, token: 'a+b' };
    const uri = formatPairingUri(config);
    expect(uri).toBe('tillrs://pc.example.com?token=a%2Bb');
    expect(parsePairingUri(uri)).toEqual(config);
  });

  it('keeps other ports, brackets IPv6 and ignores tls=1', () => {
    const uri = formatPairingUri({ scheme: 'https', host: 'fd00::1', port: 8443, token: 't' });
    expect(uri).toBe('tillrs://[fd00::1]:8443?token=t');
    expect(parsePairingUri(uri)).toEqual({ scheme: 'https', host: '[fd00::1]', port: 8443, token: 't' });
    expect(parsePairingUri('tillr://100.64.0.1?token=t&tls=1')).toEqual({ host: '100.64.0.1', port: 7890, token: 't' });
  });

  it('accepts any scheme case, like the Rust clients', () => {
    expect(parsePairingUri('TILLRS://h?token=t')).toEqual({ scheme: 'https', host: 'h', port: 443, token: 't' });
    expect(parsePairingUri('Tillr://h?token=t')).toEqual({ host: 'h', port: 7890, token: 't' });
  });

  it('brackets IPv6 hosts over http too', () => {
    const uri = formatPairingUri({ host: 'fd00::1', port: 7890, token: 't' });
    expect(uri).toBe('tillr://[fd00::1]:7890?token=t');
    expect(parsePairingUri(uri)).toEqual({ host: '[fd00::1]', port: 7890, token: 't' });
  });

  it.each(['tillrs://h', 'tillrs://a@evil.com?token=t', 'tillrs://h/base?token=t', 'tillrs://h:0?token=t'])(
    'rejects %s',
    (uri) => expect(() => parsePairingUri(uri)).toThrow(),
  );
});

describe('checkHost', () => {
  it('refuses leading zeros, which URLs read as octal', () => {
    expect(new URL('http://100.064.0.1').hostname).toBe('100.52.0.1');
    expect(checkHost('100.064.0.1')).toBe('forbidden');
    expect(() => new TillrClient({ host: '100.064.0.1', port: 7890, token: 't' })).toThrow();
  });

  it.each(['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.2', 'fd12::1', '[fc00::2]'])(
    'needs consent for http to %s',
    (host) => {
      expect(checkHost(host)).toBe('needs-consent');
      expect(checkHost(host, 'https')).toBe('ok');
    },
  );

  it.each([
    '172.15.0.1',
    '172.32.0.1',
    '8.8.8.8',
    'example.com',
    'nas.local',
    '010.0.0.1',
    'fe80::1',
    'fd::1',
    '::ffff:192.168.0.1',
  ])('forbids http to %s', (host) => expect(checkHost(host)).toBe('forbidden'));

  it('keeps Tailscale and localhost', () => {
    for (const host of ['localhost', '::1', '100.64.0.1', 'pc.tail.ts.net']) expect(checkHost(host, 'http')).toBe('ok');
  });

  it.each([
    'evil.com/',
    'a@b',
    'h:80',
    'http://h',
    'h?x',
    'h#x',
    'h\\x',
    'h x',
    ' h',
    'h\n',
    '',
    '[h]',
    '1.2.3.999',
  ])('rejects the https host %j', (host) => expect(checkHost(host, 'https')).toBe('forbidden'));

  it('forbids unknown schemes', () => expect(checkHost('localhost', 'ftp')).toBe('forbidden'));
});

describe('parseHostInput', () => {
  it('reads https URLs and leaves bare hosts alone', () => {
    expect(parseHostInput(' HTTPS://a.example.com/ ')).toEqual({ scheme: 'https', host: 'a.example.com' });
    expect(parseHostInput('https://[fd00::1]:8443')).toEqual({ scheme: 'https', host: '[fd00::1]', port: 8443 });
    expect(parseHostInput('100.64.0.1')).toEqual({ host: '100.64.0.1' });
  });

  it('refuses base paths and userinfo', () => {
    expect(() => parseHostInput('https://h/tillr')).toThrow('Base paths');
    expect(() => parseHostInput('https://a@b')).toThrow('Invalid');
  });
});

describe('TillrClient URLs', () => {
  const urls = async (config: Omit<ConnectionConfig, 'token'>) => {
    const fetchImpl = vi.fn(async (_url: unknown) => new Response(JSON.stringify({ ticket: 'k' })));
    const wsFactory = vi.fn((_url: string) => ({ close() {}, send() {}, readyState: 0 }) as unknown as WebSocket);
    const client = new TillrClient({ ...config, token: 't' }, { fetchImpl: fetchImpl as typeof fetch, wsFactory });
    await client.health();
    const terminal = client.connectTerminal('x', { onData: () => {}, onReplay: () => {} } as never);
    await vi.waitFor(() => expect(wsFactory).toHaveBeenCalled());
    terminal.close();
    return [String(fetchImpl.mock.calls[0]![0]), wsFactory.mock.calls[0]![0].split('/api')[0]];
  };

  it('builds http and https URLs', async () => {
    expect(await urls({ host: '100.64.0.1', port: 7890 })).toEqual([
      'http://100.64.0.1:7890/api/health',
      'ws://100.64.0.1:7890',
    ]);
    expect(await urls({ scheme: 'https', host: 'h.example.com', port: 443 })).toEqual([
      'https://h.example.com/api/health',
      'wss://h.example.com',
    ]);
    expect(await urls({ scheme: 'https', host: 'fd00::1', port: 8443 })).toEqual([
      'https://[fd00::1]:8443/api/health',
      'wss://[fd00::1]:8443',
    ]);
  });

  it('requires consent for private IPs and never downgrades a scheme', () => {
    const base = { host: '192.168.1.2', port: 7890, token: 't' };
    expect(() => new TillrClient(base)).toThrow('unencrypted');
    expect(() => new TillrClient({ ...base, allowInsecure: true })).not.toThrow();
    expect(() => new TillrClient({ ...base, host: 'example.com', allowInsecure: true })).toThrow('HTTPS');
    expect(() => new TillrClient({ ...base, host: 'localhost', scheme: 'ws' as never })).toThrow('scheme');
  });
});
