// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserAction, BrowserClientFrame, BrowserConfirm } from '@tillr/shared';
import { BrowserController, emptyState, type BrowserState, type Card } from '../src/browser/controller';
import { sitePatterns } from '../src/browser/urlRules';
import { element, fakeBrowser } from './browserFakes';
import { fakeChrome } from './fakes';

afterEach(() => vi.unstubAllGlobals());

const link = element({ name: 'Docs', href: 'https://example.com/docs' });
const send = element({ tag: 'button', type: 'button', role: 'button', name: 'Send' });
const name = element({ tag: 'input', type: 'text', role: 'textbox', name: 'City', editable: true });
const password = element({ tag: 'input', type: 'password', role: 'textbox', name: 'Password', editable: true });

function setup(options: { granted?: boolean; always?: { has: (site: string) => Promise<boolean>; add: (site: string) => void } } = {}) {
  const { chrome } = fakeChrome();
  chrome.permissions.contains.mockResolvedValue(true);
  chrome.permissions.request.mockResolvedValue(options.granted ?? true);
  const browser = fakeBrowser({ link, send, name, password });
  let state: BrowserState = emptyState;
  let tab: number | undefined;
  const asked: { requestId: string; confirmId: string; confirm: BrowserConfirm }[] = [];
  const controller: BrowserController = new BrowserController({
    driver: browser.driver,
    daemonHost: '100.100.1.2',
    requestAccess: (site) => chrome.permissions.request({ origins: sitePatterns(site) }),
    always: options.always,
    // A daemon that agrees with every answer given here.
    confirm: {
      ask: (requestId, confirmId, confirm) => void asked.push({ requestId, confirmId, confirm }),
      answer: (confirmId, decision) => controller.confirmResult(confirmId, decision),
    },
    agentTab: { get: () => tab, set: (id) => void (tab = id) },
    onChange: (s) => (state = s),
  });
  let n = 0;
  const call = (action: BrowserAction) => controller.handle(`r${++n}`, action);
  const card = () => vi.waitFor(() => {
    expect(state.card).not.toBeNull();
    return state.card as Card;
  });
  const answer = async (choice: 'once' | 'site' | 'deny') => {
    const shown = await card();
    controller.respond(shown.id, choice);
    return shown;
  };
  const acted = () => browser.commands.filter((c) => c.op === 'click' || c.op === 'type');
  const open = async (url = 'https://example.com/') => {
    const result = call({ action: 'open', url });
    await answer('site');
    return result;
  };
  return { asked, chrome, browser, controller, call, card, answer, acted, open, state: () => state };
}

const code = (result: BrowserClientFrame | null) => (result?.type === 'browser_result' && !result.ok ? result.code : 'ok');

