import crypto from 'node:crypto';
import {
  BROWSER_CLOSE_IN_USE,
  BROWSER_CLOSE_REPLACED,
  BROWSER_LINK_TIMEOUT_MS,
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_REQUEST_TIMEOUT_MS,
  type BrowserAction,
  type BrowserConfirm,
  type BrowserConfirmDecision,
  type BrowserErrorCode,
  type BrowserLinkServerFrame,
  type BrowserPage,
  type BrowserServerFrame,
} from '@tillr/shared';
import {
  hasOnly,
  isConfirmId,
  isDecision,
  isRecord,
  parseConfirm,
  parseResult,
  parseSite,
  type ParsedResult,
} from './browserFrames.js';

/** The part of a WebSocket the bridge uses. */
export interface BrowserSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: Buffer, isBinary: boolean) => void): unknown;
  on(event: 'close' | 'error', listener: () => void): unknown;
}

export class BrowserBridgeError extends Error {
  constructor(readonly code: BrowserErrorCode | 'no_client' | 'timeout' | 'busy' | 'no_grant', message: string) {
    super(message);
    this.name = 'BrowserBridgeError';
  }
}

export const NO_BROWSER_CLIENT_MESSAGE =
  'Chrome is not connected. Ask the user to open Chrome with the tillr extension; do not retry until they have.';
export const BROWSER_BUSY_MESSAGE =
  'The browser is busy, used by another chat. Do not retry now; tell the user if you cannot continue without it.';
export const BROWSER_OFF_MESSAGE = 'Browser access is turned off for this chat. Do not retry.';

const OPEN = 1;
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** What the bridge needs to know about, and tell, the chats. */
export interface BrowserSessions {
  /** The Browser grant of the chat is on. */
  granted(sessionId: string): boolean;
  /** Granted, and its agent process (if any) runs with approvals. */
  mayCall(sessionId: string): boolean;
  grantedSessions(): string[];
  /** A turn is running. */
  running(sessionId: string): boolean;
  /** A tool call is on its way to Chrome: web content will reach the chat. */
  forwarded(sessionId: string): void;
  /** Something in the browser status of one chat, or of all granted ones, may have changed. */
  changed(sessionId?: string): void;
  /** Stop pressed in Chrome. */
  stop(sessionId: string): void;
}

export interface BrowserConfirmation {
  /** An answer given in an extension page. The first answer, from anywhere, wins. */
  answer(decision: BrowserConfirmDecision): void;
  result: Promise<BrowserConfirmDecision>;
}

/** Asks the user in the owning chat. Aborting the signal cancels the question (a `deny`). */
export type BrowserConfirmer = (sessionId: string, confirm: BrowserConfirm, signal: AbortSignal) => BrowserConfirmation;

interface Pending {
  requestId: string;
  sessionId: string;
  action: BrowserAction;
  sent: boolean;
  confirm?: { confirmId: string; abort: AbortController; answer: BrowserConfirmation['answer'] };
  resolve: (page: BrowserPage) => void;
  reject: (error: BrowserBridgeError) => void;
  dispose: () => void;
}

interface Channel {
  socket: BrowserSocket;
  /** Head is the request in flight; the rest wait for it. */
  queue: Pending[];
}

/** The one connection that serves every granted chat. */
interface Link extends Channel {
  clientId: string;
  /** Chats this connection has heard of. */
  known: Set<string>;
  silence?: NodeJS.Timeout;
}

interface Lock {
  sessionId: string;
  site: string | null;
  waitingForSite?: string;
}

/**
 * Forwards browser tool calls to the extension: over the link when one is connected, otherwise to
 * the side panel showing that chat. One chat controls the browser at a time. Requests are serialized
 * and never replayed. Page content, URLs and typed text are never logged.
 */
export class BrowserBridge {
  private readonly channels = new Map<string, Channel>();
  private link?: Link;
  private lock?: Lock;
  private sessions?: BrowserSessions;
  private confirmer?: BrowserConfirmer;

  constructor(
    private readonly timeoutMs: number = BROWSER_REQUEST_TIMEOUT_MS,
    private readonly linkTimeoutMs: number = BROWSER_LINK_TIMEOUT_MS,
  ) {}

  bind(sessions: BrowserSessions): void {
    this.sessions = sessions;
  }

  setConfirmer(confirmer: BrowserConfirmer): void {
    this.confirmer = confirmer;
  }

  /** True when at least one extension client is connected. */
  hasClient(): boolean {
    return this.openLink() !== undefined || [...this.channels.values()].some((c) => c.socket.readyState === OPEN);
  }

  /** Chrome can serve this chat. */
  connected(sessionId: string): boolean {
    return this.openLink() !== undefined || this.channels.get(sessionId)?.socket.readyState === OPEN;
  }

