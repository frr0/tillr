/** Messages between the side panel and the service worker, which holds the browser tools. */
import type { BrowserState, Card, Choice } from './controller';

export const PANEL_PORT = 'tillr.panel';

export type LinkStatus = 'connected' | 'connecting' | 'in_use' | 'replaced' | 'refused' | 'unpaired';

/** Everything the panel shows. Sent whole on every change. */
export interface PanelState {
  status: LinkStatus;
  card: { sessionId: string; card: Card } | null;
  controlled: { sessionId: string; site: string }[];
  shared: { sessionId: string; title: string }[];
  notice: { sessionId: string; message: NonNullable<BrowserState['notice']> } | null;
  always: string[];
}

export const initialPanelState: PanelState = {
  status: 'connecting',
  card: null,
  controlled: [],
  shared: [],
  notice: null,
  always: [],
};

export type PanelMessage =
  /** Chrome's permission dialog is open for this card. */
  | { type: 'asking'; sessionId: string; cardId: number }
  /** `site` lets an access granted for a card that is gone be given back. */
  | { type: 'respond'; sessionId: string; cardId: number; choice: Choice; site?: string; error?: string }
  | { type: 'share'; sessionId: string; tabId: number }
  | { type: 'revoke' | 'abort' | 'stop'; sessionId: string }
  | { type: 'remove_site'; site: string }
  | { type: 'takeover' | 'retry' };

const CHOICES: readonly unknown[] = ['once', 'site', 'deny', 'always'];
const text = (value: unknown, max = 253) => typeof value === 'string' && value.length > 0 && value.length <= max;

const SHAPES: Record<string, Record<string, (value: unknown) => boolean>> = {
  asking: { sessionId: text, cardId: Number.isSafeInteger },
  respond: {
    sessionId: text,
    cardId: Number.isSafeInteger,
    choice: (v) => CHOICES.includes(v),
    site: (v) => v === undefined || text(v),
    error: (v) => v === undefined || text(v, 500),
  },
  share: { sessionId: text, tabId: Number.isSafeInteger },
  revoke: { sessionId: text },
  abort: { sessionId: text },
  stop: { sessionId: text },
  remove_site: { site: text },
  takeover: {},
  retry: {},
};

/** Null for anything that is not exactly one of the messages above. */
export function parsePanelMessage(value: unknown): PanelMessage | null {
  if (!value || typeof value !== 'object') return null;
  const message = value as Record<string, unknown>;
  const type = message.type;
  if (typeof type !== 'string' || !Object.hasOwn(SHAPES, type)) return null;
  const shape = SHAPES[type]!;
  if (Object.keys(message).some((key) => key !== 'type' && !Object.hasOwn(shape, key))) return null;
  if (Object.entries(shape).some(([key, valid]) => !valid(message[key]))) return null;
  return value as PanelMessage;
}
