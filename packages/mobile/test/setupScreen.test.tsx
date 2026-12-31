import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  ModelsResponse,
  NativeConfigInfo,
  ProviderKeyInfo,
  QuotaResponse,
  SystemMetricsResponse,
} from '@tillr/shared';
import { SetupScreen } from '../src/screens/SetupScreen';

const sampleMetrics: SystemMetricsResponse = {
  timestamp: '2026-12-14T18:00:00.000Z',
  hostname: 'thinkpad-pc',
  uptimeSeconds: 7320,
  cpu: { usagePercent: 28, cores: 16, loadAvg: [0.65, 0.5, 0.4] },
  memory: { usedBytes: 12 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, usedPercent: 37.5 },
  temperatures: { cpuC: 49, gpuC: 41, nvmeC: 32 },
  fanRpm: 2550,
  battery: { present: true, acOnline: true, status: 'Charging', capacityPercent: 75, powerWatts: 25 },
  power: { currentWatts: 17.5, apuWatts: 11.5, overheadWatts: 6, source: 'apu-ppt' },
  energy: {
    pricePerKwh: 0.25,
    todayKey: '2026-12-14',
    todayKwh: 0.24,
    todayCostEur: 0.06,
    todaySeconds: 7200,
    monthKey: '2026-12',
    monthKwh: 4.8,
    monthCostEur: 1.2,
    monthSeconds: 180000,
    projectedDayCostEur: 0.105,
    projectedMonthCostEur: 3.15,
  },
};

const sampleQuota: QuotaResponse = {
  agy: {
    fiveHourRemaining: 80,
    weeklyRemaining: 62,
    updatedAt: '2026-12-20T16:00:00.000Z',
  },
  claude: {
    fiveHourRemaining: 35,
    weeklyRemaining: 50,
    updatedAt: '2026-12-20T16:00:00.000Z',
  },
};

const sampleModels: Record<string, ModelsResponse> = {
  agy: {
    agent: 'agy',
    plan: 'Ultra',
    models: [{ value: 'gemini-3-pro', label: 'Gemini 3 Pro', group: 'Gemini' }],
  },
  claude: {
    agent: 'claude',
    plan: 'Max',
    models: [{ value: 'claude-sonnet-4', label: 'Claude Sonnet 4', group: 'Claude' }],
  },
  opencode: {
    agent: 'opencode',
    models: [{ value: 'gpt-5', label: 'GPT-5', group: 'Copilot' }],
  },
  codex: {
    agent: 'codex',
    models: [{ value: 'gpt-5-codex', label: 'GPT-5 Codex', group: 'Codex' }],
  },
  native: {
    agent: 'native',
    models: [{ value: 'gpt-4o', label: 'GPT-4o', group: 'Native' }],
  },
};

function makeInitialKeys(): ProviderKeyInfo[] {
  return [
    { agent: 'agy', envVar: 'GEMINI_API_KEY', configured: false, source: 'none' },
    {
      agent: 'claude',
      envVar: 'ANTHROPIC_API_KEY',
      configured: true,
      source: 'env',
      maskedKey: 'sk-ant-…9999',
    },
    { agent: 'opencode', envVar: 'OPENCODE_API_KEY', configured: false, source: 'none' },
    { agent: 'codex', envVar: 'OPENAI_API_KEY', configured: false, source: 'none' },
    {
      agent: 'native',
      envVar: 'TILLR_NATIVE_API_KEY',
      configured: false,
      source: 'none',
    },
  ];
}

