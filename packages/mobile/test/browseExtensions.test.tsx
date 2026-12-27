import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within, act } from '@testing-library/react';
import type { BrowseItem, BrowsePreview, BrowseResponse } from '@tillr/shared';
import { BrowseInstallSheet } from '../src/components/BrowseInstallSheet';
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
  fireEvent.click(screen.getByRole('button', { name: ACTION }));
}

const ACTION = 'Install skills & MCP servers';
const back = () => fireEvent.click(screen.getByRole('button', { name: 'Extensions' }));

const installRow = async () => fireEvent.click(await screen.findByRole('button', { name: 'Install notes' }));
const confirmButton = async () => within(await screen.findByRole('dialog')).findByRole('button', { name: 'Install' });
const installs = <T extends { path: string }>(calls: T[]) => calls.filter((c) => c.path.endsWith('/install'));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Extensions catalog', () => {
  it('opens on Skills without the add buttons', async () => {
    stub();
    openBrowse();
    expect(screen.getByRole('tab', { name: 'Skills' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('notes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Awesome Skills' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Custom skill' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Custom MCP' })).not.toBeInTheDocument();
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
    expect(screen.getByRole('status')).toHaveTextContent('Installed notes. Available in new chats.');
    expect(within(screen.getByTestId('browse-notes')).getByText('Installed')).toBeInTheDocument();
  });

  it('reloads the open list when an install finishes after leaving the catalog', async () => {
    let release: (r: Response) => void = () => {};
    const calls = stub({ install: () => new Promise<Response>((r) => (release = r)) });
    openBrowse();
    fireEvent.click(screen.getByRole('tab', { name: 'MCP' }));
    await installRow();
    fireEvent.click(await confirmButton());
    back();
    const loads = (path: string) => calls.filter((c) => c.path === path).length;
    await waitFor(() => expect(loads('/api/extensions/shared')).toBe(2));
    expect(loads('/api/mcp/servers')).toBe(1);
    release(json({ items: [], browser: { connected: false } }));
    await waitFor(() => expect(loads('/api/extensions/shared')).toBe(3));
    // A later save must start from the config that includes the new server.
    expect(loads('/api/mcp/servers')).toBe(2);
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

  it('edits MCP variables with default prefill, required gating, secret toggle, choices, and read-only vars', async () => {
    const mcpPreview: BrowsePreview = {
      previewId: 'm1',
      kind: 'mcp',
      name: 'docs',
      source: { url: 'https://github.com/o/docs' },
      commands: ['npx -y docs-mcp'],
      files: [],
      warnings: [],
      variables: [
        { name: 'API_KEY', editable: true, required: true, secret: true, description: 'Secret token' },
        { name: 'REGION', editable: true, required: true, choices: ['us', 'eu'], description: 'Target region' },
        { name: 'MODE', editable: true, default: 'read', choices: ['read', 'write'] },
        { name: 'NOTES', editable: true, description: 'Optional notes' },
        { name: 'FIXED_ENV', editable: false, default: 'production', description: 'Publisher value' },
      ],
    };
    const calls = stub({
      list: () => json(page([item('docs')])),
      preview: () => json(mcpPreview),
    });
    openBrowse();
    fireEvent.click(screen.getByRole('tab', { name: 'MCP' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install docs' }));
    const dialog = await screen.findByRole('dialog');
    const installBtn = within(dialog).getByRole('button', { name: 'Install' });

    // Non-editable variable is read-only with its default value.
    expect(within(dialog).getByText('FIXED_ENV')).toBeInTheDocument();
    expect(within(dialog).getByText('production')).toBeInTheDocument();
    expect(within(dialog).getByText('Publisher value')).toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/FIXED_ENV/)).not.toBeInTheDocument();

    // Required editable variables without defaults disable Install and show a hint.
    expect(installBtn).toBeDisabled();
    expect(within(dialog).getByText('Fill required: API_KEY, REGION')).toBeInTheDocument();

    // Secret input starts masked and supports show/hide toggle.
    const apiKeyInput = within(dialog).getByLabelText(/^API_KEY/);
    expect(apiKeyInput).toHaveAttribute('type', 'password');
    const toggleSecret = within(dialog).getByRole('button', { name: 'Show API_KEY' });
    fireEvent.click(toggleSecret);
    expect(apiKeyInput).toHaveAttribute('type', 'text');
    expect(within(dialog).getByRole('button', { name: 'Hide API_KEY' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hide API_KEY' }));
    expect(apiKeyInput).toHaveAttribute('type', 'password');

    // Choice default is prefilled.
    const modeSelect = within(dialog).getByLabelText(/MODE/);
    expect(modeSelect).toHaveValue('read');

    // Fill only API_KEY: REGION still gates Install.
    fireEvent.change(apiKeyInput, { target: { value: 'sk-123' } });
    expect(installBtn).toBeDisabled();
    expect(within(dialog).getByText('Fill required: REGION')).toBeInTheDocument();

    // Select required REGION: Install becomes enabled.
    fireEvent.change(within(dialog).getByLabelText(/REGION/), { target: { value: 'eu' } });
    expect(installBtn).toBeEnabled();
    expect(within(dialog).queryByText(/Fill required:/)).not.toBeInTheDocument();

    // Empty optional NOTES and read-only FIXED_ENV must not be sent.
    fireEvent.click(installBtn);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(installs(calls)).toEqual([
      expect.objectContaining({
        body: { previewId: 'm1', confirm: true, values: { API_KEY: 'sk-123', REGION: 'eu', MODE: 'read' } },
      }),
    ]);
  });

  it('omits values when editable variables are all empty and resets drafts on a new preview', async () => {
    let previewCount = 0;
    const calls = stub({
      list: () => json(page([item('docs')])),
      preview: () => {
        previewCount += 1;
        return json({
          previewId: `m${previewCount}`,
          kind: 'mcp',
          name: 'docs',
          source: { url: 'https://github.com/o/docs' },
          commands: ['npx -y docs-mcp'],
          files: [],
          warnings: [],
          variables: [
            { name: 'OPT_HOST', editable: true, default: previewCount === 1 ? 'first.local' : '' },
            { name: 'OPT_MODE', editable: true, choices: ['fast', 'safe'] },
          ],
        } satisfies BrowsePreview);
      },
      install: () =>
        previewCount === 1
          ? json({ error: 'preview expired' }, 410)
          : json({ items: [], browser: { connected: false } }),
    });
    openBrowse();
    fireEvent.click(screen.getByRole('tab', { name: 'MCP' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install docs' }));
    let dialog = await screen.findByRole('dialog');

    const hostInput = within(dialog).getByLabelText(/OPT_HOST/);
    expect(hostInput).toHaveValue('first.local');
    fireEvent.change(hostInput, { target: { value: 'custom.local' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Install' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('preview expired');

    // Retry preview: values reset to the new preview's defaults (empty).
    fireEvent.click(screen.getByRole('button', { name: 'Preview again' }));
    dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByLabelText(/OPT_HOST/)).toHaveValue('');
    expect(within(dialog).getByLabelText(/OPT_MODE/)).toHaveValue('');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Install' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const sent = installs(calls).map((c) => c.body);
    expect(sent).toEqual([
      { previewId: 'm1', confirm: true, values: { OPT_HOST: 'custom.local' } },
      { previewId: 'm2', confirm: true },
    ]);
  });

  it('ignores choice defaults outside choices, deduplicates options, filters empty duplicate, and caps input length', async () => {
    const mcpPreview: BrowsePreview = {
      previewId: 'm-choices',
      kind: 'mcp',
      name: 'docs',
      source: { url: 'https://github.com/o/docs' },
      commands: [],
      files: [],
      warnings: [],
      variables: [
        { name: 'REGION', editable: true, required: true, default: 'ap', choices: ['us', 'us', 'eu', ''] },
        { name: 'TOKEN', editable: true, secret: true },
      ],
    };
    const calls = stub({
      list: () => json(page([item('docs')])),
      preview: () => json(mcpPreview),
    });
    openBrowse();
    fireEvent.click(screen.getByRole('tab', { name: 'MCP' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install docs' }));
    const dialog = await screen.findByRole('dialog');

    const select = within(dialog).getByLabelText(/^REGION/) as HTMLSelectElement;
    expect(select).toHaveValue('');
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'us', 'eu']);
    expect(within(dialog).getByRole('button', { name: 'Install' })).toBeDisabled();
    expect(within(dialog).getByText('Fill required: REGION')).toBeInTheDocument();

    const tokenInput = within(dialog).getByLabelText(/^TOKEN/);
    expect(tokenInput).toHaveAttribute('maxLength', '4096');

    fireEvent.change(select, { target: { value: 'eu' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Install' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(installs(calls).map((c) => c.body)).toEqual([
      { previewId: 'm-choices', confirm: true, values: { REGION: 'eu' } },
    ]);
  });

  it('keeps preview and typed drafts on HTTP 400 validation errors, but drops them on 409/410', async () => {
    let attempt = 0;
    const calls = stub({
      list: () => json(page([item('docs')])),
      preview: () =>
        json({
          previewId: 'm-val',
          kind: 'mcp',
          name: 'docs',
          source: { url: 'https://github.com/o/docs' },
          commands: [],
          files: [],
          warnings: [],
          variables: [{ name: 'API_KEY', editable: true, required: true, secret: true }],
        } satisfies BrowsePreview),
      install: () => {
        attempt += 1;
        if (attempt === 1) return json({ error: 'Invalid value for API_KEY' }, 400);
        if (attempt === 2) return json({ error: 'Already exists' }, 409);
        return json({ items: [], browser: { connected: false } });
      },
    });
    openBrowse();
    fireEvent.click(screen.getByRole('tab', { name: 'MCP' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install docs' }));
    const dialog = await screen.findByRole('dialog');

    const input = within(dialog).getByLabelText(/^API_KEY/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Show API_KEY' }));
    fireEvent.change(input, { target: { value: 'bad-val' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Install' }));

    // 400 keeps the preview, draft value, revealed state, and Install button; hides Preview again.
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Invalid value for API_KEY');
    expect(within(dialog).getByLabelText(/^API_KEY/)).toHaveValue('bad-val');
    expect(within(dialog).getByLabelText(/^API_KEY/)).toHaveAttribute('type', 'text');
    expect(within(dialog).getByRole('button', { name: 'Install' })).toBeEnabled();
    expect(within(dialog).queryByRole('button', { name: 'Preview again' })).not.toBeInTheDocument();

    // Retrying with a fixed value hits 409 (terminal): drops preview and offers Preview again.
    fireEvent.change(within(dialog).getByLabelText(/^API_KEY/), { target: { value: 'good-val' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Install' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Already exists');
    expect(within(dialog).queryByLabelText(/^API_KEY/)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Install' })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Preview again' })).toBeInTheDocument();

    expect(installs(calls).map((c) => c.body)).toEqual([
      { previewId: 'm-val', confirm: true, values: { API_KEY: 'bad-val' } },
      { previewId: 'm-val', confirm: true, values: { API_KEY: 'good-val' } },
    ]);
  });

  it('resets values and secret reveal synchronously when preview prop changes', () => {
    const first: BrowsePreview = {
      previewId: 'p1',
      kind: 'mcp',
      name: 'first',
      source: { url: 'https://github.com/o/first' },
      commands: [],
      files: [],
      warnings: [],
      variables: [{ name: 'API_KEY', editable: true, secret: true, default: 'old' }],
    };
    const second: BrowsePreview = {
      ...first,
      previewId: 'p2',
      name: 'second',
      variables: [{ name: 'API_KEY', editable: true, secret: true, default: 'new' }],
    };
    const { rerender } = render(
      <BrowseInstallSheet
        kind="mcp"
        itemUrl={first.source.url}
        preview={first}
        previewing={false}
        installing={false}
        onCancel={() => {}}
        onInstall={() => {}}
        onRetry={() => {}}
      />,
    );
    const input = screen.getByLabelText(/^API_KEY/);
    fireEvent.change(input, { target: { value: 'typed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show API_KEY' }));
    expect(input).toHaveValue('typed');
    expect(input).toHaveAttribute('type', 'text');

    rerender(
      <BrowseInstallSheet
        kind="mcp"
        itemUrl={second.source.url}
        preview={second}
        previewing={false}
        installing={false}
        onCancel={() => {}}
        onInstall={() => {}}
        onRetry={() => {}}
      />,
    );
    const nextInput = screen.getByLabelText(/^API_KEY/);
    expect(nextInput).toHaveValue('new');
    expect(nextInput).toHaveAttribute('type', 'password');
  });
});

describe('Extensions install action', () => {
  const tabNames = () => screen.getAllByRole('tab').map((t) => t.textContent);

  it('sits outside the tab row in All and in every engine view', () => {
    stub();
    render(<ExtensionsSettingsCard config={CONFIG} />);
    expect(tabNames()).not.toContain('Browse');
    const tablist = screen.getByRole('tablist', { name: 'Extensions scope' });
    for (const tab of screen.getAllByRole('tab')) {
      fireEvent.click(tab);
      const action = screen.getByRole('button', { name: ACTION });
      expect(tablist).not.toContainElement(action);
      expect(action).not.toHaveAttribute('role', 'tab');
      expect(action).toHaveClass('min-h-11');
    }
  });

  it.each(['All', 'Claude Code', 'Codex'])('returns from the catalog to %s', async (name) => {
    stub();
    render(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(screen.getByRole('tab', { name }));
    fireEvent.click(screen.getByRole('button', { name: ACTION }));
    expect(screen.getByRole('heading', { name: ACTION })).toBeInTheDocument();
    expect(screen.queryByRole('tablist', { name: 'Extensions scope' })).not.toBeInTheDocument();
    const backButton = screen.getByRole('button', { name: 'Extensions' });
    expect(backButton).toHaveFocus();
    expect(backButton).toHaveClass('min-h-11');
    back();
    expect(screen.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: ACTION })).toHaveFocus();
  });

  it('fetches fresh lists after an install', async () => {
    const calls = stub();
    const loads = () => calls.filter((c) => c.path === '/api/extensions/shared').length;
    render(<ExtensionsSettingsCard config={CONFIG} />);
    await waitFor(() => expect(loads()).toBe(1));
    fireEvent.click(screen.getByRole('button', { name: ACTION }));
    await installRow();
    fireEvent.click(await confirmButton());
    expect(await screen.findByRole('status')).toHaveTextContent('Installed notes');
    expect(loads()).toBe(1);
    back();
    await waitFor(() => expect(loads()).toBe(2));
  });

  it('closes the preview first and then the catalog on hardware back', async () => {
    stub();
    let handler: (() => boolean) | null = null;
    render(<ExtensionsSettingsCard config={CONFIG} onBackHandlerChange={(h) => (handler = h)} />);
    expect(handler).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: ACTION }));
    await installRow();
    await screen.findByRole('dialog');
    act(() => void expect(handler!()).toBe(true));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: ACTION })).toBeInTheDocument();
    act(() => void expect(handler!()).toBe(true));
    expect(screen.queryByRole('heading', { name: ACTION })).not.toBeInTheDocument();
    expect(handler).toBeNull();
  });
});
