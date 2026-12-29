import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TillrClient } from '@tillr/shared/client';
import { App } from '../src/App';
import { startBrowserHost } from '../src/browser/linkHost';
import { useBrowserGrant } from '../src/browser/useBrowser';
import { sitePatterns } from '../src/browser/urlRules';
import { fakeBrowser } from './browserFakes';
import { loadLocalChats } from '../src/storage';
import { fakeChrome, fakeDaemon } from './fakes';

const connection = { host: '100.100.1.2', port: 7890, token: 'super-secret' };
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

afterEach(async () => {
  cleanup();
  // Queued storage reads still need the fake `chrome`; this one runs after them.
  await loadLocalChats().catch(() => {});
  vi.unstubAllGlobals();
});

describe('pairing', () => {
  it('asks for consent before cleartext to a private IP, again after each host change', async () => {
    fakeChrome();
    render(<App clientOptions={fakeDaemon().options} />);
    await screen.findByText('Pair with your tillr daemon');
    const connect = screen.getByText('Connect') as HTMLButtonElement;
    const consent = () => screen.getByLabelText('Connect anyway') as HTMLInputElement;
    type('Host', '192.168.1.2');
    expect(connect.disabled).toBe(true);
    fireEvent.click(consent());
    expect(connect.disabled).toBe(false);
    type('Host', '192.168.1.3');
    expect(consent().checked).toBe(false);
    expect(connect.disabled).toBe(true);
    fireEvent.click(consent());
    type('Pairing URI', 'tillr://10.0.0.1?token=t');
    expect(consent().checked).toBe(false);
    expect(connect.disabled).toBe(true);
    type('Pairing URI', 'tillrs://10.0.0.1?token=t');
    expect(screen.queryByLabelText('Connect anyway')).toBeNull();
    expect(connect.disabled).toBe(false);
  });

  it('verifies against the daemon, stores locally and never renders the token', async () => {
    const { chrome, data } = fakeChrome();
    const daemon = fakeDaemon();
    const { container } = render(<App clientOptions={daemon.options} />);
    await screen.findByText('Pair with your tillr daemon');
    type('Pairing URI', 'tillr://100.100.1.2:7890?token=super-secret');
    fireEvent.click(screen.getByText('Connect'));
    await screen.findByLabelText('Message');
    expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: ['http://100.100.1.2/*'] });
    expect(data['tillr.connection']).toEqual(connection);
    expect(chrome.storage.sync.set).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('Settings'));
    expect(container.innerHTML).not.toContain('super-secret');

    fireEvent.click(screen.getByText('Disconnect'));
    await screen.findByText('Pair with your tillr daemon');
    expect(data).toEqual({});
    expect(chrome.permissions.remove).toHaveBeenCalled();
  });

  it.each([
    ['a rejected token', '100.100.1.2', 401, 'The daemon rejected the token'],
    ['a public host', 'example.com', 200, 'not a Tailscale IP'],
  ])('saves nothing for %s', async (_name, host, health, message) => {
    const { data } = fakeChrome();
    const daemon = fakeDaemon();
    daemon.state.health = health;
    render(<App clientOptions={daemon.options} />);
    await screen.findByText('Connect');
    type('Host', host);
    type('Token', 'super-secret');
    fireEvent.click(screen.getByText('Connect'));
    expect((await screen.findByRole('alert')).textContent).toContain(message);
    expect(data).toEqual({});
  });
});

