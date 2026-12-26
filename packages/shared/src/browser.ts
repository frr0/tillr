/**
 * Browser tools contract between the daemon and the Chrome extension.
 *
 * The extension opens `/api/browser/stream?ticket=` (ticket purpose `browser`, bound to a session)
 * while that chat is shown in the side panel. The daemon forwards browser tool calls of that
 * session only. Requests are never replayed: a dropped connection fails them.
 * Consent is enforced by the extension; the daemon and the agent cannot grant it.
 */
export type BrowserAction =
  | { action: 'open'; url: string }
  | { action: 'read'; offset?: number }
  | { action: 'scroll'; direction: 'up' | 'down' }
  | { action: 'back' }
  | { action: 'click'; ref: string }
  | { action: 'type'; ref: string; text: string; submit?: boolean };

export interface BrowserElement {
  /** Valid only for the page snapshot that returned it. */
  ref: string;
  role: string;
  name: string;
  href?: string;
}

/** Page content is untrusted: the daemon marks it as such before handing it to an agent. */
export interface BrowserPage {
  url: string;
  title: string;
  text: string;
  offset: number;
  totalChars: number;
  nextOffset?: number;
  elements: BrowserElement[];
}

export type BrowserErrorCode =
  | 'denied'
  | 'blocked_url'
  | 'sensitive_field'
  | 'no_tab'
  | 'stale_ref'
  | 'page_error'
  | 'cancelled';

export type BrowserServerFrame =
  | { type: 'browser_request'; requestId: string; request: BrowserAction }
  | { type: 'browser_cancel'; requestId: string };

export type BrowserClientFrame =
  | { type: 'browser_result'; requestId: string; ok: true; page: BrowserPage }
  | { type: 'browser_result'; requestId: string; ok: false; code: BrowserErrorCode; message: string };

/** Characters of page text returned per read. */
export const BROWSER_PAGE_CHARS = 20_000;
export const BROWSER_MAX_ELEMENTS = 200;
export const BROWSER_MAX_FRAME_BYTES = 512 * 1024;
/** Includes the time the user takes to answer a consent card. */
export const BROWSER_REQUEST_TIMEOUT_MS = 180_000;

/**
 * Browser link: one connection per Chrome, held by the extension's service worker, that serves every
 * chat with the Browser grant. It uses the same `/api/browser/stream`, with a `browser` ticket that
 * names no session, plus `clientId` and optionally `takeover=1` in the query. The per-session
 * stream above remains for side panels that predate the link.
 *
 * The daemon owns the grant (who may ask) and arbitrates confirmations; the extension still
 * enforces per-site access, blocked addresses and protected fields.
 */
export type BrowserLinkServerFrame =
  /** First frame. The extension ends control for every chat that is not listed. */
  | { type: 'browser_hello'; sessions: string[] }
  | { type: 'browser_request'; requestId: string; sessionId: string; request: BrowserAction }
  | { type: 'browser_cancel'; requestId: string }
  /** The grant of this chat ended: drop its tab control and temporary consents. */
  | { type: 'browser_release'; sessionId: string }
  /** Outcome of a confirmation, wherever it was answered. No answer or a cancel is a `deny`. */
  | { type: 'browser_confirm_result'; confirmId: string; decision: BrowserConfirmDecision }
  | { type: 'browser_pong' };

export type BrowserLinkClientFrame =
  | BrowserClientFrame
  /** Asks for confirmation of a sensitive action of the request in flight, in the chat as well. */
  | { type: 'browser_confirm'; confirmId: string; requestId: string; confirm: BrowserConfirm }
  /** The user answered in an extension page. Act only on the `browser_confirm_result` that follows. */
  | { type: 'browser_confirm_answer'; confirmId: string; decision: BrowserConfirmDecision }
  /** The request in flight waits for a click in Chrome to allow a new site; null when it is settled. */
  | { type: 'browser_site_access'; requestId: string; site: string | null }
  /** Site of the tab this chat controls. */
  | { type: 'browser_control'; sessionId: string; site: string | null }
  /** Stop pressed in Chrome: turns the Browser grant of this chat off. */
  | { type: 'browser_stop'; sessionId: string }
  /** Keeps the service worker alive. */
  | { type: 'browser_ping' };

/** `site` also allows the same kind of action on that site for this chat; only if `grantable`. */
export type BrowserConfirmDecision = 'once' | 'site' | 'deny';

/** Page-derived strings are untrusted: clients show them as plain text. */
export interface BrowserConfirm {
  verb: 'click' | 'type';
  site: string;
  role: string;
  name: string;
  destination?: string;
  text?: string;
  submit: boolean;
  grantable: boolean;
}

export const BROWSER_PING_INTERVAL_MS = 20_000;
/** The daemon drops a link that stays silent this long. */
export const BROWSER_LINK_TIMEOUT_MS = 65_000;
/** Close codes of the link. */
export const BROWSER_CLOSE_REPLACED = 4000;
/** Another Chrome holds the link; connect with `takeover=1` to replace it. */
export const BROWSER_CLOSE_IN_USE = 4009;

/** Browser grant of one chat: `GET`/`PUT /api/sessions/:id/browser` and the `browser_status` event. */
export interface SessionBrowserStatus {
  /** False when the engine cannot ask for approval, so the grant cannot be turned on. */
  available: boolean;
  unavailableReason?: string;
  enabled: boolean;
  /** Chrome is connected to the daemon. */
  connected: boolean;
  /** This chat controls the browser right now. `site` is null until a page is open. */
  active?: { site: string | null };
  /** Waiting for a click in Chrome, on the computer, to allow this site. */
  waitingForSite?: string;
  /** The chat runs with approvals (never `bypass`): browser on, or web content already read. */
  approvalsRequired: boolean;
}

/** `PUT /api/sessions/:id/browser`. Works mid-turn: off applies at once, on from the next message. */
export interface SetSessionBrowserRequest {
  enabled: boolean;
}
