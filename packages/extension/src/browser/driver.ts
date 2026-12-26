/** The only code touching Chrome's tab and scripting APIs. It always works on a tab id it is given. */
import { pageAgent, type PageCommand, type PageReply } from './page';

export interface TabInfo {
  id: number;
  url: string;
  title: string;
}

export interface Driver {
  /** The active tab of the panel's window; used only when the user asks to share it. */
  activeTab(): Promise<TabInfo | null>;
  get(tabId: number): Promise<TabInfo | null>;
  /** Creates an active tab in a group titled "tillr". */
  create(url: string): Promise<number>;
  navigate(tabId: number, url: string): Promise<void>;
  back(tabId: number): Promise<void>;
  /** Waits, with a short bound, for loading to end. */
  settle(tabId: number): Promise<void>;
  run(tabId: number, command: PageCommand): Promise<PageReply>;
  /** Reports whether the tab opened another one since the call. */
  watchPopups(tabId: number): () => boolean;
}

const info = (tab: chrome.tabs.Tab | undefined): TabInfo | null =>
  tab?.id === undefined ? null : { id: tab.id, url: tab.url || tab.pendingUrl || '', title: tab.title ?? '' };

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const SETTLE_DELAY_MS = 300;
const SETTLE_LIMIT_MS = 8_000;

export const chromeDriver: Driver = {
  activeTab: async () => info((await chrome.tabs.query({ active: true, currentWindow: true }))[0]),
  get: (tabId) => chrome.tabs.get(tabId).then(info, () => null),
  async create(url) {
    const tab = await chrome.tabs.create({ url, active: true });
    if (tab.id === undefined) throw new Error('Chrome did not create the tab');
    try {
      await chrome.tabGroups.update(await chrome.tabs.group({ tabIds: tab.id }), { title: 'tillr' });
    } catch {
      // Grouping is cosmetic; some windows do not support it.
    }
    return tab.id;
  },
  async navigate(tabId, url) {
    await chrome.tabs.update(tabId, { url, active: true });
  },
  back: (tabId) => chrome.tabs.goBack(tabId),
  async settle(tabId) {
    const deadline = Date.now() + SETTLE_LIMIT_MS;
    do {
      await pause(SETTLE_DELAY_MS);
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || tab.status !== 'loading') return;
    } while (Date.now() < deadline);
  },
  async run(tabId, command) {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: pageAgent,
      args: [command],
    });
    if (!injection?.result) throw new Error('The page script returned nothing');
    return injection.result;
  },
  watchPopups(tabId) {
    let opened = false;
    const listener = (tab: chrome.tabs.Tab) => {
      if (tab.openerTabId === tabId) opened = true;
    };
    chrome.tabs.onCreated.addListener(listener);
    return () => {
      chrome.tabs.onCreated.removeListener(listener);
      return opened;
    };
  },
};