describe('site consent', () => {
  it('does nothing before the answer and asks Chrome from the click itself', async () => {
    const t = setup();
    const result = t.call({ action: 'open', url: 'https://www.example.com/x?q=1' });
    const card = await t.card();
    expect(card).toMatchObject({ kind: 'site', site: 'example.com', url: 'https://www.example.com/x?q=1' });
    expect(t.browser.driver.create).not.toHaveBeenCalled();
    expect(t.chrome.permissions.request).not.toHaveBeenCalled();
    t.controller.respond(card.id, 'site');
    // Synchronous: still inside the user gesture.
    expect(t.chrome.permissions.request).toHaveBeenCalledWith({
      origins: ['http://example.com/*', 'https://example.com/*', 'http://www.example.com/*', 'https://www.example.com/*'],
    });
    expect(code(await result)).toBe('ok');
    expect(t.state().controlling).toBe('example.com');
  });

  it('asks before reading a site Chrome alone would allow, as after an activeTab grant', async () => {
    const t = setup();
    await t.open();
    t.browser.tabs.set(100, { id: 100, url: 'https://other.example.org/', title: 'Other' });
    const commands = t.browser.commands.length;
    const result = t.call({ action: 'read' });
    expect(await t.card()).toMatchObject({ kind: 'site', site: 'other.example.org' });
    expect(t.browser.commands).toHaveLength(commands);
    t.controller.respond((await t.card()).id, 'deny');
    expect(code(await result)).toBe('denied');
  });

  it('returns denied when the user refuses', async () => {
    const t = setup();
    const result = t.call({ action: 'open', url: 'https://example.com/' });
    await t.answer('deny');
    expect(code(await result)).toBe('denied');
    expect(t.browser.driver.create).not.toHaveBeenCalled();
  });

  it('blocks addresses without asking', async () => {
    const t = setup();
    expect(code(await t.call({ action: 'open', url: 'http://192.168.1.1/' }))).toBe('blocked_url');
    expect(t.state().card).toBeNull();
  });

  it('asks again for another site reached by redirect, returning nothing before', async () => {
    const t = setup();
    t.browser.state.redirect = 'https://other.test/landed';
    const result = t.open();
    await vi.waitFor(() => expect(t.state().card).toMatchObject({ url: 'https://other.test/landed' }));
    expect(t.browser.commands).toEqual([]);
    await t.answer('deny');
    expect(code(await result)).toBe('denied');
    expect(t.browser.commands).toEqual([]);
  });

  it('blocks a redirect to a private address', async () => {
    const t = setup();
    t.browser.state.redirect = 'http://127.0.0.1:7890/api';
    expect(code(await t.open())).toBe('blocked_url');
    expect(t.browser.commands).toEqual([]);
  });

  it('reuses the agent tab and needs no card to read or scroll', async () => {
    const t = setup();
    await t.open();
    expect(code(await t.call({ action: 'open', url: 'https://www.example.com/2' }))).toBe('ok');
    expect(code(await t.call({ action: 'read' }))).toBe('ok');
    expect(code(await t.call({ action: 'scroll', direction: 'down' }))).toBe('ok');
    expect(code(await t.call({ action: 'back' }))).toBe('ok');
    expect(t.browser.driver.create).toHaveBeenCalledTimes(1);
    expect(t.chrome.permissions.request).toHaveBeenCalledTimes(1);
  });

  it('pages through long text', async () => {
    const t = setup();
    t.browser.state.text = 'x'.repeat(25_000);
    const first = await t.open();
    expect(first).toMatchObject({ page: { offset: 0, totalChars: 25_000, nextOffset: 20_000 } });
    const second = await t.call({ action: 'read', offset: 20_000 });
    expect(second).toMatchObject({ page: { offset: 20_000 } });
    expect(second).not.toHaveProperty('page.nextOffset');
  });
});

describe('owned tab', () => {
  it('returns no_tab for everything before open or share', async () => {
    const t = setup();
    for (const action of [{ action: 'read' }, { action: 'back' }, { action: 'scroll', direction: 'up' }, { action: 'click', ref: 'link' }] as const) {
      expect(code(await t.call(action))).toBe('no_tab');
    }
    expect(t.browser.driver.get).not.toHaveBeenCalled();
  });

  it('never touches another tab', async () => {
    const t = setup();
    await t.open();
    await t.call({ action: 'read' });
    expect(t.browser.driver.run.mock.calls.every(([id]) => id === 100)).toBe(true);
    expect(t.browser.driver.get.mock.calls.every(([id]) => id === 100)).toBe(true);
    t.browser.tabs.delete(100);
    expect(code(await t.call({ action: 'read' }))).toBe('no_tab');
  });

  it('shares the active tab on two clicks and revokes it', async () => {
    const t = setup();
    await t.controller.prepareShare(1);
    const card = await t.card();
    expect(card).toMatchObject({ kind: 'share', site: 'private.example.net', title: 'Inbox' });
    expect(t.chrome.permissions.request).not.toHaveBeenCalled();
    t.controller.respond(card.id, 'site');
    expect(t.chrome.permissions.request).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(t.state().shared).toBe('Inbox'));
    expect(code(await t.call({ action: 'read' }))).toBe('ok');
    t.controller.revokeShare();
    expect(code(await t.call({ action: 'read' }))).toBe('no_tab');
  });
});

