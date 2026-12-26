/**
 * Validation of what the extension sends. Everything here is untrusted: unexpected shapes are
 * refused and strings are clamped. Nothing is ever logged.
 */
import {
  BROWSER_MAX_ELEMENTS,
  BROWSER_PAGE_CHARS,
  type BrowserConfirm,
  type BrowserConfirmDecision,
  type BrowserElement,
  type BrowserErrorCode,
  type BrowserPage,
} from '@tillr/shared';

const ERROR_CODES: ReadonlySet<string> = new Set<BrowserErrorCode>([
  'denied', 'blocked_url', 'sensitive_field', 'no_tab', 'stale_ref', 'page_error', 'cancelled',
]);
const DECISIONS: ReadonlySet<unknown> = new Set<BrowserConfirmDecision>(['once', 'site', 'deny']);
const MAX_SITE = 253;

export type ParsedResult =
  | { ok: true; page: BrowserPage }
  | { ok: false; code: BrowserErrorCode; message: string };

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const hasOnly = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const clamp = (value: string, max: number) => (value.length > max ? value.slice(0, max) : value);

/** One line, without control or text-direction characters that could disguise what is shown. */
export const oneLine = (value: string) =>
  value.replace(/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g, ' ').trim();

/** A host name to show; null when there is none. */
export const parseSite = (value: string): string | null => clamp(oneLine(value), MAX_SITE) || null;

export const isConfirmId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{1,128}$/.test(value);

export const isDecision = (value: unknown): value is BrowserConfirmDecision => DECISIONS.has(value);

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

export function parseResult(frame: Record<string, unknown>): ParsedResult | null {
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

/** Strings come back collapsed to one line: they are only ever shown to the user. */
export function parseConfirm(value: unknown): BrowserConfirm | null {
  if (!isRecord(value) || !hasOnly(value, ['verb', 'site', 'role', 'name', 'destination', 'text', 'submit', 'grantable'])) return null;
  const { verb, site, role, name, destination, text, submit, grantable } = value;
  if (verb !== 'click' && verb !== 'type') return null;
  if (typeof site !== 'string' || typeof role !== 'string' || typeof name !== 'string') return null;
  if (destination !== undefined && typeof destination !== 'string') return null;
  if (text !== undefined && typeof text !== 'string') return null;
  if (typeof submit !== 'boolean' || typeof grantable !== 'boolean') return null;
  const where = parseSite(site);
  if (!where) return null;
  const line = (s: string, max: number) => {
    const flat = oneLine(s);
    return flat.length > max ? `${flat.slice(0, max)}…` : flat;
  };
  return {
    verb,
    site: where,
    role: line(role, 64),
    name: line(name, 200),
    ...(destination !== undefined ? { destination: line(destination, 2000) } : {}),
    // The tool accepts this much: the user sees everything that would be typed.
    ...(text !== undefined ? { text: line(text, 10_000) } : {}),
    submit,
    grantable,
  };
}