function stubConnectedFetch(
  initialKeys: ProviderKeyInfo[] = makeInitialKeys(),
  initialNativeConfig: NativeConfigInfo = { billingMode: 'api-key' },
) {
  let keys = initialKeys.map((k) => ({ ...k }));
  let nativeConfig: NativeConfigInfo = { ...initialNativeConfig };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/health')) {
      return new Response(JSON.stringify({ ok: true, version: '0.1.0', projectsRoot: '/tmp' }), {
        status: 200,
      });
    }
    if (url.endsWith('/api/system')) {
      return new Response(JSON.stringify(sampleMetrics), { status: 200 });
    }
    if (url.endsWith('/api/system/energy') && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({
          ...sampleMetrics,
          energy: { ...sampleMetrics.energy, pricePerKwh: body.pricePerKwh ?? 0.25 },
        }),
        { status: 200 },
      );
    }
    if (url.endsWith('/api/providers/keys') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ keys }), { status: 200 });
    }
    if (url.endsWith('/api/native/config') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify(nativeConfig), { status: 200 });
    }
    if (url.endsWith('/api/native/config') && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as Partial<NativeConfigInfo> & {
        baseUrl?: string | null;
        model?: string | null;
        localBaseUrl?: string | null;
        localModel?: string | null;
      };
      const next: NativeConfigInfo = {
        billingMode: body.billingMode ?? nativeConfig.billingMode,
      };
      for (const key of ['baseUrl', 'model', 'localBaseUrl', 'localModel'] as const) {
        const value = body[key];
        if (value === undefined || value === null) {
          if (value === null) delete next[key];
          else if (nativeConfig[key] !== undefined) next[key] = nativeConfig[key];
        } else {
          next[key] = value;
        }
      }
      nativeConfig = next;
      return new Response(JSON.stringify(nativeConfig), { status: 200 });
    }
    const keyPutMatch = /\/api\/providers\/keys\/([^/?]+)$/.exec(url);
    if (keyPutMatch && init?.method === 'PUT') {
      const agent = keyPutMatch[1];
      const body = JSON.parse(String(init.body)) as { apiKey: string | null };
      keys = keys.map((k) => {
        if (k.agent !== agent) return k;
        if (!body.apiKey) {
          return { agent: k.agent, envVar: k.envVar, configured: false, source: 'none' as const };
        }
        return {
          agent: k.agent,
          envVar: k.envVar,
          configured: true,
          source: 'config' as const,
          maskedKey: `${body.apiKey.slice(0, 6)}…${body.apiKey.slice(-4)}`,
        };
      });
      return new Response(JSON.stringify({ keys }), { status: 200 });
    }
    if (url.includes('/api/quota')) {
      return new Response(JSON.stringify(sampleQuota), { status: 200 });
    }
    const modelsMatch = /\/api\/agents\/([^/?]+)\/models/.exec(url) ?? /\/api\/models\?agent=([^&]+)/.exec(url);
    if (modelsMatch) {
      const agent = modelsMatch[1];
      return new Response(JSON.stringify(sampleModels[agent] ?? { agent, models: [] }), {
        status: 200,
      });
    }
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const connectedConfig = { host: '127.0.0.1', port: 7890, token: 'test-token' };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SetupScreen', () => {
  it('renders 5 single-word section cards when opened with onClose', () => {
    const onClose = vi.fn();
    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={onClose} />,
    );

    const nav = screen.getByRole('navigation', { name: 'Settings sections' });
    expect(nav).toBeInTheDocument();

    for (const label of ['Models', 'Extensions', 'Handoff', 'System', 'Remote access', 'Notifications', 'App']) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }

    expect(screen.queryByTestId('system-status-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('version-info')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Close settings' }).className).toContain('rounded-full');
    expect(screen.getByRole('button', { name: 'Close settings' }).className).not.toMatch(/rounded-(box|card)/);
  });

  it('starts directly on Connection for first-time onboarding when onClose is omitted', () => {
    render(<SetupScreen initialConfig={null} onConnected={() => {}} />);

    expect(screen.getByRole('button', { name: 'Back to settings' })).toHaveTextContent(
      'Remote access',
    );
    expect(screen.getByRole('button', { name: 'Test & Connect' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close settings' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));
    expect(screen.getByRole('navigation', { name: 'Settings sections' })).toBeInTheDocument();
  });

  it('lists subscriptions without models, opens a page with collapsed models, and navigates back', async () => {
    stubConnectedFetch();

    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Models' }));
    expect(screen.getByRole('button', { name: 'Back to settings' })).toHaveTextContent('Models');

    const agyRow = await screen.findByTestId('provider-row-agy');
    const claudeRow = screen.getByTestId('provider-row-claude');
    const opencodeRow = screen.getByTestId('provider-row-opencode');
    const codexRow = screen.getByTestId('provider-row-codex');

    expect(agyRow).toHaveTextContent('Antigravity');
    expect(agyRow).toHaveTextContent('Google Antigravity · Gemini subscription');
    expect(claudeRow).toHaveTextContent('Claude Code');
    expect(opencodeRow).toHaveTextContent('OpenCode');
    expect(codexRow).toHaveTextContent('Codex');
    expect(codexRow).toHaveTextContent('ChatGPT / OpenAI');
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Aggiorna' })).not.toBeInTheDocument();

    for (const [row, forbiddenClass] of [
      [agyRow, 'text-agent-agy'],
      [claudeRow, 'text-agent-claude'],
      [opencodeRow, 'text-agent-opencode'],
      [codexRow, 'text-agent-codex'],
    ] as const) {
      const iconBox = row.querySelector('svg')?.parentElement;
      expect(iconBox?.className).toContain('text-body');
      expect(iconBox?.className).not.toContain(forbiddenClass);
    }

    await waitFor(() =>
      expect(agyRow).toHaveTextContent('Google Antigravity · Gemini subscription · Ultra'),
    );
    // The round icon square is the only pill inside a collapsed row.
    expect(agyRow.querySelectorAll('.rounded-full')).toHaveLength(1);
    expect(screen.queryByText('Gemini 3 Pro')).not.toBeInTheDocument();
    expect(screen.queryByTestId('provider-card-agy')).not.toBeInTheDocument();

    fireEvent.click(agyRow);
    const agyCard = screen.getByTestId('provider-card-agy');
    expect(agyCard.className).not.toMatch(/(?:^|\s)bg-surface(?:\s|$)/);
    expect(screen.getByRole('button', { name: 'Back to subscriptions' })).toHaveTextContent(
      'Antigravity',
    );
    expect(screen.queryByTestId('provider-row-claude')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(agyCard).toHaveTextContent('80%');
      expect(agyCard).toHaveTextContent('62%');
    });
    expect(within(agyCard).getByRole('progressbar', { name: '5h quota remaining' })).toHaveAttribute(
      'aria-valuenow',
      '80',
    );
    expect(within(agyCard).getByRole('progressbar', { name: '7d quota remaining' })).toHaveAttribute(
      'aria-valuenow',
      '62',
    );

    const toggle = within(agyCard).getByRole('button', { name: 'Models' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(agyCard).queryByText('Gemini 3 Pro')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(agyCard).getByText('Gemini 3 Pro')).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(agyCard).queryByText('Gemini 3 Pro')).not.toBeInTheDocument();

    // Open state is not persisted across navigation.
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Back to subscriptions' }));
    fireEvent.click(screen.getByTestId('provider-row-agy'));
    expect(
      within(screen.getByTestId('provider-card-agy')).getByRole('button', { name: 'Models' }),
    ).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'Back to subscriptions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));
    expect(screen.getByRole('navigation', { name: 'Settings sections' })).toBeInTheDocument();
  });

  it('adds, saves, masks, and removes an API key for Codex in Models', async () => {
    const fetchMock = stubConnectedFetch();

    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Models' }));
    fireEvent.click(await screen.findByTestId('provider-row-claude'));
    const claudeCard = screen.getByTestId('provider-card-claude');
    await waitFor(() => {
      expect(within(claudeCard).getByTestId('provider-key-status-claude')).toHaveTextContent(
        'Env: sk-ant-…9999',
      );
      expect(within(claudeCard).getByTestId('provider-key-hint-claude')).toHaveTextContent(
        'billed pay-as-you-go',
      );
    });
    fireEvent.click(screen.getByRole('button', { name: 'Back to subscriptions' }));

    fireEvent.click(screen.getByTestId('provider-row-codex'));
    const codexCard = screen.getByTestId('provider-card-codex');
    await waitFor(() => {
      expect(within(codexCard).getByTestId('provider-key-status-codex')).toHaveTextContent(
        'Subscription / CLI',
      );
      expect(within(codexCard).getByTestId('provider-key-hint-codex')).toHaveTextContent(
        'CLI login / subscription',
      );
      expect(codexCard).toHaveTextContent('OPENAI_API_KEY');
    });

    fireEvent.click(within(codexCard).getByRole('button', { name: 'Add API key' }));
    const input = within(codexCard).getByLabelText('Codex API key') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: 'sk-proj-secret1234' } });
    fireEvent.click(within(codexCard).getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(within(codexCard).getByTestId('provider-key-status-codex')).toHaveTextContent(
        'API Key: sk-pro…1234',
      );
    });
    expect(within(codexCard).queryByLabelText('Codex API key')).not.toBeInTheDocument();
    expect(within(codexCard).getByRole('button', { name: 'Edit' })).toBeInTheDocument();

    const putCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url).endsWith('/api/providers/keys/codex') && init?.method === 'PUT',
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse(String(putCall![1]?.body))).toEqual({ apiKey: 'sk-proj-secret1234' });

    fireEvent.click(within(codexCard).getByRole('button', { name: 'Remove' }));

    await waitFor(() => {
      expect(within(codexCard).getByTestId('provider-key-status-codex')).toHaveTextContent(
        'Subscription / CLI',
      );
    });

    const deleteCall = fetchMock.mock.calls.filter(
      ([url, init]) => String(url).endsWith('/api/providers/keys/codex') && init?.method === 'PUT',
    )[1];
    expect(JSON.parse(String(deleteCall[1]?.body))).toEqual({ apiKey: null });
  });

  it('shows whether the CLI login backing a keyless provider is connected', async () => {
    const keys = makeInitialKeys().map((k) =>
      k.agent === 'codex'
        ? { ...k, cliLogin: 'logged-in' as const }
        : k.agent === 'agy'
          ? { ...k, cliLogin: 'logged-out' as const }
          : k,
    );
    stubConnectedFetch(keys);

    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Models' }));
    fireEvent.click(await screen.findByTestId('provider-row-codex'));
    await waitFor(() => {
      expect(
        within(screen.getByTestId('provider-card-codex')).getByTestId('provider-key-hint-codex'),
      ).toHaveTextContent('subscription connected');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Back to subscriptions' }));
    fireEvent.click(screen.getByTestId('provider-row-agy'));
    await waitFor(() => {
      expect(
        within(screen.getByTestId('provider-card-agy')).getByTestId('provider-key-hint-agy'),
      ).toHaveTextContent('not connected, sign in from the CLI');
    });
  });

  it('ignores a stale getProviderKeys response resolving after setProviderKey', async () => {
    let resolveStaleGet!: (res: Response) => void;
    const staleKeys = makeInitialKeys();

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/health')) {
        return new Response(JSON.stringify({ ok: true, version: '0.1.0', projectsRoot: '/tmp' }), {
          status: 200,
        });
      }
      if (url.endsWith('/api/providers/keys') && (!init?.method || init.method === 'GET')) {
        return new Promise<Response>((resolve) => {
          resolveStaleGet = resolve;
        });
      }
      if (url.endsWith('/api/providers/keys/codex') && init?.method === 'PUT') {
        const updated = staleKeys.map((k) =>
          k.agent === 'codex'
            ? {
                ...k,
                configured: true,
                source: 'config' as const,
                maskedKey: 'sk-new…5678',
              }
            : k,
        );
        return new Response(JSON.stringify({ keys: updated }), { status: 200 });
      }
      if (url.includes('/api/quota')) {
        return new Response(JSON.stringify(sampleQuota), { status: 200 });
      }
      const modelsMatch =
        /\/api\/agents\/([^/?]+)\/models/.exec(url) ?? /\/api\/models\?agent=([^&]+)/.exec(url);
      if (modelsMatch) {
        const agent = modelsMatch[1];
        return new Response(JSON.stringify(sampleModels[agent] ?? { agent, models: [] }), {
          status: 200,
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Models' }));
    fireEvent.click(await screen.findByTestId('provider-row-codex'));
    const codexCard = screen.getByTestId('provider-card-codex');

    fireEvent.click(within(codexCard).getByRole('button', { name: 'Add API key' }));
    const input = within(codexCard).getByLabelText('Codex API key');
    fireEvent.change(input, { target: { value: 'sk-newkey5678' } });
    fireEvent.click(within(codexCard).getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(within(codexCard).getByTestId('provider-key-status-codex')).toHaveTextContent(
        'API Key: sk-new…5678',
      );
    });

    // Now resolve the older in-flight GET with the pre-save state.
    resolveStaleGet(new Response(JSON.stringify({ keys: staleKeys }), { status: 200 }));
    await Promise.resolve();

    expect(within(codexCard).getByTestId('provider-key-status-codex')).toHaveTextContent(
      'API Key: sk-new…5678',
    );
  });

  it('shows offline fallback in Models when not connected', () => {
    render(<SetupScreen initialConfig={null} onConnected={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Models' }));

    expect(screen.getByTestId('models-settings-card')).toHaveTextContent(
      'Connect to your daemon to view live quota and available models.',
    );
    expect(screen.queryByTestId('provider-card-agy')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('provider-row-agy'));
    const card = screen.getByTestId('provider-card-agy');
    const toggle = within(card).getByRole('button', { name: 'Models' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(card).toHaveTextContent('Offline');
  });

  it('displays PC status and energy costs in System section and allows updating tariff', async () => {
    stubConnectedFetch();

    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'System' }));
    const card = await screen.findByTestId('system-status-card');
    expect(card.className).not.toMatch(/(?:^|\s)bg-surface(?:\s|$)/);
    await waitFor(() => {
      expect(card).toHaveTextContent('17.5 W');
      expect(card).toHaveTextContent('€0.06');
      expect(card).toHaveTextContent('€1.20');
      expect(card).toHaveTextContent('28%');
      expect(card).toHaveTextContent('12.0 GB / 32.0 GB');
      expect(card).toHaveTextContent('CPU 49°');
      expect(card).toHaveTextContent('2550 RPM');
    });
    expect(within(card).getByRole('progressbar', { name: 'CPU usage' })).toHaveAttribute(
      'aria-valuenow',
      '28',
    );
    expect(within(card).getByRole('progressbar', { name: 'RAM usage' })).toHaveAttribute(
      'aria-valuenow',
      '38',
    );

    const rateBtn = screen.getByRole('button', { name: 'Rate settings' });
    expect(rateBtn.className).toContain('underline');
    fireEvent.click(rateBtn);
    const tariffInputs = screen.getAllByRole('textbox');
    const priceInput = tariffInputs.find((el) => (el as HTMLInputElement).value === '0.25')!;
    fireEvent.change(priceInput, { target: { value: '0.30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(card).toHaveTextContent('0.3 €/kWh');
    });
  });

  it('edits Native billing, endpoints and models, clears empty fields, refreshes models, and keeps the key masked', async () => {
    const fetchMock = stubConnectedFetch(makeInitialKeys(), {
      billingMode: 'local',
      baseUrl: 'https://api.example.test/v1',
      model: 'gpt-custom',
      localBaseUrl: 'http://localhost:11434/v1',
      localModel: 'qwen3:14b',
    });

    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Models' }));
    fireEvent.click(await screen.findByTestId('provider-row-native'));
    const card = screen.getByTestId('provider-card-native');

    await waitFor(() =>
      expect(within(card).getByLabelText('Native API base URL')).toHaveValue(
        'https://api.example.test/v1',
      ),
    );
    // Model fields live only inside the collapsed-by-default Models section.
    const modelsToggle = within(card).getByRole('button', { name: 'Models' });
    expect(modelsToggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(card).queryByLabelText('Native API model')).not.toBeInTheDocument();
    expect(within(card).queryByLabelText('Native local model')).not.toBeInTheDocument();
    fireEvent.click(modelsToggle);
    expect(modelsToggle).toHaveAttribute('aria-expanded', 'true');
    expect(
      within(within(card).getByTestId('models-section-native')).getByLabelText('Native API model'),
    ).toHaveValue('gpt-custom');
    expect(within(card).getByLabelText('Native local base URL')).toHaveValue(
      'http://localhost:11434/v1',
    );
    expect(within(card).getByLabelText('Native local model')).toHaveValue('qwen3:14b');
    expect(
      within(within(card).getByRole('group', { name: 'Default billing' })).getByRole('button', {
        name: 'Local',
      }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes('/api/models?agent=native&billingMode=local'),
      ),
    ).toBe(true);

    const billing = within(card).getByRole('group', { name: 'Default billing' });
    fireEvent.click(within(billing).getByRole('button', { name: 'API key' }));
    fireEvent.change(within(card).getByLabelText('Native API base URL'), {
      target: { value: '' },
    });
    fireEvent.change(within(card).getByLabelText('Native API model'), {
      target: { value: '' },
    });
    fireEvent.change(within(card).getByLabelText('Native local model'), {
      target: { value: 'new-local-model' },
    });
    const saveNative = within(card).getByTestId('native-config-footer');
    // Save sits after the Models section so edited model fields are saved from the same view.
    expect(
      within(card).getByTestId('models-section-native').compareDocumentPosition(saveNative) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(within(card).getByTestId('native-config-local')).queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.click(within(saveNative).getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      const put = fetchMock.mock.calls.find(
        ([url, init]) => String(url).endsWith('/api/native/config') && init?.method === 'PUT',
      );
      expect(put).toBeDefined();
      expect(JSON.parse(String(put![1]?.body))).toEqual({
        billingMode: 'api-key',
        baseUrl: null,
        model: null,
        localBaseUrl: 'http://localhost:11434/v1',
        localModel: 'new-local-model',
      });
    });
    await waitFor(() =>
      expect(within(card).getByLabelText('Native API base URL')).toHaveValue(''),
    );
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes('/api/models?agent=native&billingMode=api-key'),
      ),
    ).toBe(true);

    // The existing provider-key flow works for native and never shows the raw key.
    const keySection = within(card).getByTestId('provider-key-section-native');
    fireEvent.click(within(keySection).getByRole('button', { name: 'Add API key' }));
    fireEvent.change(within(keySection).getByLabelText('Native API key'), {
      target: { value: 'sk-proj-secret9999' },
    });
    fireEvent.click(within(keySection).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(within(keySection).getByTestId('provider-key-status-native')).toHaveTextContent(
        'API Key: sk-pro…9999',
      ),
    );
    expect(screen.queryByText('sk-proj-secret9999')).not.toBeInTheDocument();
    const keyPut = fetchMock.mock.calls.find(
      ([url, init]) => String(url).endsWith('/api/providers/keys/native') && init?.method === 'PUT',
    );
    expect(JSON.parse(String(keyPut![1]?.body))).toEqual({ apiKey: 'sk-proj-secret9999' });
  });

  it('opens Connection, Notifications, and App sections and returns to the list', async () => {
    stubConnectedFetch();

    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Remote access' }));
    expect(screen.getByRole('button', { name: 'Test & Connect' })).toBeInTheDocument();
    expect(screen.getByText('Tailscale Agent Client').className).not.toContain('rounded-full');
    expect(screen.getByRole('spinbutton').className.split(' ')).toContain('field');
    expect(screen.getByRole('spinbutton').className).not.toMatch(/rounded-(full|box|card)/);
    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));

    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(screen.getByRole('button', { name: 'Back to settings' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Test (3s)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));

    fireEvent.click(screen.getByRole('button', { name: 'App' }));
    const versionInfo = screen.getByTestId('version-info');
    expect(versionInfo.className).not.toMatch(/(?:^|\s)bg-surface(?:\s|$)/);
    expect(versionInfo).toHaveTextContent(/App v\d+\.\d+\.\d+/);
    expect(screen.getByRole('button', { name: 'Download Latest APK' })).toBeInTheDocument();
    await waitFor(() => {
      expect(versionInfo).toHaveTextContent('Daemon v0.1.0');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));
    expect(screen.getByRole('navigation', { name: 'Settings sections' })).toBeInTheDocument();
  });
});