describe('aborted share', () => {
  const patterns = (host: string) => [`http://${host}/*`, `https://${host}/*`, `http://www.${host}/*`, `https://www.${host}/*`];

  it('gives back the access just granted', async () => {
    const t = setup();
    await t.controller.prepareShare(1);
    const card = await t.card();
    t.browser.tabs.delete(1);
    t.controller.respond(card.id, 'site');
    await vi.waitFor(() => expect(t.state().notice).toContain('changed'));
    expect(t.chrome.permissions.remove).toHaveBeenCalledWith({ origins: patterns('private.example.net') });
  });

  it('keeps the access of a granted site', async () => {
    const t = setup();
    await t.open();
    t.browser.tabs.set(1, { id: 1, url: 'https://example.com/', title: 'x' });
    await t.controller.prepareShare(1);
    const card = await t.card();
    t.browser.tabs.delete(1);
    t.controller.respond(card.id, 'site');
    await vi.waitFor(() => expect(t.state().notice).toContain('changed'));
    expect(t.chrome.permissions.remove).not.toHaveBeenCalled();
  });
});

describe('popup note', () => {
  it('loses no characters when the page is paginated', async () => {
    const t = setup();
    t.browser.state.text = 'x'.repeat(30_000);
    await t.open();
    t.browser.state.popup = true;
    const result = t.call({ action: 'click', ref: 'link' });
    await t.answer('once');
    const reply = await result;
    if (reply?.type !== 'browser_result' || !reply.ok) throw new Error('failed');
    const note = reply.page.text.indexOf('\n') + 1;
    expect(reply.page.text.length).toBeLessThanOrEqual(20_000);
    expect(reply.page.nextOffset).toBe(reply.page.text.length - note);
  });
});

describe('actions', () => {
  it('asks before acting, and grants a site only for harmless ones', async () => {
    const t = setup();
    await t.open();
    const first = t.call({ action: 'type', ref: 'name', text: 'Rome' });
    expect(await t.card()).toMatchObject({ kind: 'action', role: 'textbox <input type=text>', name: 'City', text: 'Rome', grantable: true });
    expect(t.acted()).toEqual([]);
    await t.answer('site');
    expect(code(await first)).toBe('ok');
    // Covered by the interaction grant.
    expect(code(await t.call({ action: 'click', ref: 'link' }))).toBe('ok');
    expect(t.acted()).toHaveLength(2);

    const risky = t.call({ action: 'click', ref: 'send' });
    expect(await t.card()).toMatchObject({ grantable: false });
    await t.answer('site');
    await risky;
    const again = t.call({ action: 'click', ref: 'send' });
    expect(await t.card()).toMatchObject({ grantable: false });
    await t.answer('deny');
    expect(code(await again)).toBe('denied');
    expect(t.acted()).toHaveLength(3);
  });

  it('asks for every submit that is not a search', async () => {
    const t = setup();
    await t.open();
    const typed = t.call({ action: 'type', ref: 'name', text: 'a' });
    await t.answer('site');
    await typed;
    const submit = t.call({ action: 'type', ref: 'name', text: 'a', submit: true });
    expect(await t.card()).toMatchObject({ submit: true, grantable: false });
    await t.answer('deny');
    expect(code(await submit)).toBe('denied');
  });

  it('refuses sensitive fields without a card', async () => {
    const t = setup();
    await t.open();
    expect(code(await t.call({ action: 'type', ref: 'password', text: 'x' }))).toBe('sensitive_field');
    expect(code(await t.call({ action: 'click', ref: 'password' }))).toBe('sensitive_field');
    expect(t.state().card).toBeNull();
    expect(t.acted()).toEqual([]);
  });

  it.each([
    ['the element changed', (t: ReturnType<typeof setup>) => (t.browser.state.elements = { link: { ...link, href: 'https://example.com/other' } })],
    ['the document changed', (t: ReturnType<typeof setup>) => (t.browser.state.docId = 'doc2')],
    ['the address changed', (t: ReturnType<typeof setup>) => t.browser.tabs.set(100, { id: 100, url: 'https://example.com/moved', title: '' })],
  ])('returns stale_ref when %s before the click', async (_name, change) => {
    const t = setup();
    await t.open();
    change(t);
    expect(code(await t.call({ action: 'click', ref: 'link' }))).toBe('stale_ref');
    expect(t.acted()).toEqual([]);
  });

  it('checks the address again after consent, and hands the page script what the card showed', async () => {
    const t = setup();
    await t.open();
    const moved = t.call({ action: 'click', ref: 'send' });
    await t.card();
    t.browser.tabs.set(100, { id: 100, url: 'https://example.com/moved', title: '' });
    await t.answer('once');
    expect(code(await moved)).toBe('stale_ref');
    expect(t.acted()).toEqual([]);

    await t.call({ action: 'read' });
    const ok = t.call({ action: 'click', ref: 'send' });
    await t.answer('once');
    await ok;
    expect(t.acted()[0]).toMatchObject({ expected: send, url: 'https://example.com/moved', docId: 'doc1' });
  });

  it('rejects unknown refs', async () => {
    const t = setup();
    await t.open();
    expect(code(await t.call({ action: 'click', ref: 'nope' }))).toBe('stale_ref');
  });

  it('says that a new tab was not followed', async () => {
    const t = setup();
    await t.open();
    t.browser.state.popup = true;
    const result = t.call({ action: 'click', ref: 'link' });
    await t.answer('once');
    expect(await result).toMatchObject({ page: { text: expect.stringContaining('not followed') } });
  });

  it('blocks the landing of a click on a private address', async () => {
    const t = setup();
    await t.open();
    const result = t.call({ action: 'click', ref: 'send' });
    await t.card();
    t.browser.state.redirect = 'http://10.0.0.1/';
    await t.answer('once');
    expect(code(await result)).toBe('blocked_url');
  });
});

