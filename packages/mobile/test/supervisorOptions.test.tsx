import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { runSlash } from './slashHelpers';
import type { ProjectVerifySettings, SessionSupervisorSettings } from '@shellgui/shared';
import type { ShellGuiClient } from '../src/api/client';
import { ChatSettingsBar } from '../src/components/ChatSettingsBar';
import { useProjectVerify, VerifyChip, VerifyChecksSheet, type VerifyApi } from '../src/components/SupervisorOptions';
import { NewChatPage } from '../src/screens/NewChatPage';

const PATH = '/home/francesco/Progetti/app1';

function verifySettings(over: Partial<ProjectVerifySettings> = {}): ProjectVerifySettings {
  return {
    path: PATH,
    checks: [
      { command: 'npm test', enabled: true },
      { command: 'npm run lint', enabled: true },
    ],
    defaultEnabled: false,
    suggestions: [
      { command: 'npm test', enabled: true, suggested: true },
      { command: 'npm run build', enabled: false, suggested: true },
    ],
    ...over,
  };
}

const SUP: SessionSupervisorSettings = { enabled: true, maxRetries: 3, quotaThresholdPct: 15 };

function bar(opts: {
  verify?: ProjectVerifySettings;
  supervisor?: SessionSupervisorSettings;
  agent?: 'claude' | 'codex';
  live?: React.ComponentProps<typeof ChatSettingsBar>['liveVerification'];
  disabled?: boolean;
  projectCwd?: string;
  /** Open the Options sheet on mount (as the /options slash command does). Default true. */
  open?: boolean;
} = {}) {
  const client = {
    listModels: vi.fn().mockResolvedValue({ agent: 'claude', models: [] }),
    getExtensions: vi.fn().mockResolvedValue({ agent: 'claude', mcps: [], plugins: [] }),
    updateSession: vi.fn(),
    getProjectVerify: vi.fn().mockResolvedValue(opts.verify ?? verifySettings()),
    putProjectVerify: vi.fn().mockImplementation(async (_p: string, s: object) => ({
      ...verifySettings(),
      ...s,
      suggestions: [],
    })),
    patchSupervisor: vi.fn().mockImplementation(async (_id: string, c: object) => ({ ...SUP, ...c })),
  };
  render(
    <ChatSettingsBar
      client={client as unknown as ShellGuiClient}
      sessionId="s1"
      agent={opts.agent ?? 'claude'}
      initialChrome={false}
      initialSupervisor={opts.supervisor ?? SUP}
      projectPath={opts.projectCwd ?? PATH}
      liveVerification={opts.live ?? null}
      disabled={opts.disabled ?? false}
      onError={() => {}}
      openRequest={opts.open === false ? null : { sheet: 'options', seq: 1 }}
    />,
  );
  return client;
}

async function openOptions() {
  await screen.findByTestId('supervisor-section');
  await waitFor(() => expect(screen.getByTestId('supervisor-commands')).toHaveTextContent('npm test'));
}

describe('supervisor options (active chat)', () => {
  it('lists enabled commands and toggles via patchSupervisor, never updateSession', async () => {
    const client = bar();
    await openOptions();
    expect(screen.getByTestId('supervisor-commands')).toHaveTextContent('npm test · npm run lint');
    fireEvent.click(screen.getByRole('switch', { name: 'Verification after each turn' }));
    await waitFor(() => expect(client.patchSupervisor).toHaveBeenCalledWith('s1', { enabled: false }));
    expect(client.updateSession).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Max retries'), { target: { value: '5' } });
    await waitFor(() => expect(client.patchSupervisor).toHaveBeenCalledWith('s1', { maxRetries: 5 }));
    fireEvent.change(screen.getByLabelText('Stop when 5h quota below'), { target: { value: '30' } });
    await waitFor(() => expect(client.patchSupervisor).toHaveBeenCalledWith('s1', { quotaThresholdPct: 30 }));
    expect(client.updateSession).not.toHaveBeenCalled();
  });

  it('AC1: disables the toggle and offers Configure checks without enabled checks', async () => {
    bar({ verify: verifySettings({ checks: [{ command: 'npm test', enabled: false }] }) });
    await screen.findByRole('button', { name: 'Configure checks' });
    expect(screen.getByRole('switch', { name: 'Verification after each turn' })).toBeDisabled();
  });

  it('hides the quota select for agents without quota', async () => {
    bar({ agent: 'codex' });
    await openOptions();
    expect(screen.queryByLabelText('Stop when 5h quota below')).toBeNull();
    expect(screen.getByText('Only for Claude and agy')).toBeInTheDocument();
  });

  it('shows a compact live status next to the model chip while a turn runs', () => {
    bar({ open: false, disabled: true, live: { phase: 'running', attempt: 1, maxRetries: 3 } });
    expect(screen.getByRole('img', { name: 'Verification: running 2/3' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Verification/ })).toBeNull();
  });
});