  /** Control state of the chat holding the browser. */
  control(sessionId: string): { site: string | null; waitingForSite?: string } | undefined {
    if (this.lock?.sessionId !== sessionId) return undefined;
    const { site, waitingForSite } = this.lock;
    return { site, ...(waitingForSite ? { waitingForSite } : {}) };
  }

  /** Registers the side panel of a session, replacing (and failing the requests of) a previous one. */
  attach(sessionId: string, socket: BrowserSocket): void {
    const previous = this.channels.get(sessionId);
    const channel: Channel = { socket, queue: [] };
    this.channels.set(sessionId, channel);
    if (previous) {
      this.failAll(previous, 'cancelled', 'The browser connection was replaced by another one.');
      previous.socket.close(BROWSER_CLOSE_REPLACED, 'Replaced');
    }
    const drop = () => {
      if (this.channels.get(sessionId) !== channel) return;
      this.channels.delete(sessionId);
      this.failAll(channel, 'cancelled', 'The browser disconnected before answering.');
      // A closing panel must not free a browser that is controlled over the link.
      if (!this.openLink() && !this.hasPending(sessionId)) this.release(sessionId);
      this.sessions?.changed(sessionId);
    };
    socket.on('close', drop);
    socket.on('error', drop);
    socket.on('message', (data, isBinary) => {
      if (this.channels.get(sessionId) === channel) this.receive(channel, data, isBinary);
    });
    this.sessions?.changed(sessionId);
  }

  /** Opens the link. The caller has already authenticated the socket. */
  attachLink(socket: BrowserSocket, clientId: unknown, takeover: boolean): void {
    if (!this.sessions || typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) {
      socket.close(1008, 'Invalid browser link');
      return;
    }
    const previous = this.openLink();
    if (previous && previous.clientId !== clientId && !takeover) {
      socket.close(BROWSER_CLOSE_IN_USE, 'In use');
      return;
    }
    if (this.link) this.dropLink(this.link, BROWSER_CLOSE_REPLACED, 'Replaced');
    const link: Link = { socket, clientId, queue: [], known: new Set() };
    this.link = link;
    const drop = () => this.dropLink(link);
    socket.on('close', drop);
    socket.on('error', drop);
    socket.on('message', (data, isBinary) => {
      if (this.link !== link) return;
      this.watch(link);
      this.receive(link, data, isBinary);
    });
    this.watch(link);
    const granted = this.sessions.grantedSessions();
    for (const sessionId of granted) link.known.add(sessionId);
    this.sendLink(link, { type: 'browser_hello', sessions: granted });
    this.sessions.changed();
  }

