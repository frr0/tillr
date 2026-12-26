// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { checkUrl, siteOf, sitePatterns } from '../src/browser/urlRules';

const DAEMON = 'daemon.example.org';

describe('checkUrl', () => {
  it.each([
    'file:///etc/passwd', 'chrome://settings', 'chrome-extension://abc/x.html', 'javascript:alert(1)',
    'data:text/html,x', 'ftp://example.com', 'about:blank', 'view-source:https://example.com', 'not a url', '',
    'https://user@example.com', 'https://user:pw@example.com', 'https://:pw@example.com',
    'http://localhost', 'http://LOCALHOST:7890', 'http://localhost.', 'http://a.localhost', 'http://ｌｏｃａｌｈｏｓｔ',
    'http://printer.local', 'http://db.internal', 'http://box.tail1234.ts.net', 'http://nas.home.arpa',
    'http://router', 'http://intranet./', 'http://example.com./',
    'http://127.0.0.1', 'http://127.1', 'http://2130706433', 'http://0x7f.0.0.1', 'http://017700000001',
    'http://0x7f000001', 'http://127。0。0。1', 'http://%31%32%37.0.0.1',
    'http://0.0.0.0', 'http://0', 'http://10.1.2.3', 'http://172.16.0.1', 'http://172.31.255.255',
    'http://192.168.1.1', 'http://169.254.169.254', 'http://100.64.0.1', 'http://100.127.255.255',
    'http://224.0.0.1', 'http://255.255.255.255', 'http://198.18.0.1',
    'http://[::1]', 'http://[0:0:0:0:0:0:0:1]', 'http://[::]', 'http://[::ffff:127.0.0.1]',
    'http://[::ffff:7f00:1]', 'http://[::ffff:8.8.8.8]', 'http://[::127.0.0.1]', 'http://[64:ff9b::7f00:1]',
    'http://[2002:7f00:1::]', 'http://[2001:0:1234::1]', 'http://[fc00::1]', 'http://[fd7a:115c:a1e0::1]',
    'http://[fe80::1]', 'http://[fec0::1]', 'http://[ff02::1]',
    'https://chromewebstore.google.com/detail/x', 'https://chrome.google.com/webstore', 'https://CHROME.google.com',
    `https://${DAEMON}/api`, `http://DAEMON.example.org:1234`,
  ])('blocks %s', (url) => {
    expect(checkUrl(url, DAEMON)).toBeNull();
  });

  it.each([
    'https://example.com/a?b=1', 'http://www.example.co.uk', 'https://google.com', 'http://8.8.8.8',
    'http://172.32.0.1', 'http://100.63.255.255', 'http://100.128.0.1', 'http://[2606:4700::1111]',
    'https://localhost.example.com', 'https://bücher.de',
  ])('allows %s', (url) => {
    expect(checkUrl(url, DAEMON)).not.toBeNull();
  });

  it('blocks a paired daemon given as an address in any form', () => {
    expect(checkUrl('http://[2606:4700::1111]', '2606:4700:0:0::1111')).toBeNull();
    expect(checkUrl('http://8.8.8.8', '8.8.8.8')).toBeNull();
  });
});

describe('sites', () => {
  it('covers a host and its www form only', () => {
    expect(siteOf(new URL('https://www.example.com'))).toBe('example.com');
    expect(siteOf(new URL('https://mail.example.com'))).toBe('mail.example.com');
    expect(sitePatterns('example.com')).toEqual([
      'http://example.com/*', 'https://example.com/*', 'http://www.example.com/*', 'https://www.example.com/*',
    ]);
    expect(sitePatterns('8.8.8.8')).toEqual(['http://8.8.8.8/*', 'https://8.8.8.8/*']);
  });
});
