import type { ReactElement } from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ExtensionsCatalog } from '@tillr/shared';
import { ExtensionsSettingsCard } from '../src/components/ExtensionsSettingsCard';

const CONFIG = { host: 'localhost', port: 7890, token: 'tok' };

function catalog(skillOn: boolean): ExtensionsCatalog {
  return {
    agent: 'claude',
    mcps: [
      { id: 'obsidian', name: 'obsidian', enabled: true, source: 'native', origin: '~/.claude.json', toggleable: true },
      { id: 'tx', name: 'tillr-x', enabled: true, source: 'tillr', managed: true, toggleable: false },
      {
        id: 'old',
        name: 'old-native',
        enabled: false,
        source: 'native',
        inactive: true,
        inactiveReason: 'Replaced by tillr-managed MCPs',
        toggleable: false,
      },
    ],
    plugins: [],
    skills: [{ id: 'team-lead', name: 'team-lead', enabled: skillOn, source: 'native', origin: '~/.claude/skills', toggleable: true }],
  };
}

afterEach(() => vi.unstubAllGlobals());

/** The initial tab is All: these tests exercise an engine tab. */
function renderClaude(ui: ReactElement) {
  render(ui);
  fireEvent.click(screen.getByRole('tab', { name: 'Claude Code' }));
}

describe('ExtensionsSettingsCard', () => {
  it('lists catalog items, toggles a skill and refetches', async () => {
    let on = true;
    const toggles: unknown[] = [];
    const onCount = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/extensions/catalog')) return new Response(JSON.stringify(catalog(on)), { status: 200 });
        if (url.endsWith('/api/extensions/toggle')) {
          toggles.push(JSON.parse(String(init?.body)));
          on = false;
          return new Response(JSON.stringify(catalog(on)), { status: 200 });
        }
        if (url.endsWith('/api/mcp/servers')) return new Response('{}', { status: 200 });
        return new Response('{}', { status: 404 });
      }),
    );
    renderClaude(<ExtensionsSettingsCard config={CONFIG} onCountChange={onCount} />);
    expect(await screen.findByText('obsidian')).toBeInTheDocument();
    expect(screen.getByText('Replaced by tillr-managed MCPs')).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: /old-native/ })).not.toBeInTheDocument();
    expect(onCount).toHaveBeenLastCalledWith(4);
    fireEvent.click(screen.getByRole('switch', { name: 'Disable team-lead' }));
    await waitFor(() => expect(toggles).toEqual([{ agent: 'claude', kind: 'skill', id: 'team-lead', enabled: false }]));
    expect(await screen.findByRole('switch', { name: 'Enable team-lead' })).toBeInTheDocument();
  });

  it('falls back to the managed MCP card when the catalog 404s', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).endsWith('/api/mcp/servers')
          ? new Response('{}', { status: 200 })
          : new Response('{}', { status: 404 }),
      ),
    );
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    expect(await screen.findByText(/No tillr-managed servers/)).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Claude Code' })).toHaveAttribute('aria-selected', 'true');
  });

  it('shows non-404 catalog errors without hiding the tabs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).includes('/api/extensions/catalog')
          ? new Response(JSON.stringify({ error: 'boom' }), { status: 500 })
          : new Response('{}', { status: 200 }),
      ),
    );
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Claude Code' })).toBeInTheDocument();
  });

  it('shows description alongside origin', async () => {
    const c = catalog(true);
    c.skills![0].summary = 'Plans work';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).includes('/api/extensions/catalog')
          ? new Response(JSON.stringify(c), { status: 200 })
          : new Response('{}', { status: 200 }),
      ),
    );
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    expect(await screen.findByText('Plans work')).toBeInTheDocument();
    expect(screen.getByText('~/.claude/skills')).toBeInTheDocument();
  });

  it('clears the catalog on engine switch and ignores stale responses and toggles', async () => {
    let resolveClaude: ((r: Response) => void) | undefined;
    const toggles: unknown[] = [];
    let servedFirst = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/extensions/catalog')) {
          if (url.includes('agent=agy')) {
            return new Response(
              JSON.stringify({ agent: 'agy', mcps: [], plugins: [], skills: [{ id: 'g', name: 'gskill', enabled: true }] }),
              { status: 200 },
            );
          }
          if (resolveClaude === undefined && toggles.length === 0 && !servedFirst) {
            servedFirst = true;
            return new Response(JSON.stringify(catalog(true)), { status: 200 });
          }
          return new Promise<Response>((r) => {
            resolveClaude = r;
          });
        }
        if (url.endsWith('/api/extensions/toggle')) {
          toggles.push(JSON.parse(String(init?.body)));
          return new Response('{}', { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }),
    );
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Disable team-lead' }));
    await waitFor(() => expect(toggles).toHaveLength(1));
    expect(toggles[0]).toMatchObject({ agent: 'claude' });
    fireEvent.click(screen.getByRole('tab', { name: 'Antigravity' }));
    expect(screen.queryByText('team-lead')).not.toBeInTheDocument();
    expect(await screen.findByText('gskill')).toBeInTheDocument();
    await waitFor(() => expect(resolveClaude).toBeDefined());
    resolveClaude!(new Response(JSON.stringify(catalog(false)), { status: 200 }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('gskill')).toBeInTheDocument();
    expect(screen.queryByText('team-lead')).not.toBeInTheDocument();
  });

  it('disables toggles while a toggle is in flight', async () => {
    let release: (() => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/extensions/catalog')) return new Response(JSON.stringify(catalog(true)), { status: 200 });
        if (url.endsWith('/api/extensions/toggle')) {
          await new Promise<void>((r) => {
            release = r;
          });
          return new Response('{}', { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }),
    );
    renderClaude(<ExtensionsSettingsCard config={CONFIG} />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Disable team-lead' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Disable team-lead' })).toBeDisabled());
    release!();
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Disable team-lead' })).not.toBeDisabled());
  });
});