describe('worktree sessions', () => {
  it('loads checks for the main project path passed as projectPath', async () => {
    const client = bar({ projectCwd: '/home/francesco/Progetti/main-app' });
    await waitFor(() =>
      expect(client.getProjectVerify).toHaveBeenCalledWith('/home/francesco/Progetti/main-app'),
    );
    expect(await screen.findByText('Checks (project: main-app)')).toBeInTheDocument();
  });
});

describe('checks editor', () => {
  async function openEditor() {
    const client = bar();
    await openOptions();
    fireEvent.click(screen.getByRole('button', { name: 'Edit verification checks' }));
    const dialog = await screen.findByRole('dialog', { name: /Verification checks · app1/ });
    return { client, dialog };
  }

  it('merges suggestions not yet saved and marks them', async () => {
    const { dialog } = await openEditor();
    const items = within(within(dialog).getByRole('list', { name: 'Checks' })).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining('npm test'),
      expect.stringContaining('npm run lint'),
      expect.stringContaining('npm run build'),
    ]);
    expect(items[2]).toHaveTextContent('(suggested)');
    expect(items[0]).not.toHaveTextContent('(suggested)');
  });

  it('validates added commands', async () => {
    const { dialog } = await openEditor();
    const input = within(dialog).getByLabelText('New check command');
    const add = within(dialog).getByRole('button', { name: '+ Add command' });
    fireEvent.click(add);
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Enter a command');
    fireEvent.change(input, { target: { value: '  npm test ' } });
    fireEvent.click(add);
    expect(within(dialog).getByRole('alert')).toHaveTextContent('already in the list');
    fireEvent.change(input, { target: { value: 'x'.repeat(1001) } });
    fireEvent.click(add);
    expect(within(dialog).getByRole('alert')).toHaveTextContent('1000');
    fireEvent.change(input, { target: { value: ' cargo test ' } });
    fireEvent.click(add);
    expect(within(dialog).getByText('cargo test')).toBeInTheDocument();
  });

  it('caps the list at 20 checks', async () => {
    const checks = Array.from({ length: 20 }, (_, i) => ({ command: `c${i}`, enabled: true }));
    bar({ verify: verifySettings({ checks, suggestions: [] }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Edit verification checks' }));
    const dialog = await screen.findByRole('dialog', { name: /Verification checks/ });
    fireEvent.change(within(dialog).getByLabelText('New check command'), { target: { value: 'more' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '+ Add command' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('At most 20');
  });

  it('reorders, removes, toggles and saves the payload', async () => {
    const { client, dialog } = await openEditor();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move npm run lint up' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove npm test' }));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Enable npm run build' }));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Enable by default for new chats' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(client.putProjectVerify).toHaveBeenCalledWith(PATH, {
        checks: [
          { command: 'npm run lint', enabled: true },
          { command: 'npm run build', enabled: true },
        ],
        defaultEnabled: true,
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Verification checks/ })).toBeNull());
    expect(screen.getByTestId('supervisor-commands')).toHaveTextContent('npm run lint · npm run build');
  });

  it('disables the supervisor when saving leaves no enabled checks', async () => {
    const { client, dialog } = await openEditor();
    for (const name of ['npm test', 'npm run lint', 'npm run build']) {
      fireEvent.click(within(dialog).getByRole('button', { name: `Remove ${name}` }));
    }
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(client.patchSupervisor).toHaveBeenCalledWith('s1', { enabled: false }));
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Verification after each turn' })).toBeDisabled(),
    );
    expect(screen.queryByRole('button', { name: /^Verification/ })).toBeNull();
  });

  it('keeps the supervisor enabled when enabled checks remain', async () => {
    const { client, dialog } = await openEditor();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(client.putProjectVerify).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Verification checks/ })).toBeNull());
    expect(client.patchSupervisor).not.toHaveBeenCalled();
  });

  it('shows save errors inline and keeps the sheet open', async () => {
    const { client, dialog } = await openEditor();
    client.putProjectVerify.mockRejectedValueOnce(new Error('disk full'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('disk full')).toBeInTheDocument();
  });

  it('Escape closes only the top sheet', async () => {
    await openEditor();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Verification checks/ })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Options' })).toBeInTheDocument();
  });
});

