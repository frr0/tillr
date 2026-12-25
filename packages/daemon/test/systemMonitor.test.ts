import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SystemMonitor,
  parseCpuStatLine,
  parseMemInfo,
  cpuTimesFromOs,
  readLinuxHardwareSnapshot,
  type HardwareSnapshot,
} from '../src/systemMonitor.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-sysmon-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeSnapshot(overrides: Partial<HardwareSnapshot> = {}): HardwareSnapshot {
  return {
    hostname: 'test-pc',
    uptimeSeconds: 3600,
    cpu: {
      usagePercent: 25.5,
      cores: 16,
      loadAvg: [0.5, 0.4, 0.3],
    },
    memory: {
      usedBytes: 8 * 1024 ** 3,
      totalBytes: 32 * 1024 ** 3,
      usedPercent: 25,
    },
    temperatures: {
      cpuC: 48.5,
      gpuC: 41.0,
      nvmeC: 32.0,
    },
    fanRpm: 2400,
    battery: {
      present: true,
      acOnline: true,
      status: 'Charging',
      capacityPercent: 80,
      powerWatts: 30,
    },
    apuWatts: 12,
    ...overrides,
  };
}

describe('Linux proc/sys parsers', () => {
  it('parses /proc/stat cpu line and /proc/meminfo', () => {
    const stat = parseCpuStatLine('cpu  100 20 30 400 50 0 0 0 0 0');
    expect(stat).toEqual({ total: 600, idle: 450 });

    const mem = parseMemInfo(
      [
        'MemTotal:       16384000 kB',
        'MemFree:         2000000 kB',
        'MemAvailable:    8192000 kB',
      ].join('\n'),
    );
    expect(mem.totalBytes).toBe(16384000 * 1024);
    expect(mem.usedBytes).toBe((16384000 - 8192000) * 1024);
    expect(mem.usedPercent).toBeCloseTo(50, 1);
  });

  it('reads hwmon and power_supply from a fake sysfs root', async () => {
    const root = await makeTempDir();
    const procDir = path.join(root, 'proc');
    const hwmonDir = path.join(root, 'sys/class/hwmon');
    const psDir = path.join(root, 'sys/class/power_supply');

    await fs.mkdir(procDir, { recursive: true });
    await fs.writeFile(path.join(procDir, 'stat'), 'cpu  100 0 50 850 0 0 0 0 0 0\n');
    await fs.writeFile(
      path.join(procDir, 'meminfo'),
      'MemTotal:       10000000 kB\nMemAvailable:    4000000 kB\n',
    );
    await fs.writeFile(path.join(procDir, 'uptime'), '7200.50 12000.00\n');

    await fs.mkdir(path.join(hwmonDir, 'hwmon1'), { recursive: true });
    await fs.writeFile(path.join(hwmonDir, 'hwmon1/name'), 'k10temp\n');
    await fs.writeFile(path.join(hwmonDir, 'hwmon1/temp1_input'), '51250\n');

    await fs.mkdir(path.join(hwmonDir, 'hwmon2'), { recursive: true });
    await fs.writeFile(path.join(hwmonDir, 'hwmon2/name'), 'amdgpu\n');
    await fs.writeFile(path.join(hwmonDir, 'hwmon2/temp1_input'), '42000\n');
    await fs.writeFile(path.join(hwmonDir, 'hwmon2/power1_input'), '11500000\n');

    await fs.mkdir(path.join(hwmonDir, 'hwmon3'), { recursive: true });
    await fs.writeFile(path.join(hwmonDir, 'hwmon3/name'), 'nvme\n');
    await fs.writeFile(path.join(hwmonDir, 'hwmon3/temp1_input'), '33900\n');

    await fs.mkdir(path.join(hwmonDir, 'hwmon4'), { recursive: true });
    await fs.writeFile(path.join(hwmonDir, 'hwmon4/name'), 'thinkpad\n');
    await fs.writeFile(path.join(hwmonDir, 'hwmon4/fan1_input'), '2650\n');

    await fs.mkdir(path.join(psDir, 'AC'), { recursive: true });
    await fs.writeFile(path.join(psDir, 'AC/online'), '1\n');
    await fs.mkdir(path.join(psDir, 'BAT0'), { recursive: true });
    await fs.writeFile(path.join(psDir, 'BAT0/status'), 'Charging\n');
    await fs.writeFile(path.join(psDir, 'BAT0/capacity'), '62\n');
    await fs.writeFile(path.join(psDir, 'BAT0/power_now'), '28500000\n');

    const snap = await readLinuxHardwareSnapshot({
      procDir,
      hwmonDir,
      powerSupplyDir: psDir,
    });

    expect(snap.uptimeSeconds).toBeCloseTo(7200.5, 1);
    expect(snap.memory.usedPercent).toBeCloseTo(60, 1);
    expect(snap.temperatures.cpuC).toBeCloseTo(51.3, 1);
    expect(snap.temperatures.gpuC).toBeCloseTo(42.0, 2);
    expect(snap.temperatures.nvmeC).toBeCloseTo(33.9, 2);
    expect(snap.fanRpm).toBe(2650);
    expect(snap.apuWatts).toBeCloseTo(11.5, 2);
    expect(snap.battery).toEqual({
      present: true,
      acOnline: true,
      status: 'Charging',
      capacityPercent: 62,
      powerWatts: 28.5,
    });
  });
});

