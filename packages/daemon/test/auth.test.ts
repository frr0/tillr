import { describe, it, expect } from 'vitest';
import { verifyBearerToken } from '../src/auth.js';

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
