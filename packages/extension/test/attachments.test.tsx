import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { loadLocalChats } from '../src/storage';
import { fakeChrome, fakeDaemon } from './fakes';

const connection = { host: '100.100.1.2', port: 7890, token: 'secret' };
const image = { kind: 'image', title: 'Docs', dataBase64: 'aaaa' };
const quote = { kind: 'quote', title: 'Docs', url: 'https://example.com/a', text: 'picked words' };

afterEach(async () => {
  cleanup();
  await loadLocalChats().catch(() => {});
  vi.unstubAllGlobals();
});

async function panel(extra: Record<string, unknown> = {}, prepare?: (fake: ReturnType<typeof fakeChrome>) => void) {
  const fake = fakeChrome({ 'tillr.connection': connection, ...extra });
  const daemon = fakeDaemon();
  prepare?.(fake);
  render(<App clientOptions={daemon.options} />);
  await screen.findByLabelText('Message');
  if (!extra['tillr.openChat']) await screen.findByRole('option', { name: 'General' });
  const sent = () => daemon.requests.filter((r) => r.path.endsWith('/messages'));
  const click = (name: string) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));
  const put = (key: string, item: unknown) => act(() => fake.chrome.storage.session.set({ [key]: item }));
  const chips = () => screen.queryByRole('list', { name: 'Attachments' })?.querySelectorAll('li').length ?? 0;
  return { ...fake, daemon, sent, click, put, chips };
}

describe('attachments', () => {
  it('attaches from the buttons, removes chips and sends nothing before Send', async () => {
    const { sent, click, chips, chrome, daemon } = await panel();
    await click('Attach selection');
    await click('Attach screenshot');
    expect(await screen.findByText('❝ first line second line')).toBeTruthy();
    expect(screen.getByAltText('Screenshot of Docs')).toBeTruthy();
    expect(daemon.requests.some((r) => r.path === '/api/sessions')).toBe(false);
    await click('Remove quote');
    expect(chips()).toBe(1);
    await click('Send');
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toEqual({
      text: 'See the attached screenshot.',
      images: [{ name: 'screenshot-1.jpg', mimeType: 'image/jpeg', dataBase64: btoa('jpeg') }],
    });
    expect(chips()).toBe(0);
    // Attaching never grants the agent a site.
    expect(chrome.permissions.request).not.toHaveBeenCalled();
  });

  it('shows why a capture is not allowed, and caps images at five', async () => {
    const { click, chips, chrome } = await panel();
    chrome.tabs.captureVisibleTab.mockRejectedValueOnce(new Error("Either the '<all_urls>' or 'activeTab' permission is required."));
    await click('Attach screenshot');
    expect((await screen.findByRole('alert')).textContent).toContain('Send screenshot to tillr');
    for (let i = 0; i < 6; i++) await click('Attach screenshot');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('At most 5 images per message.'));
    expect(chips()).toBe(5);
  });

  it('takes what waited for its window once, and what arrives while open', async () => {
    const { session, put, chips } = await panel({}, (fake) => {
      fake.session['tillr.attach.7.1'] = quote;
      fake.session['tillr.attach.8.1'] = image;
    });
    await screen.findByText('❝ picked words');
    await put('tillr.attach.7.2', image);
    await waitFor(() => expect(chips()).toBe(2));
    await put('tillr.attach.7.3', { kind: 'notice', message: 'Nope' });
    expect((await screen.findByRole('alert')).textContent).toBe('Nope');
    expect(chips()).toBe(2);
    expect(Object.keys(session)).toEqual(['tillr.attach.8.1']);
  });

  it('gives waiting items to the restored chat and never moves them to another', async () => {
    const saved = { agent: 'codex', cwd: '/p', sessionId: 'old', conversationId: 'c1', title: 'Saved' };
    const { chips, click } = await panel({ 'tillr.openChat': saved }, (fake) => {
      fake.session['tillr.attach.7.1'] = quote;
    });
    await screen.findByText('❝ picked words');
    await click('New chat');
    expect(chips()).toBe(0);
  });

  it('shows a notice only in the chat it belongs to', async () => {
    const { put } = await panel({ 'tillr.openChat': { agent: 'claude', conversationId: 'c1', cwd: '/p' } });
    await put('tillr.attach.7.1', { kind: 'notice', message: 'Not on this page.' });
    expect(await screen.findByText('Not on this page.')).toBeTruthy();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'New chat' })));
    expect(screen.queryByText('Not on this page.')).toBeNull();
  });

  it('keeps them when sending fails, also for a chat the send created, and shows thumbnails', async () => {
    const { daemon, put, click, chips, sent } = await panel();
    await put('tillr.attach.7.1', quote);
    await put('tillr.attach.7.2', image);
    await waitFor(() => expect(chips()).toBe(2));
    const fetchImpl = daemon.options.fetchImpl;
    const original = vi.mocked(fetchImpl).getMockImplementation()!;
    vi.mocked(fetchImpl).mockImplementation(async (input, init) =>
      String(input).endsWith('/messages') ? new Response(JSON.stringify({ error: 'Busy' }), { status: 409 }) : original(input, init),
    );
    await click('Send');
    await screen.findByText('Busy');
    expect(chips()).toBe(2);
    vi.mocked(fetchImpl).mockImplementation(original);
    await click('Send');
    await waitFor(() => expect(chips()).toBe(0));
    expect(sent()[0].body.text).toContain('> picked words');
    act(() =>
      daemon.sockets[0].emit(1, {
        type: 'user_message',
        text: 'look',
        images: [{ name: 'a.jpg', mimeType: 'image/jpeg', dataBase64: 'aaaa' }],
      }),
    );
    expect(screen.getByAltText('Attached image 1').getAttribute('src')).toBe('data:image/jpeg;base64,aaaa');
  });

  it('leaves attachments out of quick replies', async () => {
    const { daemon, put, click, chips, sent } = await panel();
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hi' } });
    await click('Send');
    await waitFor(() => expect(daemon.sockets).toHaveLength(1));
    await put('tillr.attach.7.1', image);
    act(() => daemon.sockets[0].emit(1, { type: 'question_options', options: [{ label: 'Yes please', value: 'yes' }] }));
    await click('Yes please');
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1].body).toEqual({ text: 'yes' });
    expect(chips()).toBe(1);
  });
});