describe('SetupScreen section order', () => {
  it('lists sections in the agreed order', () => {
    render(<SetupScreen initialConfig={null} onConnected={() => {}} onClose={() => {}} />);
    const nav = screen.getByRole('navigation', { name: 'Settings sections' });
    const labels = within(nav)
      .getAllByRole('button')
      .map((b) => b.textContent?.replace(/\d+$/, '').trim());
    expect(labels).toEqual([
      'Models',
      'Extensions',
      'Handoff',
      'Voice dictation',
      'System',
      'Remote access',
      'Notifications',
      'App',
    ]);
  });
});

describe('Models list', () => {
  it('renders models inline and marks the selected one with aria-current', async () => {
    stubConnectedFetch(makeInitialKeys(), {
      billingMode: 'api-key',
      baseUrl: 'https://api.example.test/v1',
      model: 'gpt-custom',
      localBaseUrl: '',
      localModel: '',
    });
    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Models' }));
    fireEvent.click(await screen.findByTestId('provider-row-native'));
    const card = screen.getByTestId('provider-card-native');
    fireEvent.click(await within(card).findByRole('button', { name: 'Models' }));
    const list = await within(card).findByTestId('models-list-native');
    expect(list.className).not.toMatch(/(?:^|\s)bg-base(?:\s|$)/);
    const item = within(list).getByText('GPT-4o');
    expect(item).not.toHaveAttribute('aria-current');
    fireEvent.change(within(card).getByLabelText('Native API model'), {
      target: { value: 'gpt-4o' },
    });
    expect(item).toHaveAttribute('aria-current', 'true');
  });

  it('compares against the local model when billing mode is local', async () => {
    stubConnectedFetch(makeInitialKeys(), {
      billingMode: 'local',
      baseUrl: 'https://api.example.test/v1',
      model: 'gpt-4o',
      localBaseUrl: 'http://localhost:11434/v1',
      localModel: 'other',
    });
    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Models' }));
    fireEvent.click(await screen.findByTestId('provider-row-native'));
    const card = screen.getByTestId('provider-card-native');
    fireEvent.click(await within(card).findByRole('button', { name: 'Models' }));
    const list = await within(card).findByTestId('models-list-native');
    const item = within(list).getByText('GPT-4o');
    expect(item).not.toHaveAttribute('aria-current');
    fireEvent.change(within(card).getByLabelText('Native local model'), {
      target: { value: 'gpt-4o' },
    });
    expect(item).toHaveAttribute('aria-current', 'true');
  });
});

