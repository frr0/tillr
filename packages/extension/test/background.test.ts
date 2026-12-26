import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeChrome } from './fakes';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function worker() {
  const fake = fakeChrome();
  const listeners: Record<string, (...args: any[]) => void> = {};
  const event = (name: string) => ({ addListener: (listener: (...args: any[]) => void) => void (listeners[name] = listener) });
  // The browser host listens to it too.
  listeners.installed = () => fake.events.installed.emit();
  const sidePanel = { setPanelBehavior: vi.fn(async () => {}), open: vi.fn(async () => {}) };
  const contextMenus = { create: vi.fn(), removeAll: vi.fn(async () => {}), onClicked: event('menu') };
  vi.stubGlobal('chrome', {
    ...fake.chrome,
    sidePanel,
    contextMenus,
    action: { ...fake.chrome.action, onClicked: event('action') },
  });
  await import('../src/background');
  const waiting = () => Object.entries(fake.session);
  return { ...fake, listeners, sidePanel, contextMenus, waiting };
}

describe('service worker', () => {
  it('opens the panel from the toolbar itself, so that Chrome grants activeTab', async () => {
    const { listeners, sidePanel, tab } = await worker();
    expect(sidePanel.setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: false });
    listeners.action(tab);
    expect(sidePanel.open).toHaveBeenCalledWith({ windowId: 7 });
  });

  it('registers the menu entries on install', async () => {
    const { listeners, contextMenus } = await worker();
    listeners.installed();
    await vi.waitFor(() => expect(contextMenus.create).toHaveBeenCalledTimes(2));
    expect(contextMenus.create.mock.calls.map(([p]) => [p.title, p.contexts])).toEqual([
      ['Send selection to tillr', ['selection']],
      ['Send screenshot to tillr', ['page', 'selection', 'image', 'link']],
    ]);
  });

  it.each([
    ['tillr-selection', 'quote'],
    ['tillr-screenshot', 'image'],
  ])('opens the panel at once and leaves the %s result for its window', async (menuItemId, kind) => {
    const { listeners, sidePanel, tab, waiting } = await worker();
    listeners.menu({ menuItemId }, tab);
    // Synchronously: the user gesture does not survive an await.
    expect(sidePanel.open).toHaveBeenCalledWith({ windowId: 7 });
    await vi.waitFor(() => expect(waiting()).toHaveLength(1));
    expect(waiting()[0]).toEqual([expect.stringMatching(/^tillr\.attach\.7\./), expect.objectContaining({ kind })]);
  });

  it('hands failures over as notices', async () => {
    const { chrome, listeners, tab, waiting } = await worker();
    chrome.tabs.captureVisibleTab.mockRejectedValueOnce(new Error('boom'));
    listeners.menu({ menuItemId: 'tillr-screenshot' }, tab);
    await vi.waitFor(() => expect(waiting()[0]?.[1]).toEqual({ kind: 'notice', message: 'Could not attach a screenshot: boom' }));
  });
});
