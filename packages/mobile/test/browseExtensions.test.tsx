import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { BrowseItem, BrowsePreview, BrowseResponse } from '@tillr/shared';
import { ExtensionsSettingsCard } from '../src/components/ExtensionsSettingsCard';

const CONFIG = { host: 'localhost', port: 7890, token: 'tok' };

const item = (id: string, extra: Partial<BrowseItem> = {}): BrowseItem => ({
  id,
  name: id,
  url: `https://github.com/o/${id}`,
  installable: true,
  installed: false,
  ...extra,
});

const page = (items: BrowseItem[], extra: Partial<BrowseResponse> = {}): BrowseResponse => ({
  items,
  total: items.length,
  source: { name: 'Awesome Skills', url: 'https://github.com/o/awesome' },
  fetchedAt: 0,
  ...extra,
});

const PREVIEW: BrowsePreview = {
  previewId: 'p1',
  kind: 'skill',
  name: 'notes',
  source: { url: 'https://github.com/o/notes/tree/abc', repo: 'o/notes', commit: 'abcdef0123456', path: 'skills/notes' },
  destination: '/home/u/.skills/notes',
  commands: [],
  files: [
    { path: 'SKILL.md', size: 1000 },
    { path: 'run.sh', size: 24, executable: true },
  ],
  variables: [{ name: 'API_KEY', required: true, secret: true, description: 'Key for the API' }],
  warnings: ['Contains a script'],
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type Handler = (url: URL, body: unknown) => Response | Promise<Response>;

function stub(handlers: { list?: Handler; preview?: Handler; install?: Handler } = {}) {
  const calls: Array<{ path: string; query: string; body: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path: url.pathname, query: url.search, body });
      if (url.pathname.endsWith('/preview')) return handlers.preview ? handlers.preview(url, body) : json(PREVIEW);
      if (url.pathname.endsWith('/install'))
        return handlers.install ? handlers.install(url, body) : json({ items: [], browser: { connected: false } });
      if (url.pathname.startsWith('/api/browse/'))
        return handlers.list ? handlers.list(url, body) : json(page([item('notes')]));
      if (url.pathname === '/api/extensions/shared') return json({ items: [], browser: { connected: false } });
      if (url.pathname === '/api/mcp/servers') return json({});
      return json({}, 404);
    }),
  );
  return calls;
}

function openBrowse() {
  render(<ExtensionsSettingsCard config={CONFIG} />);
  fireEvent.click(screen.getByRole('tab', { name: 'Browse' }));
}

