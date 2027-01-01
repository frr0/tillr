import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SystemMetricsResponse } from '@tillr/shared';
import { SystemStatusCard } from '../src/components/SystemStatusCard';

const config = { host: '127.0.0.1', port: 7890, token: 'test-token' };

function makeMetrics(
  keepAwake: SystemMetricsResponse['keepAwake'],
): SystemMetricsResponse {
  return {
    timestamp: '2026-12-14T18:00:00.000Z',
    hostname: 'thinkpad-pc',
    uptimeSeconds: 7320,
    keepAwake,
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
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SystemStatusCard keep awake', () => {
  it('renders switch, toggles keep awake on/off via PATCH /api/system/keep-awake, and shows Active state', async () => {
    let enabled = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/system')) {
        return new Response(
          JSON.stringify(
            makeMetrics({
              enabled,
              active: enabled,
              supported: true,
              backend: 'systemd-inhibit',
            }),
          ),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/system/keep-awake') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as { enabled: boolean };
        enabled = body.enabled;
        return new Response(
          JSON.stringify(
            makeMetrics({
              enabled,
              active: enabled,
              supported: true,
              backend: 'systemd-inhibit',
            }),
          ),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<SystemStatusCard config={config} />);

    const toggle = await screen.findByRole('switch', { name: 'Keep awake' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Prevent sleep and hibernation')).toBeInTheDocument();
    expect(screen.queryByText('Active')).not.toBeInTheDocument();

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByText('Active')).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/system/keep-awake'),
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ enabled: true }),
      }),
    );

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle).toHaveAttribute('aria-checked', 'false');
      expect(screen.queryByText('Active')).not.toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/system/keep-awake'),
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ enabled: false }),
      }),
    );
  });

  it('shows error text when updateKeepAwake rejects and clears it on next refresh', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/system')) {
        return new Response(
          JSON.stringify(
            makeMetrics({
              enabled: false,
              active: false,
              supported: true,
              backend: 'systemd-inhibit',
            }),
          ),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/system/keep-awake') && init?.method === 'PATCH') {
        return new Response(JSON.stringify({ error: 'Network boom' }), { status: 500 });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<SystemStatusCard config={config} />);
    const toggle = await screen.findByRole('switch', { name: 'Keep awake' });

    fireEvent.click(toggle);
    expect(await screen.findByRole('alert')).toHaveTextContent('Network boom');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh PC status' }));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('shows error text when keep awake status contains an error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify(
            makeMetrics({
              enabled: false,
              active: false,
              supported: true,
              backend: 'systemd-inhibit',
              error: 'systemd-inhibit not found',
            }),
          ),
          { status: 200 },
        ),
      ),
    );

    render(<SystemStatusCard config={config} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('systemd-inhibit not found');
    expect(screen.getByRole('switch', { name: 'Keep awake' })).toHaveAttribute('aria-checked', 'false');
  });

  it('disables switch and shows unsupported hint when supported is false', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify(
            makeMetrics({
              enabled: false,
              active: false,
              supported: false,
            }),
          ),
          { status: 200 },
        ),
      ),
    );

    render(<SystemStatusCard config={config} />);

    const toggle = await screen.findByRole('switch', { name: 'Keep awake' });
    expect(toggle).toBeDisabled();
    expect(screen.getByText('Unsupported on this host')).toBeInTheDocument();
  });
});
