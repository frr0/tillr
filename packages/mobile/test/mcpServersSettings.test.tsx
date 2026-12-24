import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ManagedMcpConfig } from '@tillr/shared';
import { McpServersSettingsCard } from '../src/components/McpServersSettingsCard';

const CONFIG = { host: 'localhost', port: 7890, token: 'tok' };

const INITIAL: ManagedMcpConfig = {
  common: {
    playwright: { type: 'stdio', command: 'npx', args: ['-y', 'pw'], env: { API_KEY: '********' }, autoAllow: true },
  },
  engines: { claude: { ctx: { type: 'http', url: 'https://x.test/mcp', headers: { Authorization: '********' } } } },
};

function stubFetch(initial: ManagedMcpConfig, putResponse?: (body: ManagedMcpConfig) => Response) {
  const puts: ManagedMcpConfig[] = [];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/api/mcp/servers')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as ManagedMcpConfig;
        puts.push(body);
        return putResponse ? putResponse(body) : new Response(JSON.stringify(body), { status: 200 });
      }
      return new Response(JSON.stringify(initial), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', mock);
  return puts;
}

afterEach(() => vi.unstubAllGlobals());

describe('McpServersSettingsCard', () => {
  it('renders groups from GET and reports the count', async () => {
    stubFetch(INITIAL);
    const onCount = vi.fn();
    render(<McpServersSettingsCard config={CONFIG} onCountChange={onCount} />);
    expect(await screen.findByRole('button', { name: 'Edit playwright' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit ctx' })).toBeInTheDocument();
    expect(screen.getByText('Common (all engines)')).toBeInTheDocument();
    expect(screen.getByText('Claude Code only')).toBeInTheDocument();
    expect(screen.queryByText(/Codex \/ OpenCode: not supported/)).not.toBeInTheDocument();
    expect(onCount).toHaveBeenLastCalledWith(2);
  });

  it('shows the empty state', async () => {
    stubFetch({});
    render(<McpServersSettingsCard config={CONFIG} />);
    expect(await screen.findByText(/No tillr-managed servers/)).toBeInTheDocument();
  });

  it('adds a stdio server and PUTs the full config', async () => {
    const puts = stubFetch(INITIAL);
    render(<McpServersSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: /Add MCP server/ }));
    fireEvent.change(screen.getByLabelText('ID'), { target: { value: 'obsidian' } });
    fireEvent.change(screen.getByLabelText('Scope'), { target: { value: 'agy' } });
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'node' } });
    fireEvent.click(screen.getByRole('button', { name: '+ arg' }));
    fireEvent.change(screen.getByLabelText('Arg 1'), { target: { value: 'srv.js' } });
    expect(screen.getByText(/Antigravity, OpenCode, Codex, and delegated sessions still ask/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].common).toEqual(INITIAL.common);
    expect(puts[0].engines?.claude).toEqual(INITIAL.engines?.claude);
    expect(puts[0].engines?.agy).toEqual({
      obsidian: { type: 'stdio', command: 'node', args: ['srv.js'], autoAllow: true },
    });
    expect(await screen.findByRole('button', { name: 'Edit obsidian' })).toBeInTheDocument();
  });

  it('keeps the masked secret when editing and moves scope', async () => {
    const puts = stubFetch(INITIAL);
    render(<McpServersSettingsCard config={CONFIG} />);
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
    render(<McpServersSettingsCard config={CONFIG} />);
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
    render(<McpServersSettingsCard config={CONFIG} />);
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
    render(<McpServersSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('button', { name: /Add MCP server/ }));
    fireEvent.change(screen.getByLabelText('ID'), { target: { value: 'a__b' } });
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('must not contain');
    expect(screen.getByLabelText('ID')).toHaveValue('a__b');
  });
});
