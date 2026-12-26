import crypto from 'node:crypto';
import {
  BROWSER_MAX_ELEMENTS,
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_PAGE_CHARS,
  BROWSER_REQUEST_TIMEOUT_MS,
  type BrowserAction,
  type BrowserElement,
  type BrowserErrorCode,
  type BrowserPage,
  type BrowserServerFrame,
} from '@tillr/shared';

/** The part of a WebSocket the bridge uses. */
export interface BrowserSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: Buffer, isBinary: boolean) => void): unknown;
  on(event: 'close' | 'error', listener: () => void): unknown;
}

export class BrowserBridgeError extends Error {
  constructor(readonly code: BrowserErrorCode | 'no_client' | 'timeout', message: string) {
    super(message);
    this.name = 'BrowserBridgeError';
  }
}

export const NO_BROWSER_CLIENT_MESSAGE = 'No browser is connected. Open this chat in the tillr side panel.';

const ERROR_CODES: ReadonlySet<string> = new Set<BrowserErrorCode>([
  'denied', 'blocked_url', 'sensitive_field', 'no_tab', 'stale_ref', 'page_error', 'cancelled',
]);
const OPEN = 1;

interface Pending {
  requestId: string;
  action: BrowserAction;
  sent: boolean;
  resolve: (page: BrowserPage) => void;
  reject: (error: BrowserBridgeError) => void;
  dispose: () => void;
}

interface Channel {
  socket: BrowserSocket;
  /** Head is the request in flight; the rest wait for it. */
  queue: Pending[];
}

