import { vi } from 'vitest';
import type { Driver, TabInfo } from '../src/browser/driver';
import type { Descriptor, PageCommand, PageReply } from '../src/browser/page';

export const element = (over: Partial<Descriptor> = {}): Descriptor => ({
  role: 'link',
  name: '',
  hint: over.name ?? '',
  tag: 'a',
  type: '',
  href: '',
  formAction: '',
  formMethod: '',
  formSearch: false,
  formFields: 0,
  autocomplete: '',
  editable: false,
  submits: false,
  toggle: false,
  download: false,
  newTab: false,
  nested: false,
  ...over,
});

/** A browser with tabs whose pages are a fixed set of elements. */
export function fakeBrowser(elements: Record<string, Descriptor> = {}) {
  const tabs = new Map<number, TabInfo>([[1, { id: 1, url: 'https://private.example.net/inbox', title: 'Inbox' }]]);
  const commands: (PageCommand & { tabId: number })[] = [];
  const state = {
    active: 1,
    text: 'hello',
    docId: 'doc1',
    elements,
    /** Where the next navigation or click ends up. */
    redirect: null as string | null,
    popup: false,
  };
  let next = 100;
  const move = (tabId: number, url: string) => {
    tabs.set(tabId, { ...tabs.get(tabId)!, id: tabId, url: state.redirect ?? url });
    state.redirect = null;
  };
  const driver = {
    activeTab: vi.fn(async () => tabs.get(state.active) ?? null),
    get: vi.fn(async (id: number) => tabs.get(id) ?? null),
    create: vi.fn(async (url: string) => {
      const id = next++;
      tabs.set(id, { id, url: '', title: 'Page' });
      move(id, url);
      return id;
    }),
    navigate: vi.fn(async (id: number, url: string) => move(id, url)),
    back: vi.fn(async (_id: number) => {}),
    settle: vi.fn(async (_id: number) => {}),
    watchPopups: vi.fn((_id: number) => () => state.popup),
    run: vi.fn(async (tabId: number, command: PageCommand): Promise<PageReply> => {
      commands.push({ ...command, tabId });
      const url = tabs.get(tabId)!.url;
      if (command.op === 'snapshot') {
        return {
          ok: true,
          snapshot: {
            docId: state.docId,
            url,
            title: 'Page',
            text: state.text.slice(command.offset, command.offset + command.pageChars),
            totalChars: state.text.length,
            elements: Object.entries(state.elements).map(([ref, d]) => ({ ref, ...d })),
          },
        };
      }
      if (command.op === 'scroll') return { ok: true };
      const found = state.elements[command.ref];
      if (command.docId !== state.docId || !found) return { ok: false, error: 'stale_ref', message: 'stale' };
      if (command.op === 'describe') return { ok: true, descriptor: found, url };
      if (state.redirect) move(tabId, url);
      return { ok: true };
    }),
  } satisfies Driver;
  return { driver, tabs, commands, state };
}
