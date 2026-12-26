import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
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

  it('connects the browser bridge to the shown chat and asks in the panel', async () => {
    paired();
    const daemon = fakeDaemon();
    await sendFirst(daemon);
    await waitFor(() => expect(daemon.browserSockets).toHaveLength(1));
    expect(daemon.requests.map((r) => r.body)).toContainEqual({ purpose: 'browser', sessionId: 's1' });
    const bridge = daemon.browserSockets[0];
    bridge.onopen?.();
    expect(bridge.url).toBe('ws://100.100.1.2:7890/api/browser/stream?ticket=browser');
    const request = { type: 'browser_request', requestId: 'b1', request: { action: 'open', url: 'https://example.com/a' } };
    act(() => bridge.onmessage?.({ data: JSON.stringify(request) }));
    expect((await screen.findByLabelText('Address')).textContent).toBe('https://example.com/a');
    fireEvent.click(screen.getByText('Deny'));
    await waitFor(() => expect(JSON.parse(bridge.sent[0])).toMatchObject({ requestId: 'b1', ok: false, code: 'denied' }));

    act(() => bridge.onmessage?.({ data: JSON.stringify({ ...request, requestId: 'b2' }) }));
    await screen.findByLabelText('Address');
    act(() => bridge.onmessage?.({ data: JSON.stringify({ type: 'browser_cancel', requestId: 'b2' }) }));
    expect(screen.queryByLabelText('Address')).toBeNull();

    act(() => bridge.onmessage?.({ data: JSON.stringify({ ...request, requestId: 'b3' }) }));
    await screen.findByLabelText('Address');
    fireEvent.click(screen.getByLabelText('New chat'));
    expect(screen.queryByLabelText('Address')).toBeNull();
  });

  it('keeps the site card while Chrome asks and offers a retry', async () => {
    const chrome = paired().chrome;
    const daemon = fakeDaemon();
    await sendFirst(daemon);
    await waitFor(() => expect(daemon.browserSockets).toHaveLength(1));
    const bridge = daemon.browserSockets[0];
    bridge.onopen?.();
    let fail!: (err: Error) => void;
    chrome.permissions.request.mockImplementation(() => new Promise<boolean>((_, reject) => (fail = reject)));
    const request = { type: 'browser_request', requestId: 'b1', request: { action: 'open', url: 'https://example.com/a' } };
    act(() => bridge.onmessage?.({ data: JSON.stringify(request) }));
    expect(await screen.findByText('Chrome will ask next: choose Allow.')).toBeTruthy();
    const allow = screen.getByRole('button', { name: 'Allow site' }) as HTMLButtonElement;
    fireEvent.click(allow);
    expect(screen.getByText('Waiting for Chrome…').getAttribute('role')).toBe('status');
    expect(allow.disabled).toBe(true);
    expect((screen.getByText('Deny') as HTMLButtonElement).disabled).toBe(false);
    await act(async () => fail(new Error('bad\u202egesture')));
    expect(screen.getByRole('alert').textContent).toBe('Chrome did not grant access: bad\\u{202e}gesture');
    expect(screen.queryByText('Waiting for Chrome…')).toBeNull();
    const retry = screen.getByRole('button', { name: 'Try again' }) as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    expect(bridge.sent).toEqual([]);
    fireEvent.click(screen.getByText('Deny'));
    await waitFor(() => expect(JSON.parse(bridge.sent[0])).toMatchObject({ requestId: 'b1', code: 'denied' }));
  });

  it('stops when another window takes the browser over, and takes it back on demand', async () => {
    paired();
    const daemon = fakeDaemon();
    await sendFirst(daemon);
    await waitFor(() => expect(daemon.browserSockets).toHaveLength(1));
    act(() => daemon.browserSockets[0].onclose?.({ code: 4000 }));
    expect(await screen.findByText('Browser control moved to another window.')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    expect(daemon.browserSockets).toHaveLength(1);
    fireEvent.click(screen.getByText('Take it back'));
    await waitFor(() => expect(daemon.browserSockets).toHaveLength(2));
    expect(screen.queryByText('Browser control moved to another window.')).toBeNull();
  });

  it('stops asking for a browser ticket the daemon refuses', async () => {
    paired();
    const daemon = fakeDaemon();
    daemon.state.browserTicketStatus = 400;
    await sendFirst(daemon);
    await screen.findByText('Browser tools are not available for this chat.');
    await new Promise((r) => setTimeout(r, 20));
    expect(daemon.requests.filter((r) => r.body?.purpose === 'browser')).toHaveLength(1);
  });

  it('offers no browser bar for agy', async () => {
    paired({ 'tillr.newChat': { agent: 'agy', cwd: '/general' } });
    const daemon = fakeDaemon();
    await sendFirst(daemon);
    expect(screen.queryByText('Share this tab')).toBeNull();
    expect(daemon.requests.some((r) => r.body?.purpose === 'browser')).toBe(false);
  });

  it('creates a restricted session and resolves approvals and multi-select questions', async () => {
    const { data } = paired();
    const daemon = fakeDaemon();
    const socket = await sendFirst(daemon);
    expect(daemon.requests.find((r) => r.path === '/api/sessions')?.body).toEqual({
      agent: 'claude', cwd: '/general', requireApprovals: true, browserTools: true,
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