const installRow = async () => fireEvent.click(await screen.findByRole('button', { name: 'Install notes' }));
const confirmButton = async () => within(await screen.findByRole('dialog')).findByRole('button', { name: 'Install' });
const installs = (calls: Array<{ path: string }>) => calls.filter((c) => c.path.endsWith('/install'));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Browse tab', () => {
  it('opens on Skills without the add buttons', async () => {
    stub();
    openBrowse();
    expect(screen.getByRole('tab', { name: 'Skills' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('notes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Awesome Skills' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add skill' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add MCP server' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Shared' })).not.toBeInTheDocument();
  });

  it('searches with a debounce and loads more pages', async () => {
    const calls = stub({
      list: (url) => {
        const q = url.searchParams.get('q');
        if (q) return json(page([item('found')]));
        return url.searchParams.get('offset')
          ? json(page([item('two')], { total: 2 }))
          : json(page([item('one')], { total: 2, stale: true }));
      },
    });
    openBrowse();
    await screen.findByText('one');
    expect(screen.getByText(/older copy/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('two')).toBeInTheDocument();
    expect(screen.getByText('one')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
    const input = screen.getByLabelText('Search the catalog');
    fireEvent.change(input, { target: { value: 'fo' } });
    fireEvent.change(input, { target: { value: 'found' } });
    expect(await screen.findByText('found')).toBeInTheDocument();
    expect(calls.filter((c) => c.query.includes('q=')).map((c) => c.query)).toEqual(['?q=found']);
  });

  it('ignores a stale response', async () => {
    let release: (r: Response) => void = () => {};
    stub({
      list: (url) =>
        url.pathname === '/api/browse/skill'
          ? new Promise<Response>((r) => (release = r))
          : json(page([item('server')])),
    });
    openBrowse();
    fireEvent.click(screen.getByRole('tab', { name: 'MCP' }));
    await screen.findByText('server');
    release(json(page([item('late')])));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('late')).not.toBeInTheDocument();
    expect(screen.getByText('server')).toBeInTheDocument();
  });

  it('offers Install, Open repo or Installed, and renders catalog text as plain text', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    stub({
      list: () =>
        json(
          page([
            item('notes', { summary: '<img src=x onerror=alert(1)>', category: 'Docs', repo: 'o/notes' }),
            item('manual', { installable: false }),
            item('have', { installed: true }),
            item('evil', { installable: false, url: 'javascript:alert(1)' }),
          ]),
        ),
    });
    openBrowse();
    expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByRole('button', { name: 'Install notes' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install manual' })).not.toBeInTheDocument();
    expect(within(screen.getByTestId('browse-have')).getByText('Installed')).toBeInTheDocument();
    expect(within(screen.getByTestId('browse-evil')).queryByRole('button')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open repo of manual' }));
    expect(open).toHaveBeenCalledWith('https://github.com/o/manual', '_blank', 'noopener,noreferrer');
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('shows the whole preview and installs only after confirmation, once', async () => {
    const calls = stub();
    openBrowse();
    await installRow();
    const button = await confirmButton();
    const dialog = screen.getByRole('dialog');
    for (const text of [
      'Repository: o/notes',
      'Commit: abcdef0',
      'Path: skills/notes',
      '/home/u/.skills/notes',
      'Nothing runs by itself',
      '2 files, 1.0 KB',
      'SKILL.md',
      'run.sh',
      'executable',
      'API_KEY',
      'required',
      'secret',
      'Key for the API',
      'Contains a script',
      'Skills are instructions your agents will follow. Install only what you trust.',
    ]) {
      expect(within(dialog).getByText(text)).toBeInTheDocument();
    }
    expect(within(dialog).getByRole('button', { name: 'View source' })).toBeInTheDocument();
    expect(installs(calls)).toHaveLength(0);
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(installs(calls)).toEqual([expect.objectContaining({ body: { previewId: 'p1', confirm: true } })]);
    expect(screen.getByRole('status')).toHaveTextContent('Installed notes.');
    expect(within(screen.getByTestId('browse-notes')).getByText('Installed')).toBeInTheDocument();
  });

  it('lists commands verbatim and says when there are no variables', async () => {
    stub({ preview: () => json({ ...PREVIEW, commands: ['npx -y server --flag'], variables: [] }) });
    openBrowse();
    await installRow();
    expect(await screen.findByText('npx -y server --flag')).toBeInTheDocument();
    expect(screen.getByText('None found')).toBeInTheDocument();
  });

  it('cancels without installing', async () => {
    const calls = stub();
    openBrowse();
    await installRow();
    await confirmButton();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(installs(calls)).toHaveLength(0);
  });

  it('shows why a blocked item cannot be installed', async () => {
    stub({ preview: () => json({ ...PREVIEW, blocked: 'Too many files' }) });
    openBrowse();
    await installRow();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Too many files');
    expect(within(dialog).queryByRole('button', { name: 'Install' })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Open repo' })).toBeInTheDocument();
  });

  it('offers a new preview when the old one expired', async () => {
    const calls = stub({ install: () => json({ error: 'preview expired' }, 410) });
    openBrowse();
    await installRow();
    fireEvent.click(await confirmButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('preview expired');
    fireEvent.click(screen.getByRole('button', { name: 'Preview again' }));
    expect(await confirmButton()).toBeInTheDocument();
    expect(calls.filter((c) => c.path.endsWith('/preview'))).toHaveLength(2);
  });

  it('says when the daemon cannot browse a kind, without retrying', async () => {
    const calls = stub({ list: () => json({ error: 'Not found' }, 404) });
    openBrowse();
    expect(await screen.findByText('This daemon cannot browse skills yet.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'MCP' }));
    expect(await screen.findByText('This daemon cannot browse MCP servers yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(calls.filter((c) => c.path.startsWith('/api/browse/'))).toHaveLength(2);
  });

  it('retries a failed load and shows the empty state', async () => {
    let fail = true;
    stub({ list: () => (fail ? json({ error: 'offline' }, 502) : json(page([]))) });
    openBrowse();
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No skills found.')).toBeInTheDocument();
  });
});