  request(sessionId: string, action: BrowserAction, signal?: AbortSignal): Promise<BrowserPage> {
    const fail = (code: BrowserBridgeError['code'], message: string) =>
      Promise.reject(new BrowserBridgeError(code, message));
    if (this.sessions && !this.sessions.mayCall(sessionId)) return fail('no_grant', BROWSER_OFF_MESSAGE);
    const channel = this.openLink() ?? this.channels.get(sessionId);
    if (!channel || channel.socket.readyState !== OPEN) return fail('no_client', NO_BROWSER_CLIENT_MESSAGE);
    if (signal?.aborted) return fail('cancelled', 'Cancelled.');
    if (this.lock && this.lock.sessionId !== sessionId) return fail('busy', BROWSER_BUSY_MESSAGE);
    const acquired = !this.lock;
    this.lock ??= { sessionId, site: null };
    return new Promise((resolve, reject) => {
      const abort = () => this.drop(channel, pending, new BrowserBridgeError('cancelled', 'Cancelled.'));
      const timer = setTimeout(
        () => this.drop(channel, pending, new BrowserBridgeError('timeout', 'The browser did not answer in time.')),
        this.timeoutMs,
      );
      const pending: Pending = {
        requestId: crypto.randomUUID(),
        sessionId,
        action,
        sent: false,
        resolve,
        reject,
        dispose: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          pending.confirm?.abort.abort();
        },
      };
      signal?.addEventListener('abort', abort, { once: true });
      channel.queue.push(pending);
      if (acquired) this.sessions?.changed(sessionId);
      this.pump(channel);
    });
  }

  /** Turn cancel or process stop: fails the requests, frees the browser, keeps the clients. */
  cancelSession(sessionId: string): void {
    for (const channel of this.channelsOf(sessionId)) {
      const [mine, others] = [
        channel.queue.filter((p) => p.sessionId === sessionId),
        channel.queue.filter((p) => p.sessionId !== sessionId),
      ];
      channel.queue = others;
      for (const pending of mine) {
        pending.dispose();
        if (pending.sent) this.sendCancel(channel, pending.requestId);
        pending.reject(new BrowserBridgeError('cancelled', 'Cancelled.'));
      }
      this.pump(channel);
    }
    this.release(sessionId);
  }

  /** The grant ended: nothing of this chat stays in Chrome. */
  revoke(sessionId: string, closeCode = 1008): void {
    this.cancelSession(sessionId);
    const link = this.openLink();
    if (link) {
      link.known.delete(sessionId);
      this.sendLink(link, { type: 'browser_release', sessionId });
    }
    const channel = this.channels.get(sessionId);
    if (!channel) return;
    this.channels.delete(sessionId);
    channel.socket.close(closeCode, closeCode === 1000 ? 'Session ended' : 'Browser tools unavailable');
  }

  /** Session end. */
  endSession(sessionId: string): void {
    if (this.link?.known.has(sessionId) || this.channels.has(sessionId)) this.revoke(sessionId, 1000);
    else this.cancelSession(sessionId);
  }

  /** The turn is over. Calls still in flight (background work) free the browser when they settle. */
  turnEnded(sessionId: string): void {
    if (!this.hasPending(sessionId)) this.release(sessionId);
  }

  close(): void {
    for (const sessionId of [...this.channels.keys()]) this.endSession(sessionId);
    if (this.link) this.dropLink(this.link, 1001, 'Shutting down');
  }

  private openLink(): Link | undefined {
    return this.link?.socket.readyState === OPEN ? this.link : undefined;
  }

  private channelsOf(sessionId: string): Channel[] {
    return [this.link, this.channels.get(sessionId)].filter((c): c is Channel => c !== undefined);
  }

  private hasPending(sessionId: string): boolean {
    return this.channelsOf(sessionId).some((c) => c.queue.some((p) => p.sessionId === sessionId));
  }

  private release(sessionId: string): void {
    if (this.lock?.sessionId !== sessionId) return;
    this.lock = undefined;
    this.sessions?.changed(sessionId);
  }

  /** After a request left the queue. */
  private settled(sessionId: string, wasInFlight = true): void {
    if (this.lock?.sessionId !== sessionId) return;
    if (wasInFlight && this.lock.waitingForSite) {
      delete this.lock.waitingForSite;
      this.sessions?.changed(sessionId);
    }
    if (!this.hasPending(sessionId) && !this.sessions?.running(sessionId)) this.release(sessionId);
  }

  private watch(link: Link): void {
    clearTimeout(link.silence);
    link.silence = setTimeout(() => this.dropLink(link, 1001, 'Timed out'), this.linkTimeoutMs);
    link.silence.unref?.();
  }

  private dropLink(link: Link, closeCode?: number, reason?: string): void {
    clearTimeout(link.silence);
    if (this.link !== link) return;
    this.link = undefined;
    this.failAll(link, 'cancelled', 'The browser disconnected before answering.');
    if (closeCode !== undefined) link.socket.close(closeCode, reason);
    if (this.lock && !this.hasPending(this.lock.sessionId)) this.release(this.lock.sessionId);
    this.sessions?.changed();
  }

  private send(channel: Channel, frame: BrowserServerFrame | BrowserLinkServerFrame): boolean {
    if (channel.socket.readyState !== OPEN) return false;
    try {
      channel.socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private sendLink(link: Link, frame: BrowserLinkServerFrame): void {
    this.send(link, frame);
  }

  private sendCancel(channel: Channel, requestId: string): void {
    this.send(channel, { type: 'browser_cancel', requestId });
  }

  private pump(channel: Channel): void {
    const head = channel.queue[0];
    if (!head || head.sent) return;
    if (this.sessions && !this.sessions.mayCall(head.sessionId)) {
      this.drop(channel, head, new BrowserBridgeError('no_grant', BROWSER_OFF_MESSAGE));
      return;
    }
    head.sent = true;
    const link = channel === this.link ? this.link : undefined;
    link?.known.add(head.sessionId);
    const frame = { type: 'browser_request' as const, requestId: head.requestId, request: head.action };
    if (!this.send(channel, link ? { ...frame, sessionId: head.sessionId } : frame)) {
      this.failAll(channel, 'cancelled', 'The browser disconnected before answering.');
      return;
    }
    this.sessions?.forwarded(head.sessionId);
  }

  /** Removes one request (cancel or timeout). */
  private drop(channel: Channel, pending: Pending, error: BrowserBridgeError): void {
    const index = channel.queue.indexOf(pending);
    if (index < 0) return;
    channel.queue.splice(index, 1);
    pending.dispose();
    if (pending.sent) this.sendCancel(channel, pending.requestId);
    pending.reject(error);
    this.pump(channel);
    this.settled(pending.sessionId, pending.sent);
  }

  private failAll(channel: Channel, code: BrowserErrorCode, message: string): void {
    const failed = channel.queue.splice(0);
    for (const pending of failed) {
      pending.dispose();
      pending.reject(new BrowserBridgeError(code, message));
    }
    for (const sessionId of new Set(failed.map((p) => p.sessionId))) this.settled(sessionId);
  }

  private receive(channel: Channel, data: Buffer, isBinary: boolean): void {
    const head = channel.queue[0]?.sent ? channel.queue[0] : undefined;
    const invalid = (pending: Pending) =>
      this.settle(channel, pending, { ok: false, code: 'page_error', message: 'The browser sent an invalid response.' });
    // An oversized or binary frame is not parsed, so it can only belong to the request in flight.
    if (isBinary || data.length > BROWSER_MAX_FRAME_BYTES) {
      if (head) invalid(head);
      return;
    }
    let frame: unknown;
    try {
      frame = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (!isRecord(frame)) return;
    if (frame.type === 'browser_result') {
      if (!head || frame.requestId !== head.requestId) return;
      const result = parseResult(frame);
      if (result) this.settle(channel, head, result);
      else invalid(head);
      return;
    }
    if (channel === this.link) this.receiveLink(this.link, head, frame);
  }

  private receiveLink(link: Link, head: Pending | undefined, frame: Record<string, unknown>): void {
    switch (frame.type) {
      case 'browser_ping':
        if (hasOnly(frame, ['type'])) this.sendLink(link, { type: 'browser_pong' });
        return;
      case 'browser_confirm':
        this.receiveConfirm(link, head, frame);
        return;
      case 'browser_confirm_answer': {
        const { confirmId, decision } = frame;
        if (!hasOnly(frame, ['type', 'confirmId', 'decision']) || !isDecision(decision)) return;
        if (head?.confirm && head.confirm.confirmId === confirmId) head.confirm.answer(decision);
        return;
      }
      case 'browser_site_access': {
        const { requestId, site } = frame;
        if (!hasOnly(frame, ['type', 'requestId', 'site']) || (site !== null && typeof site !== 'string')) return;
        if (!head || head.requestId !== requestId || this.lock?.sessionId !== head.sessionId) return;
        const waiting = site === null ? null : parseSite(site);
        if (waiting) this.lock.waitingForSite = waiting;
        else delete this.lock.waitingForSite;
        this.sessions?.changed(head.sessionId);
        return;
      }
      case 'browser_control': {
        const { sessionId, site } = frame;
        if (!hasOnly(frame, ['type', 'sessionId', 'site']) || (site !== null && typeof site !== 'string')) return;
        if (!this.lock || this.lock.sessionId !== sessionId) return;
        this.lock.site = site === null ? null : parseSite(site);
        this.sessions?.changed(this.lock.sessionId);
        return;
      }
      case 'browser_stop': {
        const { sessionId } = frame;
        if (!hasOnly(frame, ['type', 'sessionId']) || typeof sessionId !== 'string') return;
        if (this.sessions?.granted(sessionId)) this.sessions.stop(sessionId);
        return;
      }
    }
  }

  private receiveConfirm(link: Link, head: Pending | undefined, frame: Record<string, unknown>): void {
    const { confirmId, requestId } = frame;
    if (!isConfirmId(confirmId)) return;
    // A repeat of the pending one must not be answered: it would deny the question the user sees.
    if (head?.confirm?.confirmId === confirmId) return;
    const confirm = hasOnly(frame, ['type', 'confirmId', 'requestId', 'confirm']) ? parseConfirm(frame.confirm) : null;
    const deny = () => this.sendLink(link, { type: 'browser_confirm_result', confirmId, decision: 'deny' });
    if (!confirm || !head || head.requestId !== requestId || head.confirm || !this.confirmer) {
      deny();
      return;
    }
    const abort = new AbortController();
    let confirmation: BrowserConfirmation;
    try {
      confirmation = this.confirmer(head.sessionId, confirm, abort.signal);
    } catch {
      deny();
      return;
    }
    const entry = { confirmId, abort, answer: confirmation.answer };
    head.confirm = entry;
    void confirmation.result
      .catch((): BrowserConfirmDecision => 'deny')
      .then((decision) => {
        if (head.confirm === entry) delete head.confirm;
        // Revoked or cancelled while the answer was on its way: nothing is allowed anymore.
        const void_ = abort.signal.aborted || (this.sessions !== undefined && !this.sessions.mayCall(head.sessionId));
        this.sendLink(link, {
          type: 'browser_confirm_result',
          confirmId,
          decision: void_ ? 'deny' : decision === 'site' && !confirm.grantable ? 'once' : decision,
        });
      });
  }

  private settle(channel: Channel, pending: Pending, result: ParsedResult): void {
    channel.queue.shift();
    pending.dispose();
    if (result.ok) pending.resolve(result.page);
    else pending.reject(new BrowserBridgeError(result.code, result.message));
    this.pump(channel);
    this.settled(pending.sessionId);
  }
}