describe('portable (no /proc) snapshot', () => {
  const cpu = (user: number, idle: number) =>
    ({ model: 'x', speed: 1, times: { user, nice: 0, sys: 0, idle, irq: 0 } }) as os.CpuInfo;

  it('computes CPU usage from os.cpus() deltas when /proc is missing', async () => {
    const root = await makeTempDir();
    let prev: { total: number; idle: number } | null = null;
    const read = (cpus: os.CpuInfo[]) =>
      readLinuxHardwareSnapshot({
        procDir: path.join(root, 'no-proc'),
        hwmonDir: path.join(root, 'no-hwmon'),
        powerSupplyDir: path.join(root, 'no-ps'),
        cpus: () => cpus,
        prevCpuTimes: prev,
        onCpuTimes: (t) => {
          prev = t;
        },
      });
    const first = await read([cpu(100, 900), cpu(100, 900)]);
    expect(first.cpu.usagePercent).toBeNull();
    const second = await read([cpu(150, 950), cpu(150, 950)]);
    expect(second.cpu.usagePercent).toBe(50);
    expect(second.memory.totalBytes).toBe(os.totalmem());
    expect(second.battery.present).toBe(false);
  });

  it('degrades to null CPU usage when os.cpus() fails or is empty', async () => {
    const root = await makeTempDir();
    const snap = await readLinuxHardwareSnapshot({
      procDir: path.join(root, 'no-proc'),
      hwmonDir: path.join(root, 'no-hwmon'),
      powerSupplyDir: path.join(root, 'no-ps'),
      cpus: () => {
        throw new Error('boom');
      },
    });
    expect(snap.cpu.usagePercent).toBeNull();
    expect(cpuTimesFromOs([])).toBeNull();
  });
});

