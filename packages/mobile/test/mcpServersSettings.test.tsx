import type { ReactElement } from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ExtensionItem, ManagedMcpConfig } from '@tillr/shared';
import { ExtensionsSettingsCard } from '../src/components/ExtensionsSettingsCard';

const CONFIG = { host: 'localhost', port: 7890, token: 'tok' };

const INITIAL: ManagedMcpConfig = {
  common: {
    playwright: { type: 'stdio', command: 'npx', args: ['-y', 'pw'], env: { API_KEY: '********' }, autoAllow: true },
  },
  engines: { claude: { ctx: { type: 'http', url: 'https://x.test/mcp', headers: { Authorization: '********' } } } },
};

function managedItems(cfg: ManagedMcpConfig): ExtensionItem[] {
  const merged = { ...(cfg.common ?? {}), ...(cfg.engines?.claude ?? {}) };
  // Like the daemon: common servers are shared rows, engine-only ones have no toggle.
  return Object.keys(merged).map((id) => ({
    id,
    name: id,
    enabled: true,
    managed: true,
    source: 'tillr' as const,
    origin: 'tillr',
    ...(cfg.common?.[id] ? { shared: true } : { toggleable: false }),
  }));
}

function stubFetch(initial: ManagedMcpConfig, putResponse?: (body: ManagedMcpConfig) => Response) {
  const puts: ManagedMcpConfig[] = [];
  let current = initial;
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/extensions/catalog')) {
      return new Response(
        JSON.stringify({ agent: 'claude', mcps: managedItems(current), plugins: [], skills: [] }),
        { status: 200 },
      );
    }
    if (url.endsWith('/api/mcp/servers')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as ManagedMcpConfig;
        puts.push(body);
        const res = putResponse ? putResponse(body) : new Response(JSON.stringify(body), { status: 200 });
        if (res.ok) current = body;
        return res;
      }
      return new Response(JSON.stringify(current), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', mock);
  return puts;
}

afterEach(() => vi.unstubAllGlobals());

/** The initial tab is All: these tests exercise an engine tab. */
function renderClaude(ui: ReactElement) {
  render(ui);
  fireEvent.click(screen.getByRole('tab', { name: 'Claude Code' }));
}

