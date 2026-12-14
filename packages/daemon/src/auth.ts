import crypto from 'node:crypto';

export function verifyBearerToken(expected: string, headerOrToken: unknown): boolean {
  if (!expected || typeof headerOrToken !== 'string' || !headerOrToken) return false;
  const raw = headerOrToken.startsWith('Bearer ')
    ? headerOrToken.slice('Bearer '.length).trim()
    : headerOrToken.trim();

  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(raw, 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}
