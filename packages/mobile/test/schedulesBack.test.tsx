import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  back: [] as Array<() => void>,
  minimize: vi.fn(async () => {}),
  job: {
    id: 'job-1',
    name: 'Nightly',
    trigger: { kind: 'interval', everyMs: 3_600_000 },
    action: { kind: 'shell', cwd: '/x', command: 'ls' },
    missedPolicy: 'skip',
    status: 'scheduled',
    createdAt: '2026-12-27T08:00:00Z',
    updatedAt: '2026-12-27T08:00:00Z',
    runCount: 0,
  },
}));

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
    listSchedules: { jobs: [mocks.job] },
    getScheduleRuns: { runs: [] },
  };
  const client = new Proxy(
    {},
    {
      get: (_t, name: string) => {
        if (name === 'then') return undefined;
        if (name === 'connectSchedulesStream') {
          return (handlers: { onEvent: (ev: unknown) => void }) => {
            queueMicrotask(() => handlers.onEvent({ type: 'snapshot', jobs: [mocks.job] }));
            return { close: () => {} };
          };
        }
        if (name.startsWith('connect')) return () => ({ close: () => {} });
        return async () => results[name] ?? {};
      },
    },
  );
  return { TillrClient: vi.fn(() => client) };
});

vi.mock('../src/screens/NewChatPage', () => ({ NewChatPage: () => <p>home</p> }));

vi.mock('../src/components/ChatsDrawer', () => ({
  ChatsDrawer: ({
    onOpenSchedules,
    onCreateSchedule,
  }: {
    onOpenSchedules: () => void;
    onCreateSchedule: () => void;
  }) => (
    <>
      <button type="button" onClick={onOpenSchedules}>
        open schedules
      </button>
      <button type="button" onClick={onCreateSchedule}>
        quick schedule
      </button>
    </>
  ),
}));

import { App } from '../src/App';

const back = () => act(() => mocks.back.at(-1)!());
const click = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole('button', { name }));

describe('Android back in Schedules', () => {
  it('closes menu, form sub-page, form, detail and then the screen', async () => {
    render(<App />);
    await screen.findByText('home');
    await click('open schedules');

    // Menu
    await click('Actions for Nightly');
    expect(screen.getByRole('menu')).toBeInTheDocument();
    back();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    // Form opened by the screen
    await click('New schedule');
    await click(/^Trigger/);
    back();
    expect(screen.getByLabelText('Name')).toBeInTheDocument();
    back();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Detail, with its own menu
    fireEvent.click(screen.getByText('Nightly'));
    // The list stays behind the detail page: its ⋯ button comes first.
    fireEvent.click(screen.getAllByRole('button', { name: 'Actions for Nightly' }).at(-1)!);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    back();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Nightly' })).toBeInTheDocument();
    back();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Schedules' })).toBeInTheDocument();

    back();
    expect(screen.getByText('home')).toBeInTheDocument();
    expect(mocks.minimize).not.toHaveBeenCalled();
  });

  it('goes from a quick form sub-page to its root before closing it', async () => {
    render(<App />);
    await screen.findByText('home');
    await click('quick schedule');
    await click(/^Action/);
    back();
    expect(screen.getByLabelText('Name')).toBeInTheDocument();
    back();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mocks.minimize).not.toHaveBeenCalled();
  });
});