describe('SetupScreen initialSection', () => {
  it('opens the requested section directly', () => {
    render(
      <SetupScreen
        initialConfig={null}
        onConnected={() => {}}
        onClose={() => {}}
        initialSection="extensions"
      />,
    );
    expect(screen.getByRole('button', { name: 'Back to settings' })).toHaveTextContent('Extensions');
  });
});

describe('SetupScreen HTTPS and private IPs', () => {
  afterEach(() => vi.unstubAllGlobals());

  const setup = () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, version: '1' }))));
    const onConnected = vi.fn();
    render(<SetupScreen initialConfig={null} onConnected={onConnected} />);
    const field = (label: RegExp) =>
      screen.getByText(label, { selector: 'label' }).parentElement!.querySelector('input')!;
    const host = field(/Host \/ IP/);
    const port = field(/^Port$/);
    const uri = field(/Quick Pair/);
    const token = field(/Auth Token/);
    const connect = screen.getByRole('button', { name: 'Test & Connect' }) as HTMLButtonElement;
    const type = (input: HTMLInputElement, value: string) => fireEvent.change(input, { target: { value } });
    return { onConnected, host, port, uri, token, connect, type };
  };

  it('fills an https config from a pasted tillrs URI', async () => {
    const t = setup();
    t.type(t.uri, 'tillrs://pc.example.com?token=secret');
    expect(t.host.value).toBe('https://pc.example.com');
    expect(t.port.value).toBe('443');
    fireEvent.click(t.connect);
    await waitFor(() =>
      expect(t.onConnected).toHaveBeenCalledWith({
        scheme: 'https',
        host: 'pc.example.com',
        port: 443,
        token: 'secret',
      }),
    );
  });

  it('follows the scheme with the default port and keeps a typed one', () => {
    const t = setup();
    t.type(t.host, 'https://pc.example.com');
    expect(t.port.value).toBe('443');
    t.type(t.host, 'https://pc.example.com:8443');
    expect(t.port.value).toBe('8443');
    t.type(t.host, '100.64.0.1');
    expect(t.port.value).toBe('7890');
    t.type(t.port, '9000');
    t.type(t.host, 'https://pc.example.com');
    expect(t.port.value).toBe('9000');
  });

  it('blocks Connect to a private IP until consent, reset when the host changes', async () => {
    const t = setup();
    t.type(t.host, '192.168.1.2');
    t.type(t.token, 'secret');
    expect(t.connect.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(t.connect.disabled).toBe(false);
    t.type(t.host, '192.168.1.3');
    expect(t.connect.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    t.type(t.uri, 'tillr://10.0.0.1?token=secret');
    expect(t.connect.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(t.connect);
    await waitFor(() =>
      expect(t.onConnected).toHaveBeenCalledWith({
        host: '10.0.0.1',
        port: 7890,
        token: 'secret',
        allowInsecure: true,
      }),
    );
  });
});