describe('cancellation', () => {
  const pending = async () => {
    const t = setup();
    await t.open();
    const result = t.call({ action: 'click', ref: 'send' });
    const card = await t.card();
    return { t, result, card };
  };

  it('drops the card on browser_cancel and answers nothing', async () => {
    const { t, result, card } = await pending();
    t.controller.cancel('r2');
    expect(await result).toBeNull();
    expect(t.state().card).toBeNull();
    t.controller.respond(card.id, 'once');
    expect(t.acted()).toEqual([]);
  });

  it.each(['abortAll', 'stop', 'dispose'] as const)('never acts after %s', async (how) => {
    const { t, result, card } = await pending();
    t.controller[how]();
    expect(code(await result)).toBe('cancelled');
    t.controller.respond(card.id, 'once');
    expect(t.acted()).toEqual([]);
  });

  it('handles one request at a time and drops the queued ones', async () => {
    const { t, result } = await pending();
    const queued = t.call({ action: 'read' });
    t.controller.abortAll();
    expect(code(await result)).toBe('cancelled');
    expect(code(await queued)).toBe('cancelled');
  });

  it('gives back a permission granted after Stop', async () => {
    const t = setup();
    let grant!: (granted: boolean) => void;
    t.chrome.permissions.request.mockReturnValue(new Promise<boolean>((resolve) => (grant = resolve)));
    const result = t.open();
    await vi.waitFor(() => expect(t.chrome.permissions.request).toHaveBeenCalled());
    t.controller.stop();
    t.chrome.permissions.remove.mockClear();
    grant(true);
    expect(code(await result)).toBe('cancelled');
    await vi.waitFor(() => expect(t.chrome.permissions.remove).toHaveBeenCalled());
    expect(t.browser.driver.create).not.toHaveBeenCalled();
  });

  it('returns the host permissions and forgets the grants on stop', async () => {
    const t = setup();
    await t.open();
    t.controller.stop();
    expect(t.chrome.permissions.remove).toHaveBeenCalledWith({
      origins: ['http://example.com/*', 'https://example.com/*', 'http://www.example.com/*', 'https://www.example.com/*'],
    });
    expect(code(await t.call({ action: 'read' }))).toBe('no_tab');
    t.call({ action: 'open', url: 'https://example.com/' });
    expect(await t.card()).toMatchObject({ kind: 'site' });
  });
});

/** Each call to chrome.permissions.request stays open until the test settles it. */
function chromeDialog(t: ReturnType<typeof setup>) {
  const dialogs: { grant: (granted: boolean) => void; fail: (err: Error) => void }[] = [];
  t.chrome.permissions.request.mockImplementation(
    () => new Promise<boolean>((grant, fail) => dialogs.push({ grant, fail })),
  );
  return dialogs;
}

const settle = () => new Promise((resolve) => setTimeout(resolve));
const origins = (host: string) => [`http://${host}/*`, `https://${host}/*`, `http://www.${host}/*`, `https://www.${host}/*`];
const siteError = (card: Card | null) => (card && card.kind !== 'action' ? card.error : undefined);