describe('chat', () => {
  const paired = (extra: Record<string, unknown> = {}) =>
    fakeChrome({ 'tillr.connection': connection, ...extra });

  const sendFirst = async (daemon: ReturnType<typeof fakeDaemon>) => {
    render(<App clientOptions={daemon.options} />);
    await screen.findByLabelText('Message');
    await screen.findByRole('option', { name: 'General' });
    type('Message', 'hello');
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect(daemon.sockets).toHaveLength(1));
    return daemon.sockets[0];
  };

  /** The panel together with the service worker that holds the browser link. */
  const browsing = async () => {
    const fake = paired();
    const daemon = fakeDaemon();
    daemon.state.browser.enabled = true;
    const browser = fakeBrowser();
    startBrowserHost({ driver: browser.driver, clientOptions: daemon.options });
    await sendFirst(daemon);
    await waitFor(() => expect(daemon.browserSockets).toHaveLength(1));
    const bridge = daemon.browserSockets[0];
    bridge.onopen?.();
    const frame = (value: unknown) => act(() => bridge.onmessage?.({ data: JSON.stringify(value) }));
    frame({ type: 'browser_hello', sessions: ['s1', 'other'] });
    const open = (requestId: string, sessionId = 's1') =>
      frame({ type: 'browser_request', requestId, sessionId, request: { action: 'open', url: 'https://example.com/a' } });
    const sent = (type: string) => bridge.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === type);
    return { ...fake, daemon, browser, bridge, frame, open, sent };
  };

  it('asks in the panel, for any chat, and requests the access from the click itself', async () => {
    const t = await browsing();
    t.open('b1');
    expect((await screen.findByLabelText('Address')).textContent).toBe('https://example.com/a');
    expect(screen.queryByText('Asked by another chat.')).toBeNull();
    expect(t.chrome.permissions.request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Allow for this chat' }));
    expect(t.chrome.permissions.request).toHaveBeenCalledWith({ origins: sitePatterns('example.com') });
    await waitFor(() => expect(t.sent('browser_result')).toMatchObject([{ requestId: 'b1', ok: true }]));
    expect(await screen.findByText('Controlling: example.com')).toBeTruthy();

    // Switching chat ends neither the control nor the cards.
    fireEvent.click(screen.getByLabelText('New chat'));
    expect(screen.getByText('Controlling: example.com (another chat)')).toBeTruthy();
    t.frame({ type: 'browser_request', requestId: 'b2', sessionId: 'other', request: { action: 'open', url: 'https://other.test/' } });
    expect(await screen.findByText('Asked by another chat.')).toBeTruthy();
    fireEvent.click(screen.getByText('Deny'));
    await waitFor(() => expect(t.sent('browser_result')[1]).toMatchObject({ requestId: 'b2', code: 'denied' }));
    fireEvent.click(screen.getByLabelText('Stop browser control'));
    await waitFor(() => expect(t.sent('browser_stop')).toEqual([{ type: 'browser_stop', sessionId: 's1' }]));
    expect(screen.queryByText(/Controlling/)).toBeNull();
    expect(t.daemon.requests.filter((r) => r.method === 'PUT')).toEqual([]);
  });

  it('keeps the site card while Chrome asks and offers a retry', async () => {
    const t = await browsing();
    let fail!: (err: Error) => void;
    t.chrome.permissions.request.mockImplementation(() => new Promise<boolean>((_, reject) => (fail = reject)));
    t.open('b1');
    expect(await screen.findByText('Chrome will ask next: choose Allow.')).toBeTruthy();
    const allow = screen.getByRole('button', { name: 'Allow for this chat' }) as HTMLButtonElement;
    fireEvent.click(allow);
    expect(screen.getByText('Waiting for Chrome…').getAttribute('role')).toBe('status');
    expect(allow.disabled).toBe(true);
    expect((screen.getByText('Deny') as HTMLButtonElement).disabled).toBe(false);
    await act(async () => fail(new Error('bad\u202egesture')));
    expect((await screen.findByRole('alert')).textContent).toBe('Chrome did not grant access: bad\\u{202e}gesture');
    expect(screen.queryByText('Waiting for Chrome…')).toBeNull();
    expect(allow.disabled).toBe(false);
    expect(t.sent('browser_result')).toEqual([]);
    fireEvent.click(screen.getByText('Deny'));
    await waitFor(() => expect(t.sent('browser_result')).toMatchObject([{ requestId: 'b1', code: 'denied' }]));
  });

  it('lists always-allowed sites in settings and removes them', async () => {
    const t = await browsing();
    t.open('b1');
    fireEvent.click(await screen.findByRole('button', { name: 'Always allow' }));
    fireEvent.click(screen.getByLabelText('Settings'));
    fireEvent.click(await screen.findByLabelText('Remove example.com'));
    await waitFor(() => expect(screen.queryByLabelText('Remove example.com')).toBeNull());
    expect(t.granted.has('https://example.com/*')).toBe(false);
  });

  it('shares the tab of its own window', async () => {
    const t = await browsing();
    t.chrome.tabs.query.mockClear();
    fireEvent.click(await screen.findByText('Share this tab'));
    expect(await screen.findByText('Share this tab?')).toBeTruthy();
    expect(t.chrome.tabs.query).toHaveBeenCalledWith({ active: true, currentWindow: true });
  });

  it('turns the grant off from the switch, and Stop without a link goes through the daemon', async () => {
    const t = await browsing();
    const toggle = (await screen.findByRole('switch')) as HTMLInputElement;
    await waitFor(() => expect(toggle.checked).toBe(true));
    t.open('b1');
    fireEvent.click(await screen.findByRole('button', { name: 'Allow for this chat' }));
    await screen.findByLabelText('Stop browser control');
    t.daemon.state.browserStatus = 500;
    act(() => t.bridge.onclose?.({ code: 1006 }));
    fireEvent.click(screen.getByLabelText('Stop browser control'));
    expect(await screen.findByText(/Could not turn the browser off/)).toBeTruthy();
    expect(t.daemon.requests.find((r) => r.method === 'PUT')).toMatchObject({ path: '/api/sessions/s1/browser', body: { enabled: false } });
    t.daemon.state.browserStatus = 200;
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.checked).toBe(false));
    expect(screen.queryByText('Share this tab')).toBeNull();
  });

  it('ignores a late answer for a chat no longer shown', async () => {
    const status = { available: true, enabled: true, connected: true, approvalsRequired: true };
    let fail!: (err: Error) => void;
    const client = {
      getSessionBrowser: async () => status,
      setSessionBrowser: () => new Promise((_, reject) => (fail = reject)),
    } as unknown as TillrClient;
    const { result, rerender } = renderHook(({ id }) => useBrowserGrant(client, id, undefined), { initialProps: { id: 'a' } });
    await waitFor(() => expect(result.current.status).toBeDefined());
    act(() => void result.current.set(false));
    rerender({ id: 'b' });
    await waitFor(() => expect(result.current.status).toBeDefined());
    await act(async () => fail(new Error('late')));
    expect(result.current).toMatchObject({ status, error: undefined });
  });

  it('follows browser_status events of the chat', async () => {
    paired();
    const daemon = fakeDaemon();
    const socket = await sendFirst(daemon);
    const toggle = (await screen.findByRole('switch')) as HTMLInputElement;
    act(() => socket.emit(1, {
      type: 'browser_status',
      browser: { available: false, unavailableReason: 'No approvals', enabled: false, connected: false, approvalsRequired: false },
    }));
    expect(toggle.disabled).toBe(true);
    expect(screen.getByText('No approvals')).toBeTruthy();
  });

  it('says that an older daemon must be updated', async () => {
    paired();
    const daemon = fakeDaemon();
    daemon.state.browserStatus = 404;
    await sendFirst(daemon);
    expect(await screen.findByText('The daemon must be updated to use the browser.')).toBeTruthy();
    expect((screen.getByRole('switch') as HTMLInputElement).disabled).toBe(true);
  });

  it('turns the browser on for a new chat only when asked', async () => {
    paired();
    const daemon = fakeDaemon();
    render(<App clientOptions={daemon.options} />);
    await screen.findByRole('option', { name: 'General' });
    const box = screen.getByRole('checkbox', { name: 'Browser' }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    type('Message', 'hello');
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect(daemon.sockets).toHaveLength(1));
    expect(daemon.requests.find((r) => r.path === '/api/sessions')?.body).toMatchObject({ browserTools: true });
    fireEvent.click(screen.getByLabelText('New chat'));
    expect((screen.getByRole('checkbox', { name: 'Browser' }) as HTMLInputElement).checked).toBe(false);
  });

  it('offers neither the new chat option nor the grant to agy', async () => {
    paired({ 'tillr.newChat': { agent: 'agy', cwd: '/general' } });
    const daemon = fakeDaemon();
    daemon.state.browser = { available: false, enabled: false, connected: false, approvalsRequired: false };
    render(<App clientOptions={daemon.options} />);
    await screen.findByRole('option', { name: 'General' });
    expect(screen.queryByRole('checkbox', { name: 'Browser' })).toBeNull();
    type('Message', 'hello');
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect((screen.getByRole('switch') as HTMLInputElement).disabled).toBe(true));
    expect(screen.queryByText('Share this tab')).toBeNull();
    expect(daemon.requests.some((r) => r.body?.purpose === 'browser')).toBe(false);
  });

  it('creates a restricted session and resolves approvals and multi-select questions', async () => {
    const { data } = paired();
    const daemon = fakeDaemon();
    const socket = await sendFirst(daemon);
    expect(daemon.requests.find((r) => r.path === '/api/sessions')?.body).toEqual({
      agent: 'claude', cwd: '/general', requireApprovals: true,
    });
    act(() => {
      socket.emit(1, { type: 'approval_requested', requestId: 'r1', action: 'Run', tool: 'Bash', preview: 'ls' });
      socket.emit(2, { type: 'user_question', requestId: 'r2', question: 'Which?', options: ['A', 'B', 'C'], multiSelect: true });
    });
    expect(screen.queryByText('Allow for session')).toBeNull();
    fireEvent.click(screen.getByText('Allow once'));
    fireEvent.click(screen.getByText('C'));
    fireEvent.click(screen.getByText('A'));
    fireEvent.click(screen.getByText('Send answer'));
    await waitFor(() => expect(daemon.requests.filter((r) => r.path.includes('mcp-requests'))).toEqual([
      { method: 'POST', path: '/api/sessions/s1/mcp-requests/r1', body: { decision: 'approve' } },
      { method: 'POST', path: '/api/sessions/s1/mcp-requests/r2', body: { answer: 'A, C' } },
    ]));
    act(() => socket.emit(3, { type: 'approval_requested', requestId: 'r3', action: 'Edit', sessionGrantable: true }));
    expect(screen.getByText('Allow for session')).toBeTruthy();
    await waitFor(() => expect(data['tillr.openChat']).toMatchObject({ sessionId: 's1' }));
  });

  it('reconnects from the last seq with a fresh ticket and no duplicates', async () => {
    paired();
    const daemon = fakeDaemon();
    const first = await sendFirst(daemon);
    act(() => {
      first.emit(1, { type: 'text_delta', text: 'Hel' });
      first.onclose?.({ code: 1006 });
    });
    await waitFor(() => expect(daemon.sockets).toHaveLength(2));
    const second = daemon.sockets[1];
    expect(second.url).toContain('sinceSeq=1&ticket=t2');
    act(() => {
      second.emit(1, { type: 'text_delta', text: 'Hel' });
      second.emit(2, { type: 'text_delta', text: 'lo' });
    });
    expect(screen.getByText('Hello')).toBeTruthy();
  });

  it('reopens the saved chat, and again after the daemon lost the session', async () => {
    paired({ 'tillr.openChat': { agent: 'codex', cwd: '/p', sessionId: 'old', conversationId: 'c1', title: 'Saved' } });
    const daemon = fakeDaemon();
    daemon.state.history = [{ id: 'u', role: 'user', text: 'earlier question', createdAt: '' }];
    daemon.state.resumeFromSeq = 5;
    render(<App clientOptions={daemon.options} />);
    await screen.findByText('earlier question');
    expect(screen.getByText('Read-only')).toBeTruthy();
    await waitFor(() => expect(daemon.sockets).toHaveLength(1));
    act(() => daemon.sockets[0].onclose?.({ code: 1008 }));
    await waitFor(() => expect(daemon.sockets).toHaveLength(2));
    expect(daemon.sockets[1].url).toContain('/s2/stream?sinceSeq=5');
    const creates = daemon.requests.filter((r) => r.path === '/api/sessions');
    expect(creates).toHaveLength(2);
    for (const r of creates) expect(r.body).toMatchObject({ permissionMode: 'plan', requireApprovals: true, conversationId: 'c1' });
  });

  it('says when a session without history is gone', async () => {
    paired({ 'tillr.openChat': { agent: 'claude', cwd: '/p', sessionId: 'old', title: 'Saved' } });
    const daemon = fakeDaemon();
    render(<App clientOptions={daemon.options} />);
    await waitFor(() => expect(daemon.sockets).toHaveLength(1));
    act(() => daemon.sockets[0].onclose?.({ code: 1008 }));
    expect((await screen.findByRole('alert')).textContent).toContain('This session is gone');
  });

  it('shows the unauthorized state', async () => {
    paired();
    const daemon = fakeDaemon();
    daemon.state.health = 401;
    render(<App clientOptions={daemon.options} />);
    expect((await screen.findByRole('alert')).textContent).toContain('rejected the token');
  });
});

