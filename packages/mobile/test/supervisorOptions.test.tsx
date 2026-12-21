import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ProjectVerifySettings, SessionSupervisorSettings } from '@shellgui/shared';
import type { ShellGuiClient } from '../src/api/client';
import { ChatSettingsBar } from '../src/components/ChatSettingsBar';
import { VerifyChip } from '../src/components/SupervisorOptions';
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
    />,
  );
  return client;
}

async function openOptions() {
  fireEvent.click(screen.getByRole('button', { name: /^Options/ }));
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
    fireEvent.click(screen.getByRole('button', { name: /^Options/ }));
    await screen.findByRole('button', { name: 'Configure checks' });
    expect(screen.getByRole('switch', { name: 'Verification after each turn' })).toBeDisabled();
  });

  it('hides the quota select for agents without quota', async () => {
    bar({ agent: 'codex' });
    await openOptions();
    expect(screen.queryByLabelText('Stop when 5h quota below')).toBeNull();
    expect(screen.getByText('Only for Claude and agy')).toBeInTheDocument();
  });

  it('keeps the chip usable while a turn runs', () => {
    bar({ disabled: true, live: { phase: 'running', attempt: 1, maxRetries: 3 } });
    expect(screen.getByRole('button', { name: 'Verification: running 2/3' })).toBeEnabled();
  });
});

describe('worktree sessions', () => {
  it('loads checks for the main project path passed as projectPath', async () => {
    const client = bar({ projectCwd: '/home/francesco/Progetti/main-app' });
    fireEvent.click(screen.getByRole('button', { name: /^Options/ }));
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
    fireEvent.click(screen.getByRole('button', { name: /^Options/ }));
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
  it('is hidden when the supervisor is disabled', () => {
    bar({ supervisor: { ...SUP, enabled: false } });
    expect(screen.queryByRole('button', { name: /^Verification/ })).toBeNull();
  });

  it('shows a plain chip when idle', () => {
    bar();
    expect(screen.getByRole('button', { name: 'Verification on' })).toHaveTextContent('Verify');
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

  it('opens the options sheet on tap', async () => {
    bar({ live: { phase: 'failed', attempt: 0, maxRetries: 3 } });
    fireEvent.click(screen.getByRole('button', { name: 'Verification: failed 1/3' }));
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
    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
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
    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    await screen.findByRole('button', { name: 'Configure checks' });
    expect(screen.getByRole('switch', { name: 'Verification after each turn' })).toBeDisabled();
  });
});
