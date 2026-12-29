import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  ExtensionsCatalog,
  ManagedMcpConfig,
  SharedExtensionEngineState,
  SharedExtensionsResponse,
} from '@tillr/shared';
import { ExtensionsSettingsCard } from '../src/components/ExtensionsSettingsCard';

const CONFIG = { host: 'localhost', port: 7890, token: 'tok' };
const ENGINES = ['claude', 'agy', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native'] as const;

function engines(off: Record<string, string> = {}) {
  return Object.fromEntries(
    ENGINES.map((a) => [a, off[a] ? { active: false, reason: off[a] } : { active: true }]),
  ) as Record<(typeof ENGINES)[number], SharedExtensionEngineState>;
}

function sharedData(mcpOn = true): SharedExtensionsResponse {
  return {
    items: [
      { kind: 'mcp', id: 'context7', name: 'context7', enabled: mcpOn, engines: engines() },
      {
        kind: 'skill',
        id: 'team-lead',
        name: 'team-lead',
        enabled: true,
        engines: engines({ codex: 'codex cannot load it', kimi: 'kimi is not listed' }),
      },
    ],
    browser: { connected: false },
  };
}

const CATALOG: ExtensionsCatalog = {
  agent: 'claude',
  replacesNativeMcps: true,
  mcps: [{ id: 'context7', name: 'context7', enabled: true, shared: true, managed: true, source: 'tillr' }],
  plugins: [{ id: 'clangd-lsp', name: 'clangd-lsp', enabled: true, source: 'plugin' }],
  skills: [
    { id: 'mine', name: 'mine', enabled: false, source: 'native', inactive: true, inactiveReason: 'Broken frontmatter' },
  ],
};

const MCP_CFG: ManagedMcpConfig = { common: { context7: { type: 'stdio', command: 'npx', enabled: false } } };

interface Stub {
  shared?: () => Response | Promise<Response>;
  toggle?: () => Response | Promise<Response>;
  create?: () => Response;
  catalog?: ExtensionsCatalog;
  catalogResponse?: () => Response;
  mcp?: ManagedMcpConfig;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function stub(opts: Stub = {}) {
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      const method = init?.method ?? 'GET';
      calls.push({ path: pathname, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (pathname === '/api/extensions/shared') return opts.shared ? opts.shared() : json(sharedData());
      if (pathname === '/api/extensions/shared/toggle') return opts.toggle ? opts.toggle() : json(sharedData(false));
      if (pathname === '/api/skills') return opts.create ? opts.create() : json(sharedData());
      if (pathname === '/api/extensions/catalog') return opts.catalogResponse ? opts.catalogResponse() : json(opts.catalog ?? CATALOG);
      if (pathname === '/api/mcp/servers') return json(method === 'PUT' ? JSON.parse(String(init?.body)) : (opts.mcp ?? MCP_CFG));
      return json({}, 404);
    }),
  );
  return calls;
}

const openTab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

afterEach(() => vi.unstubAllGlobals());

describe('All tab', () => {
  it('is the initial tab and lists shared items with the Browser status', async () => {
    stub();
    render(<ExtensionsSettingsCard config={CONFIG} />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'All', 'Claude Code', 'Antigravity', 'OpenCode', 'Codex', 'Copilot', 'Kimi', 'Grok', 'Mistral', 'Native',
    ]);
    expect(screen.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');
    const mcp = await screen.findByTestId('shared-mcp-context7');
    expect(within(mcp).getByText('MCP')).toBeInTheDocument();
    expect(within(mcp).getByText('all engines')).toBeInTheDocument();
    const browser = screen.getByTestId('shared-browser');
    expect(within(browser).getByText('Not connected')).toBeInTheDocument();
    expect(within(browser).getByText(/in chats where Browser is turned on, including Chrome side panel chats/)).toBeInTheDocument();
    expect(within(browser).queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByText('codex: codex cannot load it')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'team-lead: not on codex, kimi' }));
    expect(screen.getByText('codex: codex cannot load it')).toBeInTheDocument();
    expect(screen.getByText('kimi: kimi is not listed')).toBeInTheDocument();
  });

  it('moves between tabs with the arrow keys', () => {
    stub();
    render(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.keyDown(screen.getByRole('tab', { name: 'All' }), { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Claude Code' })).toHaveAttribute('aria-selected', 'true');
  });

  it('toggles for every engine and does not call a disabled item unsupported', async () => {
    const data = sharedData(false);
    data.items[0].engines = engines(Object.fromEntries(ENGINES.map((a) => [a, 'disabled'])));
    const calls = stub({ toggle: () => json(data) });
    render(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Disable context7' }));
    expect(await screen.findByRole('switch', { name: 'Enable context7' })).toBeInTheDocument();
    const row = screen.getByTestId('shared-mcp-context7');
    expect(await within(row).findByText('off for all engines')).toBeInTheDocument();
    expect(within(row).queryByText(/not on/)).not.toBeInTheDocument();
    expect(calls.find((c) => c.path === '/api/extensions/shared/toggle')?.body).toEqual({
      kind: 'mcp',
      id: 'context7',
      enabled: false,
    });
  });

  it('reverts a failed toggle and shows the error', async () => {
    stub({ toggle: () => json({ error: 'config is read-only' }, 500) });
    render(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Disable context7' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('config is read-only');
    expect(screen.getByRole('switch', { name: 'Disable context7' })).not.toBeDisabled();
  });

  it('keeps a disabled server disabled when it is edited', async () => {
    const calls = stub();
    render(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit context7' }));
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'node' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
      common: { context7: { type: 'stdio', command: 'node', enabled: false } },
    });
  });

  it('adds an MCP server to the common scope', async () => {
    const calls = stub();
    render(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: '+ Custom MCP' }));
    fireEvent.change(screen.getByLabelText('ID'), { target: { value: 'pw' } });
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'npx' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect((calls.find((c) => c.method === 'PUT')?.body as ManagedMcpConfig).common?.pw).toEqual({
      type: 'stdio',
      command: 'npx',
    });
  });

  it('creates a skill, keeping the text when the daemon refuses it', async () => {
    let fail = true;
    const calls = stub({
      create: () => (fail ? json({ error: 'A skill named "notes" already exists' }, 409) : json(sharedData())),
    });
    render(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(screen.getByRole('button', { name: '+ Custom skill' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'notes' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Writes notes' } });
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Do it.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already exists');
    expect(screen.getByLabelText('Instructions')).toHaveValue('Do it.');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Add skill' })).not.toBeInTheDocument());
    expect(calls.filter((c) => c.path === '/api/skills').at(-1)?.body).toEqual({
      name: 'notes',
      description: 'Writes notes',
      instructions: 'Do it.',
    });
  });

  it('asks to update an older daemon while engine tabs keep working', async () => {
    stub({ shared: () => json({}, 404) });
    render(<ExtensionsSettingsCard config={CONFIG} />);
    expect(await screen.findByText(/Update the daemon/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Custom skill' })).not.toBeInTheDocument();
    openTab('Claude Code');
    expect(await screen.findByText('clangd-lsp')).toBeInTheDocument();
    expect(screen.queryByText(/Update the daemon/)).not.toBeInTheDocument();
  });

  it('ignores a stale answer after switching tabs', async () => {
    let resolve: ((r: Response) => void) | undefined;
    stub({ shared: () => new Promise<Response>((r) => (resolve = r)) });
    render(<ExtensionsSettingsCard config={CONFIG} />);
    await waitFor(() => expect(resolve).toBeDefined());
    openTab('Claude Code');
    expect(await screen.findByText('clangd-lsp')).toBeInTheDocument();
    resolve!(json(sharedData()));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('shared-browser')).not.toBeInTheDocument();
  });
});

describe('forms and failures', () => {
  it('uses the common entry in All, even when an engine overrides it', async () => {
    stub({
      mcp: { common: { context7: { type: 'stdio', command: 'common-cmd' } }, engines: { claude: { context7: { type: 'stdio', command: 'claude-cmd' } } } },
    });
    render(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit context7' }));
    expect(screen.getByLabelText('Command')).toHaveValue('common-cmd');
    expect(screen.getByText(/common server, used by all engines. Overridden on Claude Code/)).toBeInTheDocument();
  });

  it('reveals and focuses an opened form, without smooth scrolling under reduced motion', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    stub();
    render(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit context7' }));
    expect(scroll).toHaveBeenLastCalledWith({ block: 'nearest', behavior: 'auto' });
    expect(screen.getByLabelText('Scope')).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: '+ Custom skill' }));
    expect(screen.getByLabelText('Name')).toHaveFocus();
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it('keeps only one of the two add forms open', async () => {
    stub();
    render(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: '+ Custom MCP' }));
    fireEvent.click(screen.getByRole('button', { name: '+ Custom skill' }));
    expect(screen.getAllByRole('form')).toHaveLength(1);
    expect(screen.getByRole('form', { name: 'Add skill' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '+ Custom MCP' }));
    expect(screen.getAllByRole('form')).toHaveLength(1);
    expect(screen.getByRole('form', { name: 'Add server' })).toBeInTheDocument();
  });

  it('keeps the new state when only the refresh after a toggle fails', async () => {
    let loads = 0;
    stub({ catalogResponse: () => (loads++ === 0 ? json(CATALOG) : json({ error: 'busy' }, 500)) });
    render(<ExtensionsSettingsCard config={CONFIG} />);
    openTab('Claude Code');
    fireEvent.click(await screen.findByRole('switch', { name: 'Disable context7' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be refreshed: busy');
    expect(screen.getByRole('switch', { name: 'Enable context7' })).not.toBeDisabled();
  });

  it('never says an active engine has no reason', async () => {
    const data = sharedData(false);
    data.items[0].engines = engines(Object.fromEntries(ENGINES.filter((a) => a !== 'codex').map((a) => [a, 'Turned off.'])));
    stub({ shared: () => json(data) });
    render(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: 'context7: still on codex' }));
    expect(screen.getByText('codex')).toBeInTheDocument();
    expect(screen.queryByText(/no reason given/)).not.toBeInTheDocument();
  });
});

describe('engine tabs', () => {
  it('shows shared items first, then engine-only ones, with reasons and the replacement note', async () => {
    stub();
    render(<ExtensionsSettingsCard config={CONFIG} />);
    openTab('Claude Code');
    const shared = await screen.findByRole('region', { name: 'Shared' });
    const own = screen.getByRole('region', { name: 'Claude only' });
    expect(shared.compareDocumentPosition(own) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(shared).getByText('context7')).toBeInTheDocument();
    expect(within(shared).getByText(/applies to every engine/)).toBeInTheDocument();
    expect(within(own).getByText('clangd-lsp')).toBeInTheDocument();
    expect(within(own).getByText('Broken frontmatter')).toBeInTheDocument();
    expect(screen.queryByText('native')).not.toBeInTheDocument();
    expect(screen.getByText(/including the claude\.ai connectors/)).toBeInTheDocument();
    openTab('Codex');
    await screen.findByRole('region', { name: 'Codex only' });
    expect(screen.queryByText(/including the claude\.ai connectors/)).not.toBeInTheDocument();
  });

  it('uses the shared endpoint for shared items and the engine one for the rest', async () => {
    const calls = stub();
    render(<ExtensionsSettingsCard config={CONFIG} />);
    openTab('Claude Code');
    fireEvent.click(await screen.findByRole('switch', { name: 'Disable context7' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Disable context7' })).not.toBeDisabled());
    expect(calls.find((c) => c.path === '/api/extensions/shared/toggle')?.body).toEqual({
      kind: 'mcp',
      id: 'context7',
      enabled: false,
    });
    fireEvent.click(screen.getByRole('switch', { name: 'Disable clangd-lsp' }));
    await waitFor(() =>
      expect(calls.find((c) => c.path === '/api/extensions/toggle')?.body).toEqual({
        agent: 'claude',
        kind: 'plugin',
        id: 'clangd-lsp',
        enabled: false,
      }),
    );
  });
});