describe('waiting for Chrome', () => {
  const asked = async () => {
    const t = setup();
    const dialogs = chromeDialog(t);
    let done = false;
    const result = t.call({ action: 'open', url: 'https://example.com/' }).finally(() => (done = true));
    const card = await t.answer('site');
    return { t, dialogs, result, card, done: () => done };
  };

  it('keeps the card waiting and asks Chrome only once', async () => {
    const { t, dialogs, result, card } = await asked();
    expect(t.state().card).toMatchObject({ id: card.id, kind: 'site', waiting: true });
    t.controller.respond(card.id, 'site');
    expect(dialogs).toHaveLength(1);
    dialogs[0]!.grant(true);
    expect(code(await result)).toBe('ok');
    expect(t.state().card).toBeNull();
  });

  it.each([
    ['refuses', (d: ReturnType<typeof chromeDialog>[number]) => d.grant(false), 'Chrome did not grant access.'],
    ['fails', (d: ReturnType<typeof chromeDialog>[number]) => d.fail(new Error('No gesture')), 'No gesture'],
  ])('keeps the same card and the call pending when Chrome %s, and retries', async (_how, end, message) => {
    const { t, dialogs, result, card, done } = await asked();
    end(dialogs[0]!);
    await vi.waitFor(() => expect(siteError(t.state().card)).toContain(message));
    expect(t.state().card).toMatchObject({ id: card.id, waiting: false });
    expect(done()).toBe(false);
    t.controller.respond(card.id, 'site');
    // Synchronous: still inside the user gesture.
    expect(dialogs).toHaveLength(2);
    expect(t.state().card).toMatchObject({ waiting: true });
    expect(siteError(t.state().card)).toBeUndefined();
    dialogs[1]!.grant(true);
    expect(code(await result)).toBe('ok');
  });

  it.each(['waiting', 'refused'])('returns denied on Deny while %s', async (when) => {
    const { t, dialogs, result, card } = await asked();
    if (when === 'refused') {
      dialogs[0]!.grant(false);
      await vi.waitFor(() => expect(siteError(t.state().card)).toBeDefined());
    }
    t.controller.respond(card.id, 'deny');
    expect(t.state().card).toBeNull();
    expect(await result).toMatchObject({ code: 'denied', message: 'The user did not allow this site' });
  });

  it.each([
    ['Deny', (t: ReturnType<typeof setup>, id: number) => t.controller.respond(id, 'deny')],
    ['Stop', (t: ReturnType<typeof setup>) => t.controller.stop()],
    ['a daemon cancel', (t: ReturnType<typeof setup>) => t.controller.cancel('r1')],
    ['abortAll', (t: ReturnType<typeof setup>) => t.controller.abortAll()],
    ['dispose', (t: ReturnType<typeof setup>) => t.controller.dispose()],
  ])('gives back a permission granted after %s', async (_name, end) => {
    const { t, dialogs, result, card } = await asked();
    end(t, card.id);
    await result;
    t.chrome.permissions.remove.mockClear();
    dialogs[0]!.grant(true);
    await settle();
    expect(t.chrome.permissions.remove).toHaveBeenCalledWith({ origins: origins('example.com') });
    expect(t.browser.driver.create).not.toHaveBeenCalled();
    expect(t.state()).toMatchObject({ card: null, controlling: null });
    // The site was not remembered.
    void t.call({ action: 'open', url: 'https://example.com/' });
    if (_name !== 'dispose') expect(await t.card()).toMatchObject({ kind: 'site' });
  });

  it('gives back a permission when cancelled right after the grant', async () => {
    const { t, dialogs, result } = await asked();
    t.chrome.permissions.request.mock.results[0]!.value.then(() => t.controller.abortAll());
    dialogs[0]!.grant(true);
    expect(code(await result)).toBe('cancelled');
    expect(t.chrome.permissions.remove).toHaveBeenCalledWith({ origins: origins('example.com') });
    expect(t.browser.driver.create).not.toHaveBeenCalled();
  });

  it('does not remember an always-allowed site when cancelled right after the grant', async () => {
    const always = { has: async () => false, add: vi.fn() };
    const t = setup({ always });
    const result = t.call({ action: 'open', url: 'https://example.com/' });
    const card = await t.card();
    let grant!: (value: boolean) => void;
    const dialog = new Promise<boolean>((resolve) => (grant = resolve));
    t.chrome.permissions.request.mockReturnValue(dialog);
    t.controller.respond(card.id, 'always');
    void dialog.then(() => t.controller.abortAll());
    grant(true);
    expect(code(await result)).toBe('cancelled');
    expect(always.add).not.toHaveBeenCalled();
    expect(t.chrome.permissions.remove).toHaveBeenCalledWith({ origins: sitePatterns('example.com') });
  });

  it.each(['example.com', 'other.test'])('leaves a newer card for %s alone on a late grant', async (site) => {
    const { t, dialogs, result } = await asked();
    t.controller.abortAll();
    await result;
    const next = t.call({ action: 'open', url: `https://${site}/` });
    const card = await t.answer('site');
    t.chrome.permissions.remove.mockClear();
    dialogs[0]!.grant(true);
    await settle();
    expect(t.state().card).toMatchObject({ id: card.id, waiting: true });
    // Same site: what the newer card is asking for is left to its own answer.
    expect(t.chrome.permissions.remove).toHaveBeenCalledTimes(site === 'example.com' ? 0 : 1);
    dialogs[1]!.grant(false);
    await vi.waitFor(() => expect(siteError(t.state().card)).toBeDefined());
    expect(t.chrome.permissions.remove).toHaveBeenCalledWith({ origins: origins('example.com') });
    t.controller.respond(card.id, 'deny');
    expect(code(await next)).toBe('denied');
  });

  it('never gives back what a granted site uses', async () => {
    const t = setup();
    await t.open();
    const dialogs = chromeDialog(t);
    t.browser.tabs.set(1, { id: 1, url: 'https://example.com/', title: 'x' });
    await t.controller.prepareShare(1);
    const card = await t.answer('site');
    t.controller.respond(card.id, 'deny');
    dialogs[0]!.grant(true);
    await settle();
    expect(t.chrome.permissions.remove).not.toHaveBeenCalled();
  });
});

