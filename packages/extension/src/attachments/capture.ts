/**
 * Reads what the user asked to attach, from the panel or from the service worker. Chrome allows it
 * through `activeTab` only, so none of this gives the agent access to the page.
 */

export const MAX_SELECTION_CHARS = 20_000;
export const MAX_SCREENSHOT_SIDE = 1600;
const JPEG_QUALITY = 85;

export interface Quote {
  kind: 'quote';
  text: string;
  title: string;
  url: string;
}

export interface Screenshot {
  kind: 'image';
  dataBase64: string;
  title: string;
}

export type Captured = Quote | Screenshot | { kind: 'notice'; message: string };

export const SELECTION_MENU = 'tillr-selection';
export const SCREENSHOT_MENU = 'tillr-screenshot';

/** Session storage key prefix of the items waiting for the panel of one window. */
export const inboxPrefix = (windowId: number) => `tillr.attach.${windowId}.`;

const notice = (message: string): Captured => ({ kind: 'notice', message });

const NO_ACCESS = {
  quote:
    'Chrome only allows this after you click the tillr icon on this tab, or right-click the selected text and choose “Send selection to tillr”.',
  image:
    'Chrome only allows this after you click the tillr icon on this tab, or right-click the page and choose “Send screenshot to tillr”.',
};

function failure(kind: 'quote' | 'image', err: unknown): Captured {
  const message = err instanceof Error ? err.message : String(err);
  if (/chrome:\/\/|chrome-extension:|extensions gallery|cannot be scripted/i.test(message)) {
    return notice('Chrome does not allow this on this page.');
  }
  if (/activeTab|all_urls|permission|cannot access/i.test(message)) return notice(NO_ACCESS[kind]);
  return notice(`Could not attach ${kind === 'quote' ? 'the selection' : 'a screenshot'}: ${message}`);
}

/** Origin and path only: query, hash and credentials may carry secrets. */
export function publicUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol === 'file:') return `file://${url.pathname}`;
    return url.protocol === 'http:' || url.protocol === 'https:' ? `${url.origin}${url.pathname}` : '';
  } catch {
    return '';
  }
}

export interface SelectionSource {
  frameId?: number;
  frameUrl?: string;
  /** What the context menu saw; it has no line breaks, so it is only a fallback. */
  selectionText?: string;
}

export async function captureSelection(tab: chrome.tabs.Tab | undefined, source: SelectionSource = {}): Promise<Captured> {
  let text = '';
  let error: unknown;
  try {
    if (tab?.id === undefined) throw new Error('No tab to read');
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [source.frameId ?? 0] },
      // Serialized into the page: it cannot use anything from this module.
      func: () => String(getSelection() ?? '').slice(0, 20_001),
    });
    text = injection?.result ?? '';
  } catch (err) {
    error = err;
  }
  if (!text.trim()) text = source.selectionText ?? '';
  if (!text.trim()) return error ? failure('quote', error) : notice('Select some text on the page first.');
  if (text.length > MAX_SELECTION_CHARS) text = `${text.slice(0, MAX_SELECTION_CHARS)}\n[Selection truncated]`;
  return {
    kind: 'quote',
    text,
    title: (tab?.title ?? '').slice(0, 500),
    url: publicUrl(source.frameUrl || tab?.url || '').slice(0, 2000),
  };
}

const toBase64 = (bytes: Uint8Array) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

/** Returns the JPEG as base64, its longest side at most `MAX_SCREENSHOT_SIDE`. */
async function shrink(dataUrl: string): Promise<string> {
  const data = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  const scale = MAX_SCREENSHOT_SIDE / Math.max(bitmap.width, bitmap.height);
  if (scale >= 1) return data;
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, width, height);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY / 100 });
  return toBase64(new Uint8Array(await blob.arrayBuffer()));
}

/** The visible area of `tab`, refused when its window shows something else by the time it is taken. */
export async function captureScreenshot(tab: chrome.tabs.Tab | undefined): Promise<Captured> {
  try {
    const windowId = tab?.windowId;
    if (tab?.id === undefined || windowId === undefined) throw new Error('No tab to capture');
    const unchanged = async () => {
      const [active] = await chrome.tabs.query({ active: true, windowId });
      return active?.id === tab.id && active.url === tab.url;
    };
    const changed = () => notice('The tab changed before the screenshot was taken; try again.');
    if (!(await unchanged())) return changed();
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: JPEG_QUALITY });
    if (!(await unchanged())) return changed();
    return { kind: 'image', dataBase64: await shrink(dataUrl), title: (tab.title ?? '').slice(0, 500) };
  } catch (err) {
    return failure('image', err);
  }
}
