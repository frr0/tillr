/**
 * Runs in the service worker: holds the one browser link of this Chrome, a controller per chat,
 * and talks to the side panel. Nothing of the page, the addresses or the token is logged.
 */
import type { BrowserLinkClientFrame, BrowserLinkServerFrame } from '@tillr/shared';
import { TillrClient, type BrowserLinkConnection, type ClientOptions, type ConnectionConfig } from '@tillr/shared/client';
import { loadConnection } from '../storage';
import { BrowserController, type ChatGrants } from './controller';
import { chromeDriver, type Driver } from './driver';
import { PANEL_PORT, parsePanelMessage, type LinkStatus, type PanelMessage, type PanelState } from './port';
import { SitePermissions } from './sites';
import { sitePatterns } from './urlRules';

const CONNECTION_KEY = 'tillr.connection';
export const CLIENT_ID_KEY = 'tillr.browser.clientId';
export const CHAT_PREFIX = 'tillr.browser.chat.';
export const LINK_ALARM = 'tillr.browserLink';

export interface HostOptions {
  driver?: Driver;
  clientOptions?: ClientOptions;
}

interface Chat {
  controller: BrowserController;
  tabId?: number;
  /** Last site told to the daemon. */
  reported: string | null;
}

interface Paired {
  config: ConnectionConfig;
  client: TillrClient;
}

type StoredChat = ChatGrants & { daemon: string };

const daemonOf = (config: ConnectionConfig) =>
  `${config.scheme === 'https' ? 'https://' : ''}${config.host}:${config.port}`;
const sameConnection = (a: ConnectionConfig, b: ConnectionConfig) => daemonOf(a) === daemonOf(b) && a.token === b.token;
/** The other Chrome keeps the browser until the user says otherwise. */
const yielded = (status: LinkStatus) => status === 'in_use' || status === 'replaced';

