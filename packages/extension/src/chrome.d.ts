/** The few extension APIs used here, typed locally instead of adding `@types/chrome`. */
declare namespace chrome {
  namespace storage {
    const local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  }
  namespace permissions {
    function contains(permissions: { origins: string[] }): Promise<boolean>;
    function request(permissions: { origins: string[] }): Promise<boolean>;
    function remove(permissions: { origins: string[] }): Promise<boolean>;
  }
  namespace sidePanel {
    function setPanelBehavior(behavior: { openPanelOnActionClick: boolean }): Promise<void>;
  }
  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
      pendingUrl?: string;
      title?: string;
      status?: string;
      openerTabId?: number;
    }
    function query(query: { active: boolean; currentWindow: boolean }): Promise<Tab[]>;
    function get(tabId: number): Promise<Tab>;
    function create(properties: { url: string; active: boolean }): Promise<Tab>;
    function update(tabId: number, properties: { url?: string; active?: boolean }): Promise<Tab>;
    function goBack(tabId: number): Promise<void>;
    function group(options: { tabIds: number }): Promise<number>;
    const onCreated: {
      addListener(listener: (tab: Tab) => void): void;
      removeListener(listener: (tab: Tab) => void): void;
    };
  }
  namespace tabGroups {
    function update(groupId: number, properties: { title: string }): Promise<unknown>;
  }
  namespace scripting {
    function executeScript<A, R>(injection: {
      target: { tabId: number };
      world: 'ISOLATED';
      func: (arg: A) => R;
      args: [A];
    }): Promise<{ result?: R }[]>;
  }
}