const gate = () => {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
};
const settleAll = () => act(() => new Promise<void>((r) => setTimeout(r, 20)));
const value = (label: string) => (screen.getByLabelText(label) as HTMLSelectElement).value;
const projects = [{ name: 'B', path: '/b' }];

describe('new chat choice', () => {
  const saved = { agent: 'codex', cwd: '/b' };
  const setup = () => {
    const fake = fakeChrome({ 'tillr.connection': connection, 'tillr.newChat': saved });
    const daemon = fakeDaemon();
    daemon.state.projects = projects;
    return { ...fake, daemon };
  };

  it('survives projects arriving after the saved choice', async () => {
    const { data, daemon } = setup();
    const slow = gate();
    daemon.state.hold['/api/projects'] = slow.promise;
    render(<App clientOptions={daemon.options} />);
    await screen.findByLabelText('Message');
    await settleAll();
    slow.release();
    await screen.findByRole('option', { name: 'B' });
    await settleAll();
    expect([value('Agent'), value('Project')]).toEqual(['codex', '/b']);
    expect(data['tillr.newChat']).toEqual(saved);
  });

  it('is not overwritten while storage is still being read', async () => {
    const { chrome, data, daemon } = setup();
    const slow = gate();
    const get = chrome.storage.local.get.getMockImplementation()!;
    chrome.storage.local.get.mockImplementation(async (key: string) => {
      if (key === 'tillr.newChat') await slow.promise;
      return get(key);
    });
    render(<App clientOptions={daemon.options} />);
    await screen.findByLabelText('Message');
    await settleAll();
    expect(data['tillr.newChat']).toEqual(saved);
    slow.release();
    await screen.findByRole('option', { name: 'B' });
    expect([value('Agent'), value('Project')]).toEqual(['codex', '/b']);
    expect(data['tillr.newChat']).toEqual(saved);
  });

  it('keeps what the user picked while the native config was loading', async () => {
    const { data } = fakeChrome({ 'tillr.connection': connection, 'tillr.newChat': { agent: 'native', cwd: '/general' } });
    const daemon = fakeDaemon();
    daemon.state.projects = projects;
    const slow = gate();
    daemon.state.hold['/api/native/config'] = slow.promise;
    render(<App clientOptions={daemon.options} />);
    await screen.findByRole('option', { name: 'B' });
    type('Project', '/b');
    slow.release();
    await waitFor(() => expect(data['tillr.newChat']).toEqual({ agent: 'native', cwd: '/b', billingMode: 'local' }));
  });
});

