import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  ModelsResponse,
  ProviderKeyInfo,
  QuotaResponse,
  SystemMetricsResponse,
} from '@shellgui/shared';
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
  ];
}

function stubConnectedFetch(initialKeys: ProviderKeyInfo[] = makeInitialKeys()) {
  let keys = initialKeys.map((k) => ({ ...k }));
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

    for (const label of ['Modelli', 'Sistema', 'Connessione', 'Notifiche', 'App']) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }

    expect(screen.queryByTestId('system-status-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('version-info')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('starts directly on Connessione for first-time onboarding when onClose is omitted', () => {
    render(<SetupScreen initialConfig={null} onConnected={() => {}} />);

    expect(screen.getByRole('button', { name: 'Back to settings' })).toHaveTextContent(
      'Connessione',
    );
    expect(screen.getByRole('button', { name: 'Test & Connect' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close settings' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));
    expect(screen.getByRole('navigation', { name: 'Settings sections' })).toBeInTheDocument();
  });

  it('opens Modelli section, displays providers, quota, and models, and navigates back', async () => {
    stubConnectedFetch();

    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Modelli' }));
    expect(screen.getByRole('button', { name: 'Back to settings' })).toHaveTextContent('Modelli');

    const agyCard = await screen.findByTestId('provider-card-agy');
    const claudeCard = screen.getByTestId('provider-card-claude');
    const opencodeCard = screen.getByTestId('provider-card-opencode');
    const codexCard = screen.getByTestId('provider-card-codex');

    expect(agyCard).toHaveTextContent('Antigravity');
    expect(agyCard).toHaveTextContent('Google Antigravity · Gemini subscription');
    expect(claudeCard).toHaveTextContent('Claude Code');
    expect(opencodeCard).toHaveTextContent('OpenCode');
    expect(codexCard).toHaveTextContent('Codex');
    expect(codexCard).toHaveTextContent('ChatGPT / OpenAI');

    // Settings → Modelli keeps provider icons monochrome (no brand colors)
    for (const [card, forbiddenClass] of [
      [agyCard, 'text-sky-300'],
      [claudeCard, 'text-[#e8967a]'],
      [opencodeCard, 'text-emerald-300'],
      [codexCard, 'text-[#10A37F]'],
    ] as const) {
      const iconBox = card.querySelector('svg')?.parentElement;
      expect(iconBox?.className).toContain('text-zinc-200');
      expect(iconBox?.className).not.toContain(forbiddenClass);
    }

    await waitFor(() => {
      expect(agyCard).toHaveTextContent('80%');
      expect(agyCard).toHaveTextContent('62%');
      expect(agyCard).toHaveTextContent('Gemini 3 Pro');
      expect(agyCard).toHaveTextContent('Ultra');
      expect(claudeCard).toHaveTextContent('35%');
      expect(claudeCard).toHaveTextContent('Claude Sonnet 4');
      expect(opencodeCard).toHaveTextContent('GPT-5');
      expect(codexCard).toHaveTextContent('GPT-5 Codex');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));
    expect(screen.getByRole('navigation', { name: 'Settings sections' })).toBeInTheDocument();
  });

  it('adds, saves, masks, and removes an API key for Codex in Modelli', async () => {
    const fetchMock = stubConnectedFetch();

    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Modelli' }));
    const codexCard = await screen.findByTestId('provider-card-codex');
    const claudeCard = screen.getByTestId('provider-card-claude');

    await waitFor(() => {
      expect(within(codexCard).getByTestId('provider-key-status-codex')).toHaveTextContent(
        'Abbonamento / CLI',
      );
      expect(codexCard).toHaveTextContent('OPENAI_API_KEY');
      expect(within(claudeCard).getByTestId('provider-key-status-claude')).toHaveTextContent(
        'Env: sk-ant-…9999',
      );
    });

    fireEvent.click(within(codexCard).getByRole('button', { name: 'Aggiungi API key' }));
    const input = within(codexCard).getByLabelText('Codex API key') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: 'sk-proj-secret1234' } });
    fireEvent.click(within(codexCard).getByRole('button', { name: 'Salva' }));

    await waitFor(() => {
      expect(within(codexCard).getByTestId('provider-key-status-codex')).toHaveTextContent(
        'API Key: sk-pro…1234',
      );
    });
    expect(within(codexCard).queryByLabelText('Codex API key')).not.toBeInTheDocument();

    const putCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url).endsWith('/api/providers/keys/codex') && init?.method === 'PUT',
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse(String(putCall![1]?.body))).toEqual({ apiKey: 'sk-proj-secret1234' });

    fireEvent.click(within(codexCard).getByRole('button', { name: 'Rimuovi' }));

    await waitFor(() => {
      expect(within(codexCard).getByTestId('provider-key-status-codex')).toHaveTextContent(
        'Abbonamento / CLI',
      );
    });

    const deleteCall = fetchMock.mock.calls.filter(
      ([url, init]) => String(url).endsWith('/api/providers/keys/codex') && init?.method === 'PUT',
    )[1];
    expect(JSON.parse(String(deleteCall[1]?.body))).toEqual({ apiKey: null });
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

    fireEvent.click(screen.getByRole('button', { name: 'Modelli' }));
    const codexCard = await screen.findByTestId('provider-card-codex');

    fireEvent.click(within(codexCard).getByRole('button', { name: 'Aggiungi API key' }));
    const input = within(codexCard).getByLabelText('Codex API key');
    fireEvent.change(input, { target: { value: 'sk-newkey5678' } });
    fireEvent.click(within(codexCard).getByRole('button', { name: 'Salva' }));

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

  it('shows offline fallback in Modelli when not connected', () => {
    render(<SetupScreen initialConfig={null} onConnected={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Modelli' }));

    expect(screen.getByTestId('models-settings-card')).toHaveTextContent(
      'Connect to your daemon to view live quota and available models.',
    );
    expect(screen.getByTestId('provider-card-agy')).toHaveTextContent('Offline');
  });

  it('displays PC status and energy costs in Sistema section and allows updating tariff', async () => {
    stubConnectedFetch();

    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Sistema' }));
    const card = await screen.findByTestId('system-status-card');
    await waitFor(() => {
      expect(card).toHaveTextContent('17.5 W');
      expect(card).toHaveTextContent('€0.06');
      expect(card).toHaveTextContent('€1.20');
      expect(card).toHaveTextContent('28%');
      expect(card).toHaveTextContent('12.0 GB / 32.0 GB');
      expect(card).toHaveTextContent('CPU 49°');
      expect(card).toHaveTextContent('2550 RPM');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Rate settings' }));
    const tariffInputs = screen.getAllByRole('textbox');
    const priceInput = tariffInputs.find((el) => (el as HTMLInputElement).value === '0.25')!;
    fireEvent.change(priceInput, { target: { value: '0.30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(card).toHaveTextContent('0.3 €/kWh');
    });
  });

  it('opens Connessione, Notifiche, and App sections and returns to the list', async () => {
    stubConnectedFetch();

    render(
      <SetupScreen initialConfig={connectedConfig} onConnected={() => {}} onClose={() => {}} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Connessione' }));
    expect(screen.getByRole('button', { name: 'Test & Connect' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));

    fireEvent.click(screen.getByRole('button', { name: 'Notifiche' }));
    expect(screen.getByText('Notifications')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Test (3s)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));

    fireEvent.click(screen.getByRole('button', { name: 'App' }));
    const versionInfo = screen.getByTestId('version-info');
    expect(versionInfo).toHaveTextContent(/App v\d+\.\d+\.\d+/);
    expect(screen.getByRole('button', { name: 'Download Latest APK' })).toBeInTheDocument();
    await waitFor(() => {
      expect(versionInfo).toHaveTextContent('Daemon v0.1.0');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));
    expect(screen.getByRole('navigation', { name: 'Settings sections' })).toBeInTheDocument();
  });
});
