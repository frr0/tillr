// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { wipeSites } from '../src/browser/sites';
import { checkUrl } from '../src/browser/urlRules';
import { originPattern, pair, readPairingForm, unpair } from '../src/pairing';
import { fakeChrome, fakeDaemon } from './fakes';

afterEach(() => vi.unstubAllGlobals());

const config = { scheme: 'https' as const, host: 'pc.example.com', port: 443, token: 't' };

describe('pairing over TLS', () => {
  it('reads tillrs URIs and https hosts', () => {
    const form = { uri: '', host: '', port: '', token: '' };
    expect(readPairingForm({ ...form, uri: 'tillrs://pc.example.com?token=t' })).toEqual(config);
    expect(readPairingForm({ ...form, host: 'https://pc.example.com', token: 't' })).toEqual(config);
    expect(readPairingForm({ ...form, host: '100.64.0.1', token: 't' })).toEqual({
      host: '100.64.0.1',
      port: 7890,
      token: 't',
    });
  });

  it('requests and removes only the https pattern', async () => {
    const { chrome } = fakeChrome();
    await pair(config, fakeDaemon().options);
    expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: ['https://pc.example.com/*'] });
    await unpair(config);
    expect(chrome.permissions.remove).toHaveBeenCalledWith({ origins: ['https://pc.example.com/*'] });
    expect(originPattern('fd00::1', 'https')).toBe('https://[fd00::1]/*');
  });

  it('keeps the daemon host blocked and unreleased on both schemes', async () => {
    const { chrome } = fakeChrome();
    expect(checkUrl('http://pc.example.com/', config.host)).toBeNull();
    expect(checkUrl('https://pc.example.com/', config.host)).toBeNull();
    await wipeSites(config.host, ['pc.example.com']);
    expect(chrome.permissions.remove).toHaveBeenCalledWith({
      origins: ['http://www.pc.example.com/*', 'https://www.pc.example.com/*'],
    });
  });
});
