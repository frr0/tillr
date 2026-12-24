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
    render(<ExtensionsSettingsCard config={CONFIG} onCountChange={onCount} />);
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
    render(<ExtensionsSettingsCard config={CONFIG} />);
    expect(await screen.findByText(/No tillr-managed servers/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Engine')).not.toBeInTheDocument();
  });
});