type ParsedResult =
  | { ok: true; page: BrowserPage }
  | { ok: false; code: BrowserErrorCode; message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOnly = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const clamp = (value: string, max: number) => (value.length > max ? value.slice(0, max) : value);

function parseElement(value: unknown): BrowserElement | null {
  if (!isRecord(value) || !hasOnly(value, ['ref', 'role', 'name', 'href'])) return null;
  const { ref, role, name, href } = value;
  if (typeof ref !== 'string' || typeof role !== 'string' || typeof name !== 'string') return null;
  if (href !== undefined && typeof href !== 'string') return null;
  return {
    ref: clamp(ref, 64),
    role: clamp(role, 64),
    name: clamp(name, 200),
    ...(href !== undefined ? { href: clamp(href, 2000) } : {}),
  };
}

function parsePage(value: unknown): BrowserPage | null {
  if (!isRecord(value) || !hasOnly(value, ['url', 'title', 'text', 'offset', 'totalChars', 'nextOffset', 'elements'])) return null;
  const { url, title, text, offset, totalChars, nextOffset, elements } = value;
  if (typeof url !== 'string' || typeof title !== 'string' || typeof text !== 'string') return null;
  if (!isCount(offset) || !isCount(totalChars) || (nextOffset !== undefined && !isCount(nextOffset))) return null;
  if (!Array.isArray(elements)) return null;
  const parsed: BrowserElement[] = [];
  for (const element of elements.slice(0, BROWSER_MAX_ELEMENTS)) {
    const item = parseElement(element);
    if (!item) return null;
    parsed.push(item);
  }
  const next = text.length > BROWSER_PAGE_CHARS ? offset + BROWSER_PAGE_CHARS : nextOffset;
  return {
    url: clamp(url, 2000),
    title: clamp(title, 500),
    text: clamp(text, BROWSER_PAGE_CHARS),
    offset,
    totalChars,
    ...(next !== undefined ? { nextOffset: next } : {}),
    elements: parsed,
  };
}

function parseResult(frame: Record<string, unknown>): ParsedResult | null {
  if (frame.type !== 'browser_result') return null;
  if (frame.ok === true) {
    if (!hasOnly(frame, ['type', 'requestId', 'ok', 'page'])) return null;
    const page = parsePage(frame.page);
    return page ? { ok: true, page } : null;
  }
  if (frame.ok !== false || !hasOnly(frame, ['type', 'requestId', 'ok', 'code', 'message'])) return null;
  const { code, message } = frame;
  if (typeof code !== 'string' || !ERROR_CODES.has(code) || typeof message !== 'string') return null;
  return { ok: false, code: code as BrowserErrorCode, message: clamp(message, 500) };
}

/**
 * Forwards browser tool calls of a session to the one extension client showing it.
 * Requests are serialized per session and never replayed. Page content and URLs are never logged.
 */
export class BrowserBridge {
  private readonly channels = new Map<string, Channel>();

  constructor(private readonly timeoutMs: number = BROWSER_REQUEST_TIMEOUT_MS) {}

  /** True when at least one extension client is connected. */
  hasClient(): boolean {
    return [...this.channels.values()].some((channel) => channel.socket.readyState === OPEN);
  }

  /** Registers the client of a session, replacing (and failing the requests of) a previous one. */
  attach(sessionId: string, socket: BrowserSocket): void {
    const previous = this.channels.get(sessionId);
    const channel: Channel = { socket, queue: [] };
    this.channels.set(sessionId, channel);
    if (previous) {
      this.failAll(previous, 'cancelled', 'The browser connection was replaced by another one.');
      previous.socket.close(4000, 'Replaced');
    }
    const drop = () => {
      if (this.channels.get(sessionId) !== channel) return;
      this.channels.delete(sessionId);
      this.failAll(channel, 'cancelled', 'The browser disconnected before answering.');
    };
    socket.on('close', drop);
    socket.on('error', drop);
    socket.on('message', (data, isBinary) => {
      if (this.channels.get(sessionId) === channel) this.receive(channel, data, isBinary);
    });
  }

  request(sessionId: string, action: BrowserAction, signal?: AbortSignal): Promise<BrowserPage> {
    const channel = this.channels.get(sessionId);
    if (!channel || channel.socket.readyState !== OPEN) {
      return Promise.reject(new BrowserBridgeError('no_client', NO_BROWSER_CLIENT_MESSAGE));
    }
    if (signal?.aborted) return Promise.reject(new BrowserBridgeError('cancelled', 'Cancelled.'));
    return new Promise((resolve, reject) => {
      const abort = () => this.drop(channel, pending, new BrowserBridgeError('cancelled', 'Cancelled.'));
      const timer = setTimeout(
        () => this.drop(channel, pending, new BrowserBridgeError('timeout', 'The browser did not answer in time.')),
        this.timeoutMs,
      );
      const pending: Pending = {
        requestId: crypto.randomUUID(),
        action,
        sent: false,
        resolve,
        reject,
        dispose: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
        },
      };
      signal?.addEventListener('abort', abort, { once: true });
      channel.queue.push(pending);
      this.pump(channel);
    });
  }

  /** Turn cancel or process stop: fails the requests and keeps the client connected. */
  cancelSession(sessionId: string): void {
    const channel = this.channels.get(sessionId);
    if (!channel) return;
    this.cancelInFlight(channel);
    this.failAll(channel, 'cancelled', 'Cancelled.');
  }

  /** Session end: fails the requests and closes the client. */
  endSession(sessionId: string): void {
    const channel = this.channels.get(sessionId);
    if (!channel) return;
    this.cancelSession(sessionId);
    this.channels.delete(sessionId);
    channel.socket.close(1000, 'Session ended');
  }

  close(): void {
    for (const sessionId of [...this.channels.keys()]) this.endSession(sessionId);
  }

  private send(channel: Channel, frame: BrowserServerFrame): boolean {
    if (channel.socket.readyState !== OPEN) return false;
    try {
      channel.socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private cancelInFlight(channel: Channel): void {
    const head = channel.queue[0];
    if (head?.sent) this.send(channel, { type: 'browser_cancel', requestId: head.requestId });
  }

  private pump(channel: Channel): void {
    const head = channel.queue[0];
    if (!head || head.sent) return;
    head.sent = true;
    if (!this.send(channel, { type: 'browser_request', requestId: head.requestId, request: head.action })) {
      this.failAll(channel, 'cancelled', 'The browser disconnected before answering.');
    }
  }

  /** Removes one request (cancel or timeout). */
  private drop(channel: Channel, pending: Pending, error: BrowserBridgeError): void {
    const index = channel.queue.indexOf(pending);
    if (index < 0) return;
    channel.queue.splice(index, 1);
    pending.dispose();
    if (pending.sent) this.send(channel, { type: 'browser_cancel', requestId: pending.requestId });
    pending.reject(error);
    this.pump(channel);
  }

  private failAll(channel: Channel, code: BrowserErrorCode, message: string): void {
    for (const pending of channel.queue.splice(0)) {
      pending.dispose();
      pending.reject(new BrowserBridgeError(code, message));
    }
  }

  private receive(channel: Channel, data: Buffer, isBinary: boolean): void {
    const head = channel.queue[0];
    if (!head?.sent) return;
    const invalid = () => this.settle(channel, head, { ok: false, code: 'page_error', message: 'The browser sent an invalid response.' });
    // An oversized or binary frame is not parsed, so it can only belong to the request in flight.
    if (isBinary || data.length > BROWSER_MAX_FRAME_BYTES) return invalid();
    let frame: unknown;
    try {
      frame = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (!isRecord(frame) || frame.requestId !== head.requestId) return;
    const result = parseResult(frame);
    if (!result) return invalid();
    this.settle(channel, head, result);
  }

  private settle(channel: Channel, pending: Pending, result: ParsedResult): void {
    channel.queue.shift();
    pending.dispose();
    if (result.ok) pending.resolve(result.page);
    else pending.reject(new BrowserBridgeError(result.code, result.message));
    this.pump(channel);
  }
}