describe('managed MCP servers in the unified Extensions list', () => {
  it('renders each managed server once, in the unified list, and reports the count', async () => {
    stubFetch(INITIAL);
    const onCount = vi.fn();
    renderClaude(<ExtensionsSettingsCard config={CONFIG} onCountChange={onCount} />);
    expect(await screen.findByRole('button', { name: 'Edit playwright' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit ctx' })).toBeInTheDocument();
    expect(screen.getAllByText('playwright')).toHaveLength(1);
    expect(screen.getAllByText('ctx')).toHaveLength(1);
    // One list for the shared server, one for the engine-only one.
    expect(screen.getAllByRole('list')).toHaveLength(2);
    expect(screen.queryByText('Claude Code only')).not.toBeInTheDocument();
    expect(onCount).toHaveBeenLastCalledWith(2);
  });

  it('opens the edit form prefilled from the row', async () => {
    stubFetch(INITIAL);
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit playwright' }));
    expect(screen.getByRole('form', { name: 'Edit server' })).toBeInTheDocument();
    expect(screen.getByLabelText('ID')).toHaveValue('playwright');
    expect(screen.getByLabelText('Command')).toHaveValue('npx');
    expect(screen.getByLabelText('Arg 2')).toHaveValue('pw');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit playwright' })).toBeInTheDocument();
  });

  it('shows the empty state', async () => {
    stubFetch({});
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    expect(await screen.findByRole('button', { name: /Add MCP server/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Edit / })).not.toBeInTheDocument();
  });

  it('adds a stdio server and PUTs the full config', async () => {
    const puts = stubFetch(INITIAL);
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: /Add MCP server/ }));
    fireEvent.change(screen.getByLabelText('ID'), { target: { value: 'obsidian' } });
    fireEvent.change(screen.getByLabelText('Scope'), { target: { value: 'agy' } });
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'node' } });
    fireEvent.click(screen.getByRole('button', { name: '+ arg' }));
    fireEvent.change(screen.getByLabelText('Arg 1'), { target: { value: 'srv.js' } });
    expect(screen.getByText(/Antigravity, OpenCode, Codex, and delegated sessions still ask/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-allow tools' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].common).toEqual(INITIAL.common);
    expect(puts[0].engines?.claude).toEqual(INITIAL.engines?.claude);
    expect(puts[0].engines?.agy).toEqual({
      obsidian: { type: 'stdio', command: 'node', args: ['srv.js'], autoAllow: true },
    });
    // Saved under Antigravity, so it is not in this Claude Code catalog; the form closes.
    expect(await screen.findByRole('button', { name: /Add MCP server/ })).toBeInTheDocument();
    expect(screen.queryByRole('form')).not.toBeInTheDocument();
  });

  it('keeps the masked secret when editing and moves scope', async () => {
    const puts = stubFetch(INITIAL);
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit playwright' }));
    expect(screen.getByLabelText('ID')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Env value 1')).toHaveAttribute('type', 'password');
    fireEvent.change(screen.getByLabelText('Scope'), { target: { value: 'claude' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].common).toBeUndefined();
    expect(puts[0].engines?.claude?.playwright).toEqual(INITIAL.common?.playwright);
  });

  it('replaces the mask on first edit and restores it when left empty', async () => {
    const puts = stubFetch(INITIAL);
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit playwright' }));
    const input = screen.getByLabelText('Env value 1') as HTMLInputElement;
    fireEvent.focus(input);
    expect(input.value).toBe('');
    fireEvent.blur(input);
    expect(input.value).toBe('********');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.blur(input);
    expect(input.value).toBe('abc');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].common?.playwright).toMatchObject({ env: { API_KEY: 'abc' } });
  });

  it('deletes after confirmation', async () => {
    const puts = stubFetch(INITIAL);
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit ctx' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(puts).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].engines).toBeUndefined();
    expect(puts[0].common?.playwright).toBeDefined();
  });

  it('shows the daemon error inline', async () => {
    stubFetch(
      INITIAL,
      () => new Response(JSON.stringify({ error: 'server id "a__b" must not contain "__"' }), { status: 400 }),
    );
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: /Add MCP server/ }));
    fireEvent.change(screen.getByLabelText('ID'), { target: { value: 'a__b' } });
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('must not contain');
    expect(screen.getByLabelText('ID')).toHaveValue('a__b');
  });

  it('prefers the engine override over the common entry when editing a shared id', async () => {
    stubFetch({
      common: { dup: { type: 'stdio', command: 'common-cmd' } },
      engines: { claude: { dup: { type: 'stdio', command: 'claude-cmd' } } },
    });
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit dup' }));
    expect(screen.getByLabelText('Command')).toHaveValue('claude-cmd');
    expect(screen.getByLabelText('Scope')).toHaveValue('claude');
    expect(screen.getByText(/Editing the Claude Code override/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'All' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Code' }));
    expect(await screen.findByTestId('ext-mcp-dup')).toBeInTheDocument();
  });

  it('labels engine-only managed servers once, without repeating tillr', async () => {
    stubFetch(INITIAL);
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    await screen.findByRole('button', { name: 'Edit ctx' });
    const own = screen.getByTestId('ext-mcp-ctx');
    await waitFor(() => expect(within(own).getByText('tillr-managed · Claude only')).toBeInTheDocument());
    expect(within(own).queryByText('tillr')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('ext-mcp-playwright')).getByText('tillr-managed')).toBeInTheDocument();
  });

  it('switches directly from editing one server to another', async () => {
    stubFetch(INITIAL);
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit playwright' }));
    expect(screen.getByLabelText('ID')).toHaveValue('playwright');
    fireEvent.click(screen.getByRole('button', { name: 'Edit ctx' }));
    expect(screen.getAllByRole('form')).toHaveLength(1);
    expect(screen.getByLabelText('ID')).toHaveValue('ctx');
    expect(screen.queryByLabelText('Command')).not.toBeInTheDocument();
    expect(screen.getByLabelText('URL')).toHaveValue('https://x.test/mcp');
  });

  it('hides Edit on managed rows while the managed config is unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/extensions/catalog')) {
          return new Response(
            JSON.stringify({ agent: 'claude', mcps: managedItems(INITIAL), plugins: [], skills: [] }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
      }),
    );
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    expect(await screen.findByTestId('ext-mcp-playwright')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Edit / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add MCP server/ })).not.toBeInTheDocument();
  });

  it('lists managed servers from the config on old daemons (404 catalog), scope-qualified', async () => {
    const cfg: ManagedMcpConfig = {
      common: { dup: { type: 'stdio', command: 'a' } },
      engines: { claude: { dup: { type: 'stdio', command: 'b' } } },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/api/mcp/servers')) {
          return new Response(JSON.stringify(cfg), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }),
    );
    const onCount = vi.fn();
    renderClaude(<ExtensionsSettingsCard config={CONFIG} onCountChange={onCount} />);
    // Rows and the count both depend on the async 404 fallback; wait for each instead of racing it.
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Edit dup' })).toHaveLength(2), { timeout: 5000 });
    expect(screen.getByTestId('ext-mcp-common:dup')).toBeInTheDocument();
    expect(screen.getByTestId('ext-mcp-claude:dup')).toBeInTheDocument();
    await waitFor(() => expect(onCount).toHaveBeenLastCalledWith(2), { timeout: 5000 });
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit dup' })[1]);
    expect(screen.getByLabelText('Command')).toHaveValue('b');
    expect(screen.getByLabelText('Scope')).toHaveValue('claude');
  });
});
