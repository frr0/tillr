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