describe('chats the daemon does not list', () => {
  it('remembers them, merges without duplicates by update time and forgets on disconnect', async () => {
    const { data } = fakeChrome({
      'tillr.connection': connection,
      'tillr.newChat': { agent: 'kimi', cwd: '/general' },
      'tillr.localChats': [
        { agent: 'native', conversationId: 'n1', cwd: '/b', title: 'Old native', updatedAt: '2020-01-01T00:00:00.000Z' },
      ],
    });
    const daemon = fakeDaemon();
    daemon.state.conversations = [
      { agent: 'claude', id: 'c1', cwd: '/b', title: 'From daemon', updatedAt: '2021-01-01T00:00:00.000Z', running: false },
      { agent: 'native', id: 'n1', cwd: '/b', title: 'Listed twice', updatedAt: '2019-01-01T00:00:00.000Z', running: false },
    ];
    render(<App clientOptions={daemon.options} />);
    await screen.findByRole('option', { name: 'General' });
    type('Message', 'hello kimi');
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect(daemon.sockets).toHaveLength(1));
    act(() => daemon.sockets[0].emit(1, { type: 'session_started', sessionId: 's1', conversationId: 'k1' }));
    const titles = () =>
      [...(screen.getByLabelText('Chat') as HTMLSelectElement).options].map((o) => o.textContent).slice(1);
    await waitFor(() =>
      expect(titles()).toEqual(['hello kimi · kimi', 'From daemon · claude', 'Listed twice · native']),
    );
    fireEvent.click(screen.getByLabelText('Settings'));
    fireEvent.click(screen.getByText('Disconnect'));
    await screen.findByText('Pair with your tillr daemon');
    expect(data).toEqual({});
  });
});

