/**
 * Serves the browser requests of one chat and owns its consent. A new chat or pairing gets a new
 * controller, and `dispose` returns the host permissions.
 * The model and the page are both untrusted; nothing here takes their word for consent.
 */
import {
  BROWSER_MAX_ELEMENTS,
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_PAGE_CHARS,
  BROWSER_REQUEST_TIMEOUT_MS,
  type BrowserAction,
  type BrowserClientFrame,
  type BrowserConfirm,
  type BrowserConfirmDecision,
  type BrowserErrorCode,
  type BrowserPage,
} from '@tillr/shared';
import { daemonPatterns } from '../pairing';
import { isGrantable, isSensitive, isTextField } from './classify';
import type { Driver } from './driver';
import type { Descriptor, PageCommand, PageReply, Snapshot } from './page';
import { checkUrl, siteOf, sitePatterns } from './urlRules';

/** `always` answers a site card only. */
export type Choice = BrowserConfirmDecision | 'always';

/** State of a card that needs Chrome's own permission dialog. */
interface ChromeAccess {
  waiting?: boolean;
  /** Why Chrome did not give access on the last attempt. */
  error?: string;
}

type AccessCard = ChromeAccess & { id: number; url: string; site: string } & (
    | { kind: 'site' }
    | { kind: 'share'; title: string }
  );

export type Card =
  | AccessCard
  | {
      kind: 'action';
      id: number;
      site: string;
      verb: 'click' | 'type';
      role: string;
      name: string;
      destination: string;
      text?: string;
      submit: boolean;
      grantable: boolean;
      /** Answered here; the daemon's result is still to come. */
      answered?: boolean;
    };

export interface BrowserState {
  card: Card | null;
  /** Title of the tab the user handed over. */
  shared: string | null;
  /** Site of the tab the agent can reach. */
  controlling: string | null;
  notice: string | null;
}

export const emptyState: BrowserState = { card: null, shared: null, controlling: null, notice: null };

/** What survives a restart of the service worker. Interaction consents do not. */
export interface ChatGrants {
  sites: string[];
  tabId?: number;
  /** The chat was driving its own tab. */
  active: boolean;
}

export interface ControllerOptions {
  driver: Driver;
  daemonHost: string;
  /** Asks, or checks, that Chrome gives access to the site. `failure` is what Chrome already said. */
  requestAccess: (site: string, failure?: string) => Promise<boolean>;
  /** The daemon arbitrates action confirmations: nothing is done before `confirmResult`. */
  confirm: {
    ask(requestId: string, confirmId: string, confirm: BrowserConfirm): void;
    answer(confirmId: string, decision: BrowserConfirmDecision): void;
  };
  /** Gives host access back. The owner keeps what other chats still use. */
  release?: (origins: string[]) => void;
  /** Called before a card that leads to a temporary host permission is shown. */
  record?: (site: string) => Promise<void>;
  always?: { has(site: string): Promise<boolean>; add(site: string): void };
  /** The request in flight waits for a site card; null once it is settled. */
  siteAccess?: (requestId: string, site: string | null) => void;
  /** Agent tab of this chat, to reuse it when the chat comes back. */
  agentTab?: { get(): number | undefined; set(tabId: number): void };
  restore?: ChatGrants;
  onChange?: (state: BrowserState) => void;
  /** Something `grants()` returns may have changed. */
  onGrants?: () => void;
}

