import { describe, it, expect, vi, afterEach } from 'vitest';
import { CHROME_EXTENSION_ID } from '@tillr/shared';
import { isAllowedOrigin, TicketStore, verifyBearerToken } from '../src/auth.js';

describe('verifyBearerToken', () => {
  const token = 'a'.repeat(64);

  it('accepts matching Bearer header and raw token', () => {
    expect(verifyBearerToken(token, `Bearer ${token}`)).toBe(true);
    expect(verifyBearerToken(token, token)).toBe(true);
  });

  it('rejects missing, wrong-length, or mismatched tokens', () => {
    expect(verifyBearerToken(token, undefined)).toBe(false);
    expect(verifyBearerToken(token, '')).toBe(false);
    expect(verifyBearerToken(token, 'Bearer short')).toBe(false);
    expect(verifyBearerToken(token, `Bearer ${'b'.repeat(64)}`)).toBe(false);
  });
});

describe('TicketStore', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps default tickets single-use with a 30s ttl', () => {
    vi.useFakeTimers();
    const store = new TicketStore();
    const a = store.issue('apk');
    expect(a.expiresInMs).toBe(30_000);
    expect(store.consume(a.ticket, 'apk')).toBe(true);
    expect(store.consume(a.ticket, 'apk')).toBe(false);
    const b = store.issue('apk');
    vi.advanceTimersByTime(30_001);
    expect(store.consume(b.ticket, 'apk')).toBe(false);
  });

  it('allows reusable apk tickets until expiry', () => {
    vi.useFakeTimers();
    const store = new TicketStore();
    const { ticket, expiresInMs } = store.issue('apk', undefined, { ttlMs: 600_000, reusable: true });
    expect(expiresInMs).toBe(600_000);
    expect(store.consume(ticket, 'apk')).toBe(true);
    vi.advanceTimersByTime(599_000);
    expect(store.consume(ticket, 'apk')).toBe(true);
    expect(store.consume(ticket, 'terminal', 'x')).toBe(false);
    vi.advanceTimersByTime(2_000);
    expect(store.consume(ticket, 'apk')).toBe(false);
  });

  it('ignores reusable for non-apk purposes', () => {
    const store = new TicketStore();
    const { ticket } = store.issue('notifications', undefined, { reusable: true });
    expect(store.consume(ticket, 'notifications')).toBe(true);
    expect(store.consume(ticket, 'notifications')).toBe(false);
  });
});

describe('isAllowedOrigin', () => {
  it('accepts only the tillr Chrome extension', () => {
    expect(isAllowedOrigin(`chrome-extension://${CHROME_EXTENSION_ID}`)).toBe(true);
    expect(isAllowedOrigin('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(false);
    expect(isAllowedOrigin(`chrome-extension://${CHROME_EXTENSION_ID}x`)).toBe(false);
    expect(isAllowedOrigin(`moz-extension://${CHROME_EXTENSION_ID}`)).toBe(false);
    expect(isAllowedOrigin(`https://${CHROME_EXTENSION_ID}`)).toBe(false);
    expect(isAllowedOrigin('null')).toBe(false);
    expect(isAllowedOrigin(`chrome-extension://${CHROME_EXTENSION_ID}/page`)).toBe(false);
    expect(isAllowedOrigin(`chrome-extension://${CHROME_EXTENSION_ID}?q=1`)).toBe(false);
  });
});