describe('share consent', () => {
  const asked = async () => {
    const t = setup();
    const dialogs = chromeDialog(t);
    await t.controller.prepareShare(1);
    const card = await t.answer('site');
    return { t, dialogs, card };
  };

  it('keeps the card until Chrome allows, retrying after a refusal', async () => {
    const { t, dialogs, card } = await asked();
    expect(t.state().card).toMatchObject({ id: card.id, waiting: true });
    t.controller.respond(card.id, 'site');
    expect(dialogs).toHaveLength(1);
    dialogs[0]!.grant(false);
    await vi.waitFor(() => expect(siteError(t.state().card)).toBe('Chrome did not grant access.'));
    expect(t.state().shared).toBeNull();
    t.controller.respond(card.id, 'site');
    expect(dialogs).toHaveLength(2);
    dialogs[1]!.grant(true);
    await vi.waitFor(() => expect(t.state().shared).toBe('Inbox'));
    expect(t.state().card).toBeNull();
  });

  it.each([
    ['Deny', (t: ReturnType<typeof setup>, id: number) => t.controller.respond(id, 'deny')],
    ['Stop', (t: ReturnType<typeof setup>) => t.controller.stop()],
    ['abortAll', (t: ReturnType<typeof setup>) => t.controller.abortAll()],
    ['dispose', (t: ReturnType<typeof setup>) => t.controller.dispose()],
  ])('gives back a permission granted after %s', async (_name, end) => {
    const { t, dialogs, card } = await asked();
    end(t, card.id);
    expect(t.state().card).toBeNull();
    t.chrome.permissions.remove.mockClear();
    dialogs[0]!.grant(true);
    await settle();
    expect(t.chrome.permissions.remove).toHaveBeenCalledWith({ origins: origins('private.example.net') });
    expect(t.state()).toMatchObject({ card: null, shared: null, controlling: null });
  });

  it('is not dropped by an agent request while Chrome is asking', async () => {
    const { t, dialogs } = await asked();
    expect(code(await t.call({ action: 'read' }))).toBe('no_tab');
    dialogs[0]!.grant(true);
    await vi.waitFor(() => expect(t.state().shared).toBe('Inbox'));
  });
});
