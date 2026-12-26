import crypto from 'node:crypto';
import { CHROME_EXTENSION_ID, type AuthTicketPurpose } from '@tillr/shared';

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

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  // Compared as a whole: nothing before or after the extension id is accepted.
  if (origin === `chrome-extension://${CHROME_EXTENSION_ID}`) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol === 'capacitor:' && parsed.hostname === 'localhost') {
    return true;
  }
  if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && LOCAL_HOSTS.has(parsed.hostname)) {
    return true;
  }
  return false;
}

interface TicketEntry {
  purpose: AuthTicketPurpose;
  sessionId?: string;
  expiresAt: number;
  reusable?: boolean;
}

export class TicketStore {
  private readonly tickets = new Map<string, TicketEntry>();

  constructor(private readonly ttlMs: number = 30_000) {}

  private prune(now: number): void {
    for (const [key, entry] of this.tickets) {
      if (entry.expiresAt <= now) {
        this.tickets.delete(key);
      }
    }
  }

  issue(
    purpose: AuthTicketPurpose,
    sessionId?: string,
    options?: { ttlMs?: number; reusable?: boolean },
  ): { ticket: string; expiresInMs: number } {
    // Reusable tickets are only allowed for APK downloads.
    const reusable = options?.reusable === true && purpose === 'apk';
    const ttlMs = options?.ttlMs ?? this.ttlMs;
    const now = Date.now();
    this.prune(now);
    const ticket = crypto.randomBytes(32).toString('hex');
    this.tickets.set(ticket, {
      purpose,
      sessionId,
      expiresAt: now + ttlMs,
      ...(reusable ? { reusable } : {}),
    });
    return { ticket, expiresInMs: ttlMs };
  }

  /** Consumes a single-use ticket and returns the session it was bound to, or null. */
  consumeBound(ticket: unknown, purpose: AuthTicketPurpose): string | null {
    if (typeof ticket !== 'string') return null;
    const sessionId = this.tickets.get(ticket)?.sessionId;
    return this.consume(ticket, purpose) && sessionId ? sessionId : null;
  }

  /** A browser ticket names one session (side panel) or none (the browser link). */
  consumeBrowser(ticket: unknown): { sessionId?: string } | null {
    if (typeof ticket !== 'string') return null;
    const sessionId = this.tickets.get(ticket)?.sessionId;
    return this.consume(ticket, 'browser') ? { sessionId } : null;
  }

  /** Makes the unused tickets of a session useless. */
  revoke(purpose: AuthTicketPurpose, sessionId: string): void {
    for (const [key, entry] of this.tickets) {
      if (entry.purpose === purpose && entry.sessionId === sessionId) this.tickets.delete(key);
    }
  }

  consume(
    ticket: unknown,
    expectedPurpose: AuthTicketPurpose,
    expectedSessionId?: string,
  ): boolean {
    if (typeof ticket !== 'string' || !ticket) return false;
    const now = Date.now();
    this.prune(now);
    const entry = this.tickets.get(ticket);
    if (!entry) return false;
    if (entry.expiresAt <= now) {
      this.tickets.delete(ticket);
      return false;
    }
    if (entry.purpose !== expectedPurpose) return false;
    if (expectedPurpose === 'stream' && entry.sessionId !== expectedSessionId) return false;
    if (!entry.reusable) this.tickets.delete(ticket);
    return true;
  }
}