describe('SystemMonitor energy accumulation and persistence', () => {
  it('accumulates energy over time, ignores sleep gaps, and rolls over day/month', async () => {
    const dir = await makeTempDir();
    const statePath = path.join(dir, 'energy.json');
    let currentTime = new Date(2026, 11, 14, 10, 0, 0); // Dec 14, 2026 10:00 local

    let snap = makeSnapshot({ apuWatts: 14 }); // + 6W default overhead = 20W
    const monitor = new SystemMonitor({
      statePath,
      now: () => currentTime,
      readHardware: async () => snap,
      maxSampleDeltaSeconds: 120,
    });

    // Initial sample
    const m0 = await monitor.getMetrics();
    expect(m0.power.currentWatts).toBe(20);
    expect(m0.power.source).toBe('apu-ppt');
    expect(m0.energy.todayKwh).toBe(0);

    // Advance 60 seconds -> 20W * 60s / 3,600,000 = 0.0003333... kWh
    currentTime = new Date(2026, 11, 14, 10, 1, 0);
    const m1 = await monitor.getMetrics();
    expect(m1.energy.todaySeconds).toBe(60);
    expect(m1.energy.todayKwh).toBeCloseTo((20 * 60) / 3_600_000, 6);
    expect(m1.energy.monthKwh).toBeCloseTo(m1.energy.todayKwh, 6);
    expect(m1.energy.todayCostEur).toBeCloseTo(m1.energy.todayKwh * 0.25, 4);

    // Simulate a 4-hour suspend gap (exceeds maxSampleDeltaSeconds = 120): should NOT count sleep!
    currentTime = new Date(2026, 11, 14, 14, 1, 0);
    const mAfterSleep = await monitor.getMetrics();
    expect(mAfterSleep.energy.todaySeconds).toBe(60);

    // Next day rollover (Dec 15): today resets, month keeps previous total
    currentTime = new Date(2026, 11, 15, 9, 0, 0);
    const mNextDay = await monitor.getMetrics();
    expect(mNextDay.energy.todayKey).toBe('2026-12-15');
    expect(mNextDay.energy.todayKwh).toBe(0);
    expect(mNextDay.energy.monthKey).toBe('2026-12');
    expect(mNextDay.energy.monthKwh).toBeGreaterThan(0);

    // Next month rollover (Jan 1, 2027): both today and month reset
    currentTime = new Date(2027, 0, 1, 9, 0, 0);
    const mNextMonth = await monitor.getMetrics();
    expect(mNextMonth.energy.todayKey).toBe('2027-01-01');
    expect(mNextMonth.energy.monthKey).toBe('2027-01');
    expect(mNextMonth.energy.monthKwh).toBe(0);

    await monitor.stop();
  });

  it('uses battery discharge watts when discharging on battery', async () => {
    const dir = await makeTempDir();
    const monitor = new SystemMonitor({
      statePath: path.join(dir, 'energy.json'),
      readHardware: async () =>
        makeSnapshot({
          apuWatts: 8,
          battery: {
            present: true,
            acOnline: false,
            status: 'Discharging',
            capacityPercent: 55,
            powerWatts: 15.2,
          },
        }),
    });

    const m = await monitor.getMetrics();
    expect(m.power.source).toBe('battery-discharge');
    expect(m.power.currentWatts).toBeCloseTo(15.2, 2);
    await monitor.stop();
  });

  it('persists settings and supports resetting counters', async () => {
    const dir = await makeTempDir();
    const statePath = path.join(dir, 'energy.json');
    let currentTime = new Date(2026, 11, 14, 10, 0, 0);

    const monitor1 = new SystemMonitor({
      statePath,
      now: () => currentTime,
      readHardware: async () => makeSnapshot({ apuWatts: 10 }),
    });
    await monitor1.getMetrics();
    currentTime = new Date(2026, 11, 14, 10, 1, 0);
    await monitor1.getMetrics();

    const updated = await monitor1.updateSettings({ pricePerKwh: 0.32, overheadWatts: 8 });
    expect(updated.energy.pricePerKwh).toBe(0.32);
    expect(updated.power.overheadWatts).toBe(8);
    expect(updated.power.currentWatts).toBe(18);
    await monitor1.stop();

    // Reload from disk in a fresh instance
    const monitor2 = new SystemMonitor({
      statePath,
      now: () => currentTime,
      readHardware: async () => makeSnapshot({ apuWatts: 10 }),
    });
    const reloaded = await monitor2.getMetrics();
    expect(reloaded.energy.pricePerKwh).toBe(0.32);
    expect(reloaded.power.overheadWatts).toBe(8);
    expect(reloaded.energy.todaySeconds).toBe(60);

    const resetToday = await monitor2.updateSettings({ reset: 'today' });
    expect(resetToday.energy.todayKwh).toBe(0);
    expect(resetToday.energy.todaySeconds).toBe(0);
    expect(resetToday.energy.monthSeconds).toBe(60);

    const resetAll = await monitor2.updateSettings({ reset: 'all' });
    expect(resetAll.energy.monthKwh).toBe(0);
    expect(resetAll.energy.monthSeconds).toBe(0);

    await monitor2.stop();
  });
});
