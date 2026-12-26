/** The few extension APIs used here, typed locally instead of adding `@types/chrome`. */
declare namespace chrome {
  namespace storage {
    const local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
    /** In memory, shared by the service worker and the extension pages. */
    const session: {
      get(keys: null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
    const onChanged: {
      addListener(listener: (changes: Record<string, { newValue?: unknown }>, area: string) => void): void;
      removeListener(listener: (changes: Record<string, { newValue?: unknown }>, area: string) => void): void;
    };
  }
  namespace windows {
    function getCurrent(): Promise<{ id?: number }>;
  }
  namespace runtime {
    const onInstalled: { addListener(listener: () => void): void };
    const onStartup: { addListener(listener: () => void): void };
    const id: string;
    function getURL(path: string): string;
    interface Port {
      name: string;
      sender?: { id?: string; url?: string; tab?: unknown };
      postMessage(message: unknown): void;
      disconnect(): void;
      onMessage: { addListener(listener: (message: unknown) => void): void };
      onDisconnect: { addListener(listener: () => void): void };
    }
    function connect(info: { name: string }): Port;
    const onConnect: { addListener(listener: (port: Port) => void): void };
  }
  namespace alarms {
    function get(name: string): Promise<unknown>;
    function create(name: string, info: { periodInMinutes: number }): void;
    function clear(name: string): Promise<boolean>;
    const onAlarm: { addListener(listener: (alarm: { name: string }) => void): void };
  }
  namespace action {
    function setBadgeText(details: { text: string }): Promise<void>;
    const onClicked: { addListener(listener: (tab: tabs.Tab) => void): void };
  }
  namespace contextMenus {
    interface OnClickData {
      menuItemId: string | number;
      frameId?: number;
      frameUrl?: string;
      selectionText?: string;
    }
    function create(properties: { id: string; title: string; contexts: string[] }): void;
    function removeAll(): Promise<void>;
    const onClicked: { addListener(listener: (info: OnClickData, tab?: tabs.Tab) => void): void };
  }
  namespace permissions {
    function contains(permissions: { origins: string[] }): Promise<boolean>;
    function request(permissions: { origins: string[] }): Promise<boolean>;
    function remove(permissions: { origins: string[] }): Promise<boolean>;
  }
  namespace sidePanel {
    function setPanelBehavior(behavior: { openPanelOnActionClick: boolean }): Promise<void>;
    function open(options: { windowId: number }): Promise<void>;
  }
  namespace tabs {
    interface Tab {
      id?: number;
      windowId?: number;
      url?: string;
      pendingUrl?: string;
      title?: string;
      status?: string;
      openerTabId?: number;
    }
    function query(query: { active: boolean; currentWindow?: boolean; windowId?: number }): Promise<Tab[]>;
    function captureVisibleTab(windowId: number, options: { format: 'jpeg'; quality: number }): Promise<string>;
    function get(tabId: number): Promise<Tab>;
    function create(properties: { url: string; active: boolean }): Promise<Tab>;
    function update(tabId: number, properties: { url?: string; active?: boolean }): Promise<Tab>;
    function goBack(tabId: number): Promise<void>;
    function group(options: { tabIds: number }): Promise<number>;
    const onCreated: {
      addListener(listener: (tab: Tab) => void): void;
      removeListener(listener: (tab: Tab) => void): void;
    };
    const onRemoved: { addListener(listener: (tabId: number) => void): void };
  }
  namespace tabGroups {
    function update(groupId: number, properties: { title: string }): Promise<unknown>;
  }
  namespace scripting {
    function executeScript<R>(injection: {
      target: { tabId: number; frameIds: number[] };
      func: () => R;
    }): Promise<{ result?: R }[]>;
    function executeScript<A, R>(injection: {
      target: { tabId: number };
      world: 'ISOLATED';
      func: (arg: A) => R;
      args: [A];
    }): Promise<{ result?: R }[]>;
  }
}