class BrowserError extends Error {
  constructor(
    public code: BrowserErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const cancelled = () => new BrowserError('cancelled', 'Cancelled');
const noTab = () => new BrowserError('no_tab', 'No tab is open or shared with this chat');
const staleRef = () => new BrowserError('stale_ref', 'The page changed; read it again');

interface Run {
  requestId: string;
  abort: AbortController;
}

interface Seen {
  tabId: number;
  docId: string;
  url: string;
  elements: Map<string, Descriptor>;
}

const HREF_LIMIT = 1000;
const POPUP_NOTE = '[tillr: the click opens a new tab or window, which is not followed]';

// Unique across controllers and worker restarts: a late click must never answer another card.
let cardIds = Math.floor(Math.random() * 1e12);

export class BrowserController {
  private state: BrowserState = emptyState;
  private readonly sites = new Set<string>();
  private readonly interactions = new Set<string>();
  private readonly origins = new Set<string>();
  private readonly runs = new Map<string, Run>();
  private queue: Promise<unknown> = Promise.resolve();
  private target: { tabId: number; shared: boolean } | null = null;
  private seen: Seen | null = null;
  private answer: ((choice: Choice) => void) | null = null;
  private confirming: { confirmId: string; grantable: boolean } | null = null;
  /** Card whose Chrome access is being checked. */
  private verifying: number | null = null;
  /** Sites granted by Chrome whose grant is still being recorded. */
  private readonly pending = new Set<string>();
  private requestId = '';
  /** Bumped by Stop, so that a permission answered later is given back. */
  private epoch = 0;
  private disposed = false;

  constructor(private readonly options: ControllerOptions) {
    const { restore } = options;
    if (!restore) return;
    // Restored grants are only a starting point: every use checks the address and Chrome again.
    for (const site of restore.sites) this.grant(site);
    if (restore.active && restore.tabId !== undefined) this.target = { tabId: restore.tabId, shared: false };
  }

  grants(): ChatGrants {
    const tabId = this.options.agentTab?.get();
    const active = !!this.target && !this.target.shared;
    return { sites: [...this.sites], ...(tabId !== undefined ? { tabId } : {}), active };
  }

  /** Sites whose Chrome access this chat is using or about to use. */
  holds(): string[] {
    const { card } = this.state;
    const waiting = card && card.kind !== 'action' && card.waiting ? [card.site] : [];
    return [...this.sites, ...this.pending, ...waiting];
  }

  get current(): BrowserState {
    return this.state;
  }

  /** Handles requests one at a time. Resolves null when the daemon cancelled the request. */
  handle(requestId: string, action: BrowserAction): Promise<BrowserClientFrame | null> {
    const run: Run = { requestId, abort: new AbortController() };
    this.runs.set(requestId, run);
    const result = this.queue.then(() => this.execute(run, action));
    this.queue = result.catch(() => {});
    return result;
  }

  /** `browser_cancel` from the daemon. */
  cancel(requestId: string): void {
    this.runs.get(requestId)?.abort.abort('daemon');
  }

  /** The turn was stopped or the daemon went away: drop the card and everything queued. */
  abortAll(): void {
    for (const run of this.runs.values()) run.abort.abort('user');
    if (this.state.card?.kind === 'share') this.update({ card: null });
  }

  /** The Stop control: ends control of the tab and forgets every grant. */
  stop(): void {
    this.epoch++;
    this.abortAll();
    this.release();
    this.forget();
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
  }

  /** Step one of sharing: show which tab would be handed over. */
  async prepareShare(tabId: number): Promise<void> {
    const epoch = this.epoch;
    const tab = await this.options.driver.get(tabId).catch(() => null);
    if (this.disposed) return;
    const url = tab && checkUrl(tab.url, this.options.daemonHost);
    if (!tab || !url) return this.update({ notice: 'This tab cannot be shared.' });
    // A pending request holds the card slot.
    if (this.state.card) return this.update({ notice: 'Answer the pending request first.' });
    await this.options.record?.(siteOf(url));
    if (this.disposed || epoch !== this.epoch || this.state.card) return;
    const id = ++cardIds;
    this.shareTab = tab.id;
    this.update({ notice: null, card: { kind: 'share', id, url: url.href, site: siteOf(url), title: tab.title } });
  }

  private shareTab: number | null = null;

  /** Chrome's own dialog is open in the panel. */
  asking(cardId: number): void {
    const { card } = this.state;
    if (card?.id !== cardId || card.kind === 'action') return;
    this.update({ card: { ...card, waiting: true, error: undefined } });
  }

  /** Answers the card. `failure` is what Chrome said when the panel asked it for access. */
  respond(cardId: number, choice: Choice, failure?: string): void {
    const card = this.state.card;
    if (!card || card.id !== cardId) return;
    if (card.kind !== 'action' && choice !== 'deny') {
      if (choice === 'always' && card.kind !== 'site') return;
      if (this.verifying !== card.id) this.askChrome(card, choice, failure);
      return;
    }
    if (card.kind === 'action') {
      const { confirming } = this;
      if (!confirming || card.answered || choice === 'always') return;
      const decision = choice === 'site' && !card.grantable ? 'once' : choice;
      if (decision !== 'deny') this.update({ card: { ...card, answered: true } });
      this.options.confirm.answer(confirming.confirmId, decision);
      // A refusal needs no one's agreement.
      if (decision === 'deny') this.confirmResult(confirming.confirmId, 'deny');
      return;
    }
    this.update({ card: null });
    if (card.kind !== 'share') this.answer?.(choice);
  }

  /** `browser_confirm_result`: the only thing that lets a sensitive action through. */
  confirmResult(confirmId: string, decision: BrowserConfirmDecision): void {
    const { confirming } = this;
    if (!confirming || confirming.confirmId !== confirmId) return;
    this.confirming = null;
    const choice = decision === 'site' ? (confirming.grantable ? 'site' : 'once') : decision === 'once' ? 'once' : 'deny';
    this.update({ card: null });
    this.answer?.(choice);
  }

  /** The card stays until Chrome gives access or the user denies; a refusal can be retried. */
  private askChrome(card: AccessCard, choice: Choice, failure?: string): void {
    const epoch = this.epoch;
    const tabId = this.shareTab!;
    this.verifying = card.id;
    for (const origin of sitePatterns(card.site)) this.origins.add(origin);
    const access = this.options.requestAccess(card.site, failure);
    this.update({ card: { ...card, waiting: true, error: undefined } });
    const current = () => !this.disposed && epoch === this.epoch && this.state.card?.id === card.id;
    const verified = () => {
      if (this.verifying === card.id) this.verifying = null;
    };
    const refused = (error: string) => {
      if (current()) this.update({ card: { ...card, waiting: false, error } });
      this.giveBack(card.site);
    };
    void access.then(
      (granted) => {
        verified();
        // Stopped, denied or cancelled while Chrome was asking: give it back.
        if (!current()) return this.giveBack(card.site);
        if (!granted) return refused('Chrome did not grant access.');
        this.pending.add(card.site);
        this.update({ card: null });
        if (card.kind === 'share') void this.share(card.site, tabId);
        else this.answer?.(choice);
      },
      (err) => {
        verified();
        refused(`Chrome did not grant access: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
  }

  /** The user removed an always-allowed site: it ends here too, unless this chat has its own grant. */
  siteRevoked(site: string): void {
    if (this.sites.has(site)) return;
    this.interactions.delete(site);
    if (this.state.controlling !== site) return;
    this.abortAll();
    this.release();
  }

  tabClosed(tabId: number): void {
    if (this.target?.tabId !== tabId) return;
    this.abortAll();
    this.release();
  }

  revokeShare(): void {
    if (!this.target?.shared) return;
    this.abortAll();
    this.release();
  }

  private async share(site: string, tabId: number): Promise<void> {
    const epoch = this.epoch;
    const tab = await this.options.driver.get(tabId);
    const url = tab && checkUrl(tab.url, this.options.daemonHost);
    this.pending.delete(site);
    if (epoch !== this.epoch) return;
    if (!tab || !url || siteOf(url) !== site) {
      this.giveBack(site);
      return this.update({ notice: 'The tab changed; share it again.' });
    }
    this.abortAll();
    this.grant(site);
    this.target = { tabId, shared: true };
    this.seen = null;
    this.update({ shared: tab.title || site, controlling: site, notice: null });
    this.options.onGrants?.();
  }

  private grant(site: string): void {
    this.sites.add(site);
    for (const origin of sitePatterns(site)) this.origins.add(origin);
  }

  /** Returns the access of a site that ended up not granted, keeping what granted sites use. */
  private giveBack(site: string): void {
    // A card waiting on the same site settles this with its own answer.
    const card = this.state.card;
    if (this.sites.has(site) || (card && card.kind !== 'action' && card.waiting && card.site === site)) return;
    const used = new Set([...this.sites].flatMap(sitePatterns));
    const unused = sitePatterns(site).filter((origin) => !used.has(origin));
    for (const origin of unused) this.origins.delete(origin);
    void this.removeOrigins(unused);
  }

  private removeOrigins(origins: string[]): void {
    const daemon = daemonPatterns(this.options.daemonHost);
    const removable = origins.filter((origin) => !daemon.includes(origin));
    if (removable.length === 0) return;
    if (this.options.release) return this.options.release(removable);
    void chrome.permissions.remove({ origins: removable }).catch(() => false);
  }

  private release(): void {
    this.target = null;
    this.seen = null;
    this.shareTab = null;
    this.update({ shared: null, controlling: null, card: null });
    this.options.onGrants?.();
  }

  private forget(): void {
    const origins = [...this.origins];
    this.origins.clear();
    this.sites.clear();
    this.pending.clear();
    this.interactions.clear();
    this.removeOrigins(origins);
    this.options.onGrants?.();
  }

  private update(patch: Partial<BrowserState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    this.options.onChange?.(this.state);
  }

  private async execute(run: Run, action: BrowserAction): Promise<BrowserClientFrame | null> {
    const { signal } = run.abort;
    const timer = setTimeout(() => run.abort.abort('daemon'), BROWSER_REQUEST_TIMEOUT_MS);
    const base = { type: 'browser_result' as const, requestId: run.requestId };
    try {
      if (signal.aborted || this.disposed) throw cancelled();
      // A share confirmation must not be answered in place of an agent's card.
      // One the user already answered stays while Chrome asks.
      if (this.state.card?.kind === 'share' && !this.state.card.waiting) this.update({ card: null });
      this.requestId = run.requestId;
      const page = await this.perform(action, signal);
      this.check(signal);
      return { ...base, ok: true, page };
    } catch (err) {
      if (signal.aborted) {
        return signal.reason === 'daemon' ? null : { ...base, ok: false, code: 'cancelled', message: 'Cancelled by the user' };
      }
      if (err instanceof BrowserError) return { ...base, ok: false, code: err.code, message: err.message };
      return { ...base, ok: false, code: 'page_error', message: 'The browser could not complete the action' };
    } finally {
      clearTimeout(timer);
      this.runs.delete(run.requestId);
    }
  }

  private check(signal: AbortSignal): void {
    if (signal.aborted || this.disposed) throw cancelled();
  }

  /** Awaits a browser call, giving up as soon as the request is aborted. */
  private async step<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(cancelled());
      signal.addEventListener('abort', onAbort);
    });
    try {
      this.check(signal);
      const value = await Promise.race([promise, aborted]);
      this.check(signal);
      return value;
    } finally {
      signal.removeEventListener('abort', onAbort);
      promise.catch(() => {});
    }
  }

  private ask(signal: AbortSignal, card: Card): Promise<Choice> {
    this.check(signal);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.answer = null;
        this.confirming = null;
        this.update({ card: null });
        reject(cancelled());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.answer = (choice) => {
        this.answer = null;
        signal.removeEventListener('abort', onAbort);
        resolve(choice);
      };
      this.update({ card, notice: null });
    });
  }

  private allowedUrl(raw: string): URL {
    const url = checkUrl(raw, this.options.daemonHost);
    if (!url) throw new BrowserError('blocked_url', 'This address is not allowed');
    return url;
  }

  /** Returns once the site is granted and Chrome access to it is still there. */
  private async requireSite(signal: AbortSignal, url: URL): Promise<void> {
    const site = siteOf(url);
    if (this.sites.has(site)) {
      const held = await this.step(signal, chrome.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] }));
      if (held) return;
    }
    if (this.options.always && (await this.step(signal, this.options.always.has(site)))) return;
    if (this.options.record) await this.step(signal, this.options.record(site));
    const { requestId } = this;
    let choice: Choice;
    const asked = this.ask(signal, { kind: 'site', id: ++cardIds, url: url.href, site });
    this.options.siteAccess?.(requestId, site);
    try {
      choice = await asked;
    } finally {
      this.options.siteAccess?.(requestId, null);
    }
    if (choice === 'deny') throw new BrowserError('denied', 'The user did not allow this site');
    // Cancelled right after Chrome granted: the access is not kept.
    if (signal.aborted || this.disposed) {
      this.pending.delete(site);
      this.giveBack(site);
      throw cancelled();
    }
    this.pending.delete(site);
    // An always-allowed site is not a grant of this chat, so that removing it applies here too.
    if (choice === 'always') {
      this.options.always?.add(site);
      this.sites.delete(site);
      for (const origin of sitePatterns(site)) this.origins.delete(origin);
    } else {
      this.sites.add(site);
    }
    this.options.onGrants?.();
  }

  private currentTab(): number {
    if (!this.target) throw noTab();
    return this.target.tabId;
  }

  /** The tab's real address, checked against the URL rules. */
  private async tabUrl(signal: AbortSignal, tabId: number): Promise<URL> {
    const tab = await this.step(signal, this.options.driver.get(tabId));
    if (!tab || this.target?.tabId !== tabId) throw noTab();
    return this.allowedUrl(tab.url);
  }

  private async run(signal: AbortSignal, tabId: number, command: PageCommand) {
    this.check(signal);
    const reply: PageReply = await this.step(signal, this.options.driver.run(tabId, command));
    if (!reply.ok) throw new BrowserError(reply.error, reply.message);
    return reply;
  }

  /** Reads the tab. Nothing is returned unless the address read from is allowed and granted. */
  private async present(signal: AbortSignal, offset = 0, pageChars = BROWSER_PAGE_CHARS): Promise<BrowserPage> {
    const tabId = this.currentTab();
    for (let attempt = 0; attempt < 3; attempt++) {
      const url = await this.tabUrl(signal, tabId);
      await this.requireSite(signal, url);
      // The page may have moved while the user was deciding.
      if ((await this.tabUrl(signal, tabId)).href !== url.href) continue;
      this.update({ controlling: siteOf(url) });
      const reply = await this.run(signal, tabId, {
        op: 'snapshot',
        offset,
        pageChars,
        maxElements: BROWSER_MAX_ELEMENTS,
      });
      const snapshot: Snapshot = reply.snapshot!;
      const read = this.allowedUrl(snapshot.url);
      if (read.href !== url.href || (await this.tabUrl(signal, tabId)).href !== url.href) continue;
      return this.page(tabId, snapshot, offset);
    }
    throw new BrowserError('page_error', 'The page keeps changing address');
  }

  private page(tabId: number, snapshot: Snapshot, offset: number): BrowserPage {
    const elements = snapshot.elements.slice(0, BROWSER_MAX_ELEMENTS);
    this.seen = {
      tabId,
      docId: snapshot.docId,
      url: snapshot.url,
      elements: new Map(elements.map(({ ref, ...descriptor }) => [ref, descriptor])),
    };
    const end = offset + snapshot.text.length;
    const result: BrowserPage = {
      url: snapshot.url,
      title: snapshot.title.slice(0, 500),
      text: snapshot.text,
      offset,
      totalChars: snapshot.totalChars,
      ...(end < snapshot.totalChars ? { nextOffset: end } : {}),
      elements: elements.map((e) => ({
        ref: e.ref,
        role: e.role,
        name: e.name,
        ...(/^https?:/.test(e.href) ? { href: e.href.slice(0, HREF_LIMIT) } : {}),
      })),
    };
    // Leaves room for the frame envelope and the popup note.
    while (result.elements.length && byteLength(result) > BROWSER_MAX_FRAME_BYTES - 2048) result.elements.pop();
    return result;
  }

  private async perform(action: BrowserAction, signal: AbortSignal): Promise<BrowserPage> {
    const { driver } = this.options;
    switch (action.action) {
      case 'open': {
        const url = this.allowedUrl(action.url);
        await this.requireSite(signal, url);
        await this.openAgentTab(signal, url);
        return this.present(signal);
      }
      case 'read':
        return this.present(signal, Math.max(0, Math.floor(action.offset ?? 0)) || 0);
      case 'scroll': {
        const tabId = this.currentTab();
        await this.requireSite(signal, await this.tabUrl(signal, tabId));
        await this.run(signal, tabId, { op: 'scroll', direction: action.direction === 'up' ? 'up' : 'down' });
        return this.present(signal);
      }
      case 'back': {
        const tabId = this.currentTab();
        this.seen = null;
        await this.step(signal, driver.back(tabId));
        await this.step(signal, driver.settle(tabId));
        return this.present(signal);
      }
      case 'click':
      case 'type':
        return this.interact(action, signal);
      default:
        throw new BrowserError('page_error', 'Unknown action');
    }
  }

  private async openAgentTab(signal: AbortSignal, url: URL): Promise<void> {
    const { driver, agentTab } = this.options;
    let tabId = agentTab?.get();
    if (tabId !== undefined && !(await this.step(signal, driver.get(tabId)))) tabId = undefined;
    this.check(signal);
    this.seen = null;
    if (tabId === undefined) {
      tabId = await driver.create(url.href);
      agentTab?.set(tabId);
    } else {
      await driver.navigate(tabId, url.href);
    }
    this.check(signal);
    this.target = { tabId, shared: false };
    this.update({ shared: null, controlling: siteOf(url) });
    this.options.onGrants?.();
    await this.step(signal, driver.settle(tabId));
  }

  private async interact(
    action: Extract<BrowserAction, { action: 'click' | 'type' }>,
    signal: AbortSignal,
  ): Promise<BrowserPage> {
    const { driver, daemonHost } = this.options;
    const tabId = this.currentTab();
    const seen = this.seen;
    const known = seen?.tabId === tabId ? seen.elements.get(action.ref) : undefined;
    if (!seen || !known) throw staleRef();
    const url = await this.tabUrl(signal, tabId);
    await this.requireSite(signal, url);
    if (url.href !== seen.url) throw staleRef();

    const { descriptor, url: pageUrl } = await this.run(signal, tabId, { op: 'describe', docId: seen.docId, ref: action.ref });
    if (!descriptor || pageUrl !== seen.url || !sameDescriptor(descriptor, known)) throw staleRef();
    if (isSensitive(descriptor)) throw new BrowserError('sensitive_field', 'The agent cannot use this kind of field');

    const typing = action.action === 'type';
    const submit = typing && action.submit === true;
    if (typing && !isTextField(descriptor) && descriptor.tag !== 'select') {
      throw new BrowserError('page_error', 'Not a text field');
    }
    const destination = typing ? (submit ? descriptor.formAction : '') : descriptor.href || (descriptor.submits ? descriptor.formAction : '');
    if (/^https?:/.test(destination)) this.allowedUrl(destination);

    const site = siteOf(url);
    const grantable = isGrantable(action.action, descriptor, { pageUrl: url, daemonHost, submit });
    if (!grantable || !this.interactions.has(site)) {
      // The role can be claimed by the page; the element itself cannot.
      const confirm: BrowserConfirm = {
        verb: action.action,
        site,
        role: `${descriptor.role} <${descriptor.tag}${descriptor.type ? ` type=${descriptor.type}` : ''}>`,
        name: descriptor.name,
        ...(destination ? { destination } : {}),
        ...(typing ? { text: action.text } : {}),
        submit,
        grantable,
      };
      const asked = this.ask(signal, { kind: 'action', id: ++cardIds, ...confirm, destination });
      const confirmId = crypto.randomUUID();
      this.confirming = { confirmId, grantable };
      this.options.confirm.ask(this.requestId, confirmId, confirm);
      const choice = await asked;
      if (choice === 'deny') throw new BrowserError('denied', 'The user denied the action');
      if (choice === 'site' && grantable) this.interactions.add(site);
    }

    // After consent: same tab, same address; the page script re-checks the element itself.
    if ((await this.tabUrl(signal, tabId)).href !== seen.url) throw staleRef();
    const popups = driver.watchPopups(tabId);
    let opened = false;
    try {
      const common = { docId: seen.docId, ref: action.ref, url: seen.url, expected: descriptor };
      this.seen = null;
      await this.run(
        signal,
        tabId,
        action.action === 'type' ? { op: 'type', ...common, text: action.text, submit } : { op: 'click', ...common },
      );
      await this.step(signal, driver.settle(tabId));
    } finally {
      opened = popups();
    }
    // The contract has no field for notes, so it leads the text, within the same size limit.
    const note = opened || (descriptor.newTab && (!typing || submit)) ? `${POPUP_NOTE}\n` : '';
    const page = await this.present(signal, 0, BROWSER_PAGE_CHARS - note.length);
    page.text = note + page.text;
    return page;
  }
}

const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

function sameDescriptor(a: Descriptor, b: Descriptor): boolean {
  return (Object.keys(a) as (keyof Descriptor)[]).every((key) => a[key] === b[key]);
}
