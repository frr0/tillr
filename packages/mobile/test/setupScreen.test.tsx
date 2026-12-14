import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SystemMetricsResponse } from '@shellgui/shared';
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SetupScreen', () => {
  it('displays app version metadata in settings', () => {
    render(<SetupScreen initialConfig={null} onConnected={() => {}} />);

    const versionInfo = screen.getByTestId('version-info');
    expect(versionInfo).toHaveTextContent(/App v\d+\.\d+\.\d+/);
    expect(screen.queryByTestId('system-status-card')).not.toBeInTheDocument();
  });

  it('displays PC status and energy costs when connected and allows updating tariff', async () => {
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
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <SetupScreen
        initialConfig={{ host: '127.0.0.1', port: 7890, token: 'test-token' }}
        onConnected={() => {}}
      />,
    );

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

    fireEvent.click(screen.getByRole('button', { name: 'Impostazioni tariffa' }));
    const tariffInputs = screen.getAllByRole('textbox');
    // The first textbox inside the tariff form has value "0.25"
    const priceInput = tariffInputs.find((el) => (el as HTMLInputElement).value === '0.25')!;
    fireEvent.change(priceInput, { target: { value: '0.30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salva' }));

    await waitFor(() => {
      expect(card).toHaveTextContent('0.3 €/kWh');
    });
  });
});