describe('verify chip', () => {
  it('is hidden when the supervisor is disabled', async () => {
    bar({ supervisor: { ...SUP, enabled: false } });
    await screen.findByTestId('supervisor-section');
    expect(screen.queryByRole('button', { name: /^Verification:|^Verification on/ })).toBeNull();
  });

  it('shows a plain chip in Options when idle', async () => {
    bar();
    // One footer status plus one copy inside the Options sheet; both are non-interactive.
    const dialog = await screen.findByRole('dialog', { name: 'Options' });
    const inSheet = within(dialog).getAllByRole('img', { name: 'Verification on' });
    expect(inSheet).toHaveLength(1);
    expect(inSheet[0]).toHaveTextContent('Verify');
    expect(screen.getAllByRole('img', { name: 'Verification on' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Verification on' })).toBeNull();
  });

  it.each([
    ['running', 'text-amber', 'Verification: running 2/3'],
    ['failed', 'text-red', 'Verification: failed 2/3'],
    ['passed', 'text-emerald', 'Verification: passed 2/3'],
    ['gave_up', 'text-amber', 'Verification: gave up 2/3'],
  ] as const)('renders %s', (phase, color, label) => {
    render(<VerifyChip live={{ phase, attempt: 1, maxRetries: 3 }} onClick={() => {}} />);
    const chip = screen.getByRole('button', { name: label });
    expect(chip.className).toContain(color);
    expect(chip).toHaveTextContent('Verify 2/3');
  });

  it('shows the live phase in the Options sheet', async () => {
    bar({ live: { phase: 'failed', attempt: 0, maxRetries: 3 } });
    const dialog = await screen.findByRole('dialog', { name: 'Options' });
    expect(within(dialog).getAllByRole('img', { name: 'Verification: failed 1/3' })).toHaveLength(1);
    expect(screen.getAllByRole('img', { name: 'Verification: failed 1/3' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /^Verification/ })).toBeNull();
    expect(await screen.findByTestId('supervisor-section')).toBeInTheDocument();
  });
});

describe('supervisor options (new chat)', () => {
  function page(verify: ProjectVerifySettings) {
    const onStartChat = vi.fn();
    const verifyApi = {
      getProjectVerify: vi.fn().mockResolvedValue(verify),
      putProjectVerify: vi.fn(),
    };
    render(
      <NewChatPage
        projects={[{ name: 'app1', path: PATH }]}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={onStartChat}
        verifyApi={verifyApi}
      />,
    );
    return { onStartChat, verifyApi };
  }

  function send() {
    fireEvent.change(screen.getByPlaceholderText('Message agent...'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  }

  it('omits supervisor when untouched', async () => {
    const { onStartChat, verifyApi } = page(verifySettings());
    await waitFor(() => expect(verifyApi.getProjectVerify).toHaveBeenCalledWith(PATH));
    send();
    expect(onStartChat.mock.calls[0][0]).not.toHaveProperty('supervisor');
  });

  it('defaults the toggle to the project default and sends the changed settings', async () => {
    const { onStartChat } = page(verifySettings({ defaultEnabled: true }));
    runSlash('options');
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Verification after each turn' })).toHaveAttribute(
        'aria-checked',
        'true',
      ),
    );
    fireEvent.change(screen.getByLabelText('Max retries'), { target: { value: '6' } });
    send();
    expect(onStartChat.mock.calls[0][0]).toMatchObject({
      supervisor: { enabled: true, maxRetries: 6, quotaThresholdPct: 15 },
    });
  });

  it('AC1: no enabled checks keeps the toggle disabled', async () => {
    page(verifySettings({ checks: [] }));
    runSlash('options');
    await screen.findByRole('button', { name: 'Configure checks' });
    expect(screen.getByRole('switch', { name: 'Verification after each turn' })).toBeDisabled();
  });
});

describe('useProjectVerify path handling', () => {
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function Probe({ api, path }: { api: VerifyApi; path: string }) {
    const { verify, error, loading, reload } = useProjectVerify(api, path, true);
    return (
      <div>
        <span data-testid="state">{verify ? verify.path : loading ? 'loading' : error ?? 'none'}</span>
        <button onClick={reload}>reload</button>
      </div>
    );
  }

  it('clears stale settings on path change and ignores late responses', async () => {
    const a = deferred<ProjectVerifySettings>();
    const b = deferred<ProjectVerifySettings>();
    const api: VerifyApi = {
      getProjectVerify: vi.fn((p: string) => (p === '/a' ? a.promise : b.promise)),
      putProjectVerify: vi.fn(),
    };
    const { rerender } = render(<Probe api={api} path="/a" />);
    await act(async () => a.resolve(verifySettings({ path: '/a' })));
    expect(screen.getByTestId('state')).toHaveTextContent('/a');
    rerender(<Probe api={api} path="/b" />);
    expect(screen.getByTestId('state')).toHaveTextContent('loading');
    await act(async () => b.resolve(verifySettings({ path: '/b' })));
    expect(screen.getByTestId('state')).toHaveTextContent('/b');
    // A slow response for an earlier path must not replace the current one.
    const slow = deferred<ProjectVerifySettings>();
    (api.getProjectVerify as ReturnType<typeof vi.fn>).mockImplementationOnce(() => slow.promise);
    rerender(<Probe api={api} path="/c" />);
    rerender(<Probe api={api} path="/b" />);
    await act(async () => slow.resolve(verifySettings({ path: '/c' })));
    expect(screen.getByTestId('state')).not.toHaveTextContent('/c');
  });

  it('shows the error with Retry, disables Edit while loading or failed', async () => {
    const first = deferred<ProjectVerifySettings>();
    const getProjectVerify = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(verifySettings());
    const client = {
      listModels: vi.fn(),
      getExtensions: vi.fn().mockResolvedValue({ agent: 'claude', mcps: [], plugins: [] }),
      getProjectVerify,
      putProjectVerify: vi.fn(),
      patchSupervisor: vi.fn(),
    };
    render(
      <ChatSettingsBar
        client={client as unknown as ShellGuiClient}
        sessionId="s1"
        agent="claude"
        initialChrome={false}
        initialSupervisor={SUP}
        projectPath={PATH}
        disabled={false}
        onError={() => {}}
        openRequest={{ sheet: 'options', seq: 1 }}
      />,
    );
    await screen.findByTestId('supervisor-section');
    expect(screen.getByRole('button', { name: /verification checks|Configure checks/i })).toBeDisabled();
    await act(async () => first.reject(new Error('boom')));
    expect(await screen.findByText('boom')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /verification checks|Configure checks/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit verification checks' })).toBeEnabled());
    expect(screen.queryByText('boom')).toBeNull();
  });
});

describe('session supervisor load failure', () => {
  it('shows an error with Retry instead of staying disabled', async () => {
    const getSupervisor = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(SUP);
    const client = {
      listModels: vi.fn(),
      getExtensions: vi.fn().mockResolvedValue({ agent: 'claude', mcps: [], plugins: [] }),
      getProjectVerify: vi.fn().mockResolvedValue(verifySettings()),
      putProjectVerify: vi.fn(),
      getSupervisor,
    };
    render(
      <ChatSettingsBar
        client={client as unknown as ShellGuiClient}
        sessionId="s1"
        agent="claude"
        initialChrome={false}
        projectPath={PATH}
        disabled={false}
        onError={() => {}}
        openRequest={{ sheet: 'options', seq: 1 }}
      />,
    );
    expect(await screen.findByText('offline')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(getSupervisor).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('offline')).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Verification after each turn' })).toBeEnabled(),
    );
  });
});

describe('VerifyChecksSheet item cap', () => {
  it('never lists more than 20 items even with extra suggestions', () => {
    const checks = Array.from({ length: 20 }, (_, i) => ({ command: `c${i}`, enabled: true }));
    const verify = verifySettings({
      checks,
      suggestions: [{ command: 'extra', enabled: true, suggested: true }],
    });
    render(
      <VerifyChecksSheet
        api={{ getProjectVerify: vi.fn(), putProjectVerify: vi.fn() }}
        projectPath={PATH}
        verify={verify}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
    expect(within(screen.getByRole('list', { name: 'Checks' })).getAllByRole('listitem')).toHaveLength(20);
    expect(screen.queryByText('extra')).toBeNull();
  });
});