describe('review fixes', () => {
  const chats = () => screen.getByLabelText('Chat') as HTMLSelectElement;
  const sessionRequests = (daemon: ReturnType<typeof fakeDaemon>) =>
    daemon.requests.filter((r) => r.path === '/api/sessions');

  it('keeps the socket when the conversation id arrives and reopens that conversation when lost', async () => {
    fakeChrome({ 'tillr.connection': connection });
    const daemon = fakeDaemon();
    render(<App clientOptions={daemon.options} />);
    await screen.findByRole('option', { name: 'General' });
    type('Message', 'hello');
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect(daemon.sockets).toHaveLength(1));
    act(() => daemon.sockets[0].emit(1, { type: 'session_started', sessionId: 's1', conversationId: 'k1' }));
    await settleAll();
    expect(daemon.sockets).toHaveLength(1);
    act(() => daemon.sockets[0].onclose?.({ code: 1008 }));
    await waitFor(() => expect(daemon.sockets).toHaveLength(2));
    expect(sessionRequests(daemon)[1].body).toMatchObject({ conversationId: 'k1' });
  });

  it('tells apart chats of two agents that share a conversation id', async () => {
    fakeChrome({ 'tillr.connection': connection });
    const daemon = fakeDaemon();
    daemon.state.conversations = [
      { agent: 'claude', id: 'x', cwd: '/b', title: 'First', updatedAt: '2021-01-02', running: false },
      { agent: 'codex', id: 'x', cwd: '/b', title: 'Second', updatedAt: '2021-01-01', running: false },
    ];
    render(<App clientOptions={daemon.options} />);
    await screen.findByRole('option', { name: 'First · claude' });
    fireEvent.change(chats(), { target: { value: 'claude:x' } });
    await waitFor(() => expect(daemon.sockets).toHaveLength(1));
    fireEvent.change(chats(), { target: { value: 'codex:x' } });
    await waitFor(() => expect(daemon.sockets).toHaveLength(2));
    expect(sessionRequests(daemon)[1].body).toMatchObject({ agent: 'codex', conversationId: 'x' });
    expect(chats().value).toBe('codex:x');
    expect(screen.getByText('Read-only')).toBeTruthy();
    expect(chats().options).toHaveLength(3);
  });

  it('loads the pickers once the daemon is back, keeping the choice', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const choice = { agent: 'claude', cwd: '/b', model: 'm1' };
      const { data } = fakeChrome({ 'tillr.connection': connection, 'tillr.newChat': choice });
      const daemon = fakeDaemon();
      daemon.state.projects = projects;
      daemon.state.models = [{ value: 'm1', label: 'Model one', group: 'g' }];
      daemon.state.down = true;
      render(<App clientOptions={daemon.options} />);
      await screen.findByText('Daemon offline. Reconnecting…');
      daemon.state.down = false;
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      await screen.findByRole('option', { name: 'B' });
      await screen.findByRole('option', { name: 'Model one' });
      expect([value('Project'), value('Model')]).toEqual(['/b', 'm1']);
      expect(data['tillr.newChat']).toEqual(choice);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the history only after the session has fixed the replay point', async () => {
    fakeChrome({
      'tillr.connection': connection,
      'tillr.openChat': { agent: 'claude', cwd: '/p', sessionId: 'old', conversationId: 'c1', title: 'Saved' },
    });
    const daemon = fakeDaemon();
    daemon.state.historyStatus = 404;
    render(<App clientOptions={daemon.options} />);
    expect((await screen.findByText(/This session is gone/)).textContent).toBeTruthy();
    const order = daemon.requests
      .map((r) => r.path)
      .filter((path) => path === '/api/sessions' || path.startsWith('/api/conversations/'));
    expect(order).toEqual(['/api/sessions', '/api/conversations/claude/c1']);
  });

  it.each([
    ['removes the host permission this attempt granted', false, 1],
    ['keeps a host permission granted before', true, 0],
  ])('when pairing fails, %s', async (_name, had, removals) => {
    const { chrome } = fakeChrome();
    let answer!: (value: boolean) => void;
    chrome.permissions.contains.mockImplementation(() => new Promise<boolean>((r) => (answer = r)));
    const daemon = fakeDaemon();
    daemon.state.health = 401;
    render(<App clientOptions={daemon.options} />);
    await screen.findByText('Connect');
    type('Host', 'localhost');
    type('Token', 'super-secret');
    fireEvent.click(screen.getByText('Connect'));
    // Requested in the click itself, without waiting for `contains`, to keep the user gesture.
    expect(chrome.permissions.request).toHaveBeenCalled();
    act(() => answer(had));
    await screen.findByRole('alert');
    expect(chrome.permissions.remove).toHaveBeenCalledTimes(removals);
  });
});
