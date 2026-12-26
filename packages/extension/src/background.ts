import {
  captureScreenshot,
  captureSelection,
  inboxPrefix,
  SCREENSHOT_MENU,
  SELECTION_MENU,
  type Captured,
} from './attachments/capture';
import { startBrowserHost } from './browser/linkHost';

// The browser tools of every chat live here, so that they work with the panel closed.
startBrowserHost();

// A toolbar click has to reach `action.onClicked`: only then does Chrome grant `activeTab`.
// Set explicitly because Chrome remembers the value an earlier version chose.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch((error) => console.error(error));

// `sidePanel.open` needs the user gesture: it is called before anything is awaited.
const openPanel = (windowId: number) => chrome.sidePanel.open({ windowId }).catch((error) => console.error(error));

chrome.action.onClicked.addListener((tab) => {
  if (tab.windowId !== undefined) void openPanel(tab.windowId);
});

chrome.runtime.onInstalled.addListener(() => {
  void chrome.contextMenus.removeAll().then(() => {
    chrome.contextMenus.create({ id: SELECTION_MENU, title: 'Send selection to tillr', contexts: ['selection'] });
    chrome.contextMenus.create({
      id: SCREENSHOT_MENU,
      title: 'Send screenshot to tillr',
      contexts: ['page', 'selection', 'image', 'link'],
    });
  });
});

/** Leaves the item for the panel of that window; nothing is sent from here. */
async function deliver(windowId: number, item: Captured): Promise<void> {
  const key = `${inboxPrefix(windowId)}${Date.now()}.${crypto.randomUUID()}`;
  try {
    await chrome.storage.session.set({ [key]: item });
  } catch (err) {
    console.error(err);
    const message = 'Could not hand the attachment over to the panel.';
    await chrome.storage.session.set({ [key]: { kind: 'notice', message } });
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const windowId = tab?.windowId;
  if (windowId === undefined || (info.menuItemId !== SELECTION_MENU && info.menuItemId !== SCREENSHOT_MENU)) return;
  void openPanel(windowId);
  const captured = info.menuItemId === SELECTION_MENU ? captureSelection(tab, info) : captureScreenshot(tab);
  void captured.then((item) => deliver(windowId, item)).catch((error) => console.error(error));
});
