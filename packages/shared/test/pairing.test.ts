import { describe, it, expect } from 'vitest';
import { formatPairingUri, parsePairingUri } from '../src/pairing.js';

describe('pairing URI', () => {
  it('round-trips host, port, and token', () => {
    const uri = formatPairingUri({ host: '100.64.0.12', port: 7890, token: 'abc123' });
    expect(uri).toBe('tillr://100.64.0.12:7890?token=abc123');
    expect(parsePairingUri(uri)).toEqual({ host: '100.64.0.12', port: 7890, token: 'abc123' });
  });

  it('rejects invalid scheme or missing token', () => {
    expect(() => parsePairingUri('http://100.64.0.12:7890')).toThrow();
    expect(() => parsePairingUri('tillr://100.64.0.12:7890')).toThrow();
    expect(parsePairingUri('shellgui://100.64.0.12:7890?token=abc').token).toBe('abc');
    expect(() => parsePairingUri('tillr://100.64.0.12:99999?token=abc')).toThrow();
  });

  it('still accepts the legacy helm:// and shellgui:// schemes', () => {
    const expected = { host: '100.64.0.12', port: 7890, token: 'abc' };
    expect(parsePairingUri('helm://100.64.0.12:7890?token=abc')).toEqual(expected);
    expect(parsePairingUri('shellgui://100.64.0.12:7890?token=abc')).toEqual(expected);
  });
});
