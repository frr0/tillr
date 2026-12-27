import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ back: [] as Array<() => void>, minimize: vi.fn(async () => {}) }));

vi.mock('@capacitor/app', () => ({
  App: {
    getState: vi.fn(async () => ({ isActive: true })),
    addListener: vi.fn(async (event: string, cb: () => void) => {
      if (event === 'backButton') mocks.back.push(cb);
      return { remove: vi.fn(async () => {}) };
    }),
    minimizeApp: mocks.minimize,
  },
}));

vi.mock('../src/store/connectionStore', () => ({
  loadConnectionConfig: vi.fn(async () => ({ host: '127.0.0.1', port: 7331, token: 'secret' })),
  saveConnectionConfig: vi.fn(async () => {}),
}));

vi.mock('../src/api/client', () => {
  const results: Record<string, unknown> = {
    listConversations: [],
    listProjects: [],
    getSharedExtensions: { items: [], browser: { connected: false } },
    getMcpServers: {},
    browseExtensions: { source: { name: 'Catalog', url: '' }, items: [], total: 0 },
    listSchedules: [],
  };
  const client = new Proxy(
    {},
    {
      get: (_t, name: string) => {
        if (name === 'then') return undefined;
        if (name.startsWith('connect')) return () => ({ close: () => {} });
        return async () => results[name] ?? {};
      },
    },
  );
  return { TillrClient: vi.fn(() => client) };
});

vi.mock('../src/screens/NewChatPage', () => ({ NewChatPage: () => null }));

vi.mock('../src/components/ChatsDrawer', () => ({
  ChatsDrawer: ({ onOpenSettings }: { onOpenSettings: (section: 'extensions') => void }) => (
    <button type="button" onClick={() => onOpenSettings('extensions')}>
      open extensions
    </button>
  ),
}));

import { App } from '../src/App';

const ACTION = 'Install skills & MCP servers';

describe('Android back in the extensions catalog', () => {
  it('closes the catalog before leaving Settings', async () => {
    render(<App />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'open extensions' }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: /^Extensions/ }));
    fireEvent.click(await screen.findByRole('button', { name: ACTION }));
    expect(screen.getByRole('heading', { name: ACTION })).toBeInTheDocument();

    act(() => mocks.back.at(-1)!());
    expect(screen.queryByRole('heading', { name: ACTION })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: ACTION })).toBeInTheDocument();

    act(() => mocks.back.at(-1)!());
    expect(screen.queryByRole('button', { name: ACTION })).not.toBeInTheDocument();
    expect(mocks.minimize).not.toHaveBeenCalled();
  });
});