export function startBrowserHost(options: HostOptions = {}): void {
  const driver = options.driver ?? chromeDriver;
  const permissions = new SitePermissions();
  const chats = new Map<string, Chat>();
  const requests = new Map<string, string>();
  const ports = new Set<chrome.runtime.Port>();
  let paired: Paired | null = null;
  let link: BrowserLinkConnection | null = null;
  let status: LinkStatus = 'connecting';
  /** Bumped with every link, so that a closed one is not listened to. */
  let generation = 0;

  const send = (frame: BrowserLinkClientFrame) => link?.send(frame);

  const state = (): PanelState => {
    const all = [...chats].map(([sessionId, chat]) => ({ sessionId, ...chat.controller.current }));
    // A card of a request in flight comes before one the user opened to share.
    const carded = all.find((c) => c.card && c.card.kind !== 'share') ?? all.find((c) => c.card);
    const noticed = all.find((c) => c.notice);
    return {
      status,
      card: carded ? { sessionId: carded.sessionId, card: carded.card! } : null,
      controlled: all.flatMap((c) => (c.controlling === null ? [] : [{ sessionId: c.sessionId, site: c.controlling }])),
      shared: all.flatMap((c) => (c.shared === null ? [] : [{ sessionId: c.sessionId, title: c.shared }])),
      notice: noticed ? { sessionId: noticed.sessionId, message: noticed.notice! } : null,
      always: permissions.list(),
    };
  };

  const post = (port: chrome.runtime.Port, message: unknown) => {
    try {
      port.postMessage(message);
    } catch {
      ports.delete(port);
    }
  };

  const publish = () => {
    const current = state();
    void chrome.action.setBadgeText({ text: current.card ? '!' : current.controlled.length ? 'ON' : '' });
    for (const port of ports) post(port, { type: 'state', state: current });
  };

  const held = () => [...chats.values()].flatMap((chat) => chat.controller.holds());
  const shown = () =>
    [...chats.values()].flatMap(({ controller }) => {
      const card = controller.current.card;
      return card && card.kind !== 'action' ? [card.site] : [];
    });
  const release = (origins: string[], daemonHost: string) => permissions.release(origins, held(), shown(), daemonHost);

  const persist = (sessionId: string, chat: Chat) => {
    if (!paired || chats.get(sessionId) !== chat) return;
    const stored: StoredChat = { daemon: daemonOf(paired.config), ...chat.controller.grants() };
    void chrome.storage.session.set({ [CHAT_PREFIX + sessionId]: stored });
  };

  const openChat = (sessionId: string, restore?: ChatGrants): Chat => {
    const existing = chats.get(sessionId);
    if (existing) return existing;
    const { config } = paired!;
    const chat = { tabId: restore?.tabId, reported: null } as Chat;
    chat.controller = new BrowserController({
      driver,
      daemonHost: config.host,
      restore,
      requestAccess: (site, failure) =>
        failure ? Promise.reject(new Error(failure)) : chrome.permissions.contains({ origins: sitePatterns(site) }),
      release: (origins) => release(origins, config.host),
      record: (site) => permissions.record(site),
      always: {
        has: (site) => permissions.isAlways(site),
        add: (site) => permissions.allowAlways(site),
      },
      confirm: {
        ask: (requestId, confirmId, confirm) => send({ type: 'browser_confirm', requestId, confirmId, confirm }),
        answer: (confirmId, decision) => send({ type: 'browser_confirm_answer', confirmId, decision }),
      },
      siteAccess: (requestId, site) => send({ type: 'browser_site_access', requestId, site }),
      agentTab: { get: () => chat.tabId, set: (tabId) => void (chat.tabId = tabId) },
      onGrants: () => persist(sessionId, chat),
      onChange: (next) => {
        if (next.controlling !== chat.reported) {
          chat.reported = next.controlling;
          send({ type: 'browser_control', sessionId, site: next.controlling });
        }
        publish();
      },
    });
    chats.set(sessionId, chat);
    return chat;
  };

  /** Bumped whenever a chat is stopped, so that nothing started before brings it back. */
  let drops = 0;

  /** Stops a chat: requests, card, tab control, temporary grants and their permissions. */
  const dropChat = (sessionId: string) => {
    drops++;
    void chrome.storage.session.remove(CHAT_PREFIX + sessionId);
    const chat = chats.get(sessionId);
    if (!chat) return;
    // Removed first: its access no longer counts as used.
    chats.delete(sessionId);
    chat.controller.dispose();
    publish();
  };

  const dropAll = () => {
    for (const sessionId of [...chats.keys()]) dropChat(sessionId);
    requests.clear();
  };

  const abortAll = () => {
    for (const chat of chats.values()) chat.controller.abortAll();
    requests.clear();
  };

  const closeLink = () => {
    generation++;
    link?.close();
    link = null;
  };

  const receive = (frame: BrowserLinkServerFrame) => {
    switch (frame.type) {
      case 'browser_hello': {
        if (!Array.isArray(frame.sessions)) return;
        status = 'connected';
        for (const sessionId of [...chats.keys()]) if (!frame.sessions.includes(sessionId)) dropChat(sessionId);
        for (const [sessionId, chat] of chats) {
          if (chat.reported !== null) send({ type: 'browser_control', sessionId, site: chat.reported });
        }
        return publish();
      }
      case 'browser_request': {
        const { requestId, sessionId, request } = frame;
        if (typeof requestId !== 'string' || typeof sessionId !== 'string' || !sessionId) return;
        if (!request || typeof request !== 'object' || requests.has(requestId)) return;
        const chat = openChat(sessionId);
        requests.set(requestId, sessionId);
        // The daemon forgets the site when another chat had the browser in between.
        if (chat.reported !== null) send({ type: 'browser_control', sessionId, site: chat.reported });
        const mine = generation;
        void chat.controller.handle(requestId, request).then((result) => {
          if (mine !== generation) return;
          requests.delete(requestId);
          if (result) send(result);
        });
        return;
      }
      case 'browser_cancel': {
        const sessionId = requests.get(frame.requestId);
        if (sessionId !== undefined) chats.get(sessionId)?.controller.cancel(frame.requestId);
        return;
      }
      case 'browser_release':
        return dropChat(frame.sessionId);
      case 'browser_confirm_result':
        // Each controller only takes the id it is waiting for.
        for (const chat of chats.values()) chat.controller.confirmResult(frame.confirmId, frame.decision);
        return;
    }
  };

  const clientId = async (): Promise<string> => {
    const saved = (await chrome.storage.local.get(CLIENT_ID_KEY))[CLIENT_ID_KEY];
    if (typeof saved === 'string') return saved;
    const id = crypto.randomUUID();
    await chrome.storage.local.set({ [CLIENT_ID_KEY]: id });
    return id;
  };

  const openLink = async (takeover = false) => {
    if (!paired) return;
    closeLink();
    const id = await clientId();
    const mine = generation;
    status = 'connecting';
    publish();
    link = paired.client.connectBrowserLink(
      { clientId: id, takeover },
      {
        onFrame: (frame) => {
          if (mine === generation) receive(frame);
        },
        onDisconnect: () => {
          if (mine !== generation) return;
          status = 'connecting';
          abortAll();
          publish();
        },
        onStop: (reason) => {
          if (mine !== generation) return;
          closeLink();
          status = reason;
          if (yielded(reason)) dropAll();
          else abortAll();
          publish();
        },
      },
    );
  };

  const pair = (config: ConnectionConfig): boolean => {
    try {
      paired = { config, client: new TillrClient(config, options.clientOptions) };
      return true;
    } catch {
      status = 'refused';
      return false;
    }
  };

  const unpair = async () => {
    const host = paired?.config.host;
    closeLink();
    dropAll();
    paired = null;
    status = 'unpaired';
    await chrome.alarms.clear(LINK_ALARM);
    await permissions.wipe(host ?? '');
    publish();
  };

  /** Brings the link in line with the saved connection. Safe to call at any time. */
  const sync = async () => {
    const config = await loadConnection();
    if (!config) return unpair();
    if (!paired || !sameConnection(paired.config, config)) {
      closeLink();
      dropAll();
      paired = null;
      status = 'connecting';
      if (!pair(config)) return publish();
    }
    if (!(await chrome.alarms.get(LINK_ALARM))) chrome.alarms.create(LINK_ALARM, { periodInMinutes: 1 });
    permissions.reconcile(held(), shown(), config.host);
    if (!link && !yielded(status)) await openLink();
  };

  /** Chats of the previous run of the worker; `browser_hello` then drops those no longer granted. */
  const restore = async () => {
    await permissions.load();
    const config = await loadConnection();
    if (!config || !pair(config)) return;
    for (const [key, value] of Object.entries(await chrome.storage.session.get(null))) {
      if (!key.startsWith(CHAT_PREFIX)) continue;
      const stored = value as Partial<StoredChat> | undefined;
      if (stored?.daemon !== daemonOf(config) || !Array.isArray(stored.sites)) {
        await chrome.storage.session.remove(key);
        continue;
      }
      openChat(key.slice(CHAT_PREFIX.length), {
        sites: stored.sites.filter((site) => typeof site === 'string'),
        tabId: typeof stored.tabId === 'number' ? stored.tabId : undefined,
        active: stored.active === true,
      });
    }
  };

  // One at a time: two of these must never open two links.
  let queue: Promise<unknown> = restore().catch(() => {});
  const inOrder = (task: () => Promise<unknown>) => {
    queue = queue.then(task).catch(() => console.error('[browser] the link could not be updated'));
  };
  /** Once the previous run is restored. */
  const ready = queue;

  const share = async (sessionId: string, tabId: number) => {
    const current = paired;
    if (!current || status !== 'connected') return;
    const before = drops;
    const granted = await current.client.getSessionBrowser(sessionId).then((s) => s.enabled, () => false);
    if (!granted || paired !== current || before !== drops) return;
    await openChat(sessionId).controller.prepareShare(tabId);
  };

  const command = (message: PanelMessage) => {
    switch (message.type) {
      case 'takeover':
        return inOrder(() => openLink(true));
      case 'retry':
        return inOrder(() => openLink());
      case 'remove_site':
        permissions.forgetAlways(message.site);
        for (const chat of chats.values()) chat.controller.siteRevoked(message.site);
        if (paired) release(sitePatterns(message.site), paired.config.host);
        return publish();
      case 'share':
        return void share(message.sessionId, message.tabId);
      case 'stop':
        // Locally first: the daemon may be unreachable.
        dropChat(message.sessionId);
        return send({ type: 'browser_stop', sessionId: message.sessionId });
    }
    const controller = chats.get(message.sessionId)?.controller;
    switch (message.type) {
      case 'asking':
        return controller?.asking(message.cardId);
      case 'respond': {
        const card = controller?.current.card;
        if (card?.id === message.cardId) return controller!.respond(message.cardId, message.choice, message.error);
        // The card is gone: what Chrome granted for it is given back.
        if (message.site && message.choice !== 'deny' && message.choice !== 'once' && paired) {
          release(sitePatterns(message.site), paired.config.host);
        }
        return;
      }
      case 'revoke':
        return controller?.revokeShare();
      case 'abort':
        return controller?.abortAll();
    }
  };

  chrome.runtime.onConnect.addListener((port) => {
    const { sender } = port;
    const page = chrome.runtime.getURL('sidepanel.html');
    // Only this extension's own side panel: never a content script, a tab or another extension.
    if (port.name !== PANEL_PORT || sender?.id !== chrome.runtime.id || sender.tab || sender.url?.split(/[?#]/)[0] !== page) {
      port.disconnect();
      return;
    }
    ports.add(port);
    port.onDisconnect.addListener(() => void ports.delete(port));
    port.onMessage.addListener((raw) => {
      const message = parsePanelMessage(raw);
      if (message) void ready.then(() => command(message));
    });
    void ready.then(() => {
      if (ports.has(port)) post(port, { type: 'state', state: state() });
    });
  });

  const wake = () => inOrder(sync);
  chrome.runtime.onStartup.addListener(wake);
  chrome.runtime.onInstalled.addListener(wake);
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== LINK_ALARM) return;
    // A refused link may work again, after a daemon update for instance.
    inOrder(sync);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[CONNECTION_KEY]) return;
    // Unpairing counts even when another pairing follows at once.
    if (changes[CONNECTION_KEY].newValue === undefined) inOrder(unpair);
    inOrder(sync);
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    for (const chat of chats.values()) chat.controller.tabClosed(tabId);
  });
  wake();
}
