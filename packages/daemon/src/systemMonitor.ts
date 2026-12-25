import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { tillrConfigDir } from './legacy.js';
import type {
  PowerReadingSource,
  SystemMetricsResponse,
  UpdateEnergySettingsRequest,
} from '@tillr/shared';

export interface CpuTimes {
  total: number;
  idle: number;
}

export interface HardwareSnapshot {
  hostname: string;
  uptimeSeconds: number;
  cpu: {
    usagePercent: number | null;
    cores: number;
    loadAvg: [number, number, number];
  };
  memory: {
    usedBytes: number;
    totalBytes: number;
    usedPercent: number;
  };
  temperatures: {
    cpuC: number | null;
    gpuC: number | null;
    nvmeC: number | null;
  };
  fanRpm: number | null;
  battery: {
    present: boolean;
    acOnline: boolean | null;
    status: string | null;
    capacityPercent: number | null;
    powerWatts: number | null;
  };
  apuWatts: number | null;
}

export interface LinuxReadOptions {
  procDir?: string;
  hwmonDir?: string;
  powerSupplyDir?: string;
  prevCpuTimes?: CpuTimes | null;
  /** Injectable os.cpus() for hosts without /proc (Windows, macOS) and for tests. */
  cpus?: () => os.CpuInfo[];
  onCpuTimes?: (times: CpuTimes) => void;
}

export interface PersistedEnergyState {
  pricePerKwh: number;
  overheadWatts: number;
  todayKey: string;
  todayKwh: number;
  todaySeconds: number;
  monthKey: string;
  monthKwh: number;
  monthSeconds: number;
}

export interface SystemMonitorOptions {
  statePath?: string;
  sampleIntervalMs?: number;
  maxSampleDeltaSeconds?: number;
  now?: () => Date;
  readHardware?: () => Promise<HardwareSnapshot>;
}

const DEFAULT_PRICE_PER_KWH = 0.25;
const DEFAULT_OVERHEAD_WATTS = 6;
const DEFAULT_FALLBACK_COMPUTE_WATTS = 10;

export function defaultEnergyStatePath(): string {
  return path.join(tillrConfigDir(), 'energy.json');
}

export function parseCpuStatLine(line: string): CpuTimes | null {
  const parts = line.trim().split(/\s+/);
  if (parts[0] !== 'cpu' || parts.length < 5) return null;
  const nums = parts.slice(1).map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const idle = (nums[3] ?? 0) + (nums[4] ?? 0); // idle + iowait
  const total = nums.reduce((acc, v) => acc + v, 0);
  return { total, idle };
}

/** Aggregate CPU times from os.cpus(); portable fallback when /proc/stat is unavailable. */
export function cpuTimesFromOs(cpus: os.CpuInfo[]): CpuTimes | null {
  if (cpus.length === 0) return null;
  let total = 0;
  let idle = 0;
  for (const c of cpus) {
    const t = c.times;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
    idle += t.idle;
  }
  return Number.isFinite(total) && total > 0 ? { total, idle } : null;
}

export function parseMemInfo(raw: string): {
  usedBytes: number;
  totalBytes: number;
  usedPercent: number;
} {
  let totalKb = 0;
  let availableKb: number | null = null;
  let freeKb = 0;

  for (const line of raw.split('\n')) {
    const m = /^(\w+):\s+(\d+)\s+kB/.exec(line.trim());
    if (!m) continue;
    const key = m[1];
    const val = Number(m[2]);
    if (key === 'MemTotal') totalKb = val;
    else if (key === 'MemAvailable') availableKb = val;
    else if (key === 'MemFree') freeKb = val;
  }

  const totalBytes = totalKb > 0 ? totalKb * 1024 : os.totalmem();
  const availBytes =
    availableKb !== null
      ? availableKb * 1024
      : freeKb > 0
        ? freeKb * 1024
        : os.freemem();
  const usedBytes = Math.max(0, totalBytes - availBytes);
  const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
  return { usedBytes, totalBytes, usedPercent };
}

async function readTextSafe(filePath: string): Promise<string | null> {
  try {
    return (await fs.readFile(filePath, 'utf8')).trim();
  } catch {
    return null;
  }
}

async function readNumberSafe(filePath: string): Promise<number | null> {
  const text = await readTextSafe(filePath);
  if (text === null || text === '') return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

export async function readLinuxHardwareSnapshot(
  options: LinuxReadOptions = {},
): Promise<HardwareSnapshot> {
  const procDir = options.procDir ?? '/proc';
  const hwmonDir = options.hwmonDir ?? '/sys/class/hwmon';
  const psDir = options.powerSupplyDir ?? '/sys/class/power_supply';

  // CPU usage from /proc/stat, falling back to os.cpus() deltas (Windows/macOS)
  let cpuUsagePercent: number | null = null;
  const statRaw = await readTextSafe(path.join(procDir, 'stat'));
  let times: CpuTimes | null = null;
  if (statRaw) times = parseCpuStatLine(statRaw.split('\n')[0] ?? '');
  if (!times) {
    try {
      times = cpuTimesFromOs((options.cpus ?? os.cpus)());
    } catch {
      times = null;
    }
  }
  if (times) {
    if (options.prevCpuTimes) {
      const dTotal = times.total - options.prevCpuTimes.total;
      const dIdle = times.idle - options.prevCpuTimes.idle;
      if (dTotal > 0) {
        cpuUsagePercent = Math.round(((dTotal - dIdle) / dTotal) * 1000) / 10;
        cpuUsagePercent = Math.max(0, Math.min(100, cpuUsagePercent));
      }
    }
    options.onCpuTimes?.(times);
  }

  // Memory from /proc/meminfo
  const memRaw = await readTextSafe(path.join(procDir, 'meminfo'));
  const memory = memRaw
    ? parseMemInfo(memRaw)
    : (() => {
        const totalBytes = os.totalmem();
        const usedBytes = Math.max(0, totalBytes - os.freemem());
        return {
          usedBytes,
          totalBytes,
          usedPercent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0,
        };
      })();

  // Uptime from /proc/uptime
  let uptimeSeconds = os.uptime();
  const uptimeRaw = await readTextSafe(path.join(procDir, 'uptime'));
  if (uptimeRaw) {
    const first = Number(uptimeRaw.split(/\s+/)[0]);
    if (Number.isFinite(first) && first >= 0) uptimeSeconds = first;
  }

  // hwmon sensors
  let cpuC: number | null = null;
  let fallbackCpuC: number | null = null;
  let gpuC: number | null = null;
  let nvmeC: number | null = null;
  let fanRpm: number | null = null;
  let apuWatts: number | null = null;

  try {
    const entries = await fs.readdir(hwmonDir);
    for (const entry of entries) {
      const dir = path.join(hwmonDir, entry);
      const name = (await readTextSafe(path.join(dir, 'name')))?.toLowerCase();
      if (!name) continue;

      if (name === 'k10temp' || name === 'coretemp' || name === 'zenpower') {
        const t = await readNumberSafe(path.join(dir, 'temp1_input'));
        if (t !== null && t > 0) cpuC = Math.round((t / 1000) * 10) / 10;
      } else if (name === 'thinkpad' || name === 'acpitz') {
        const t = await readNumberSafe(path.join(dir, 'temp1_input'));
        if (t !== null && t > 0 && fallbackCpuC === null) {
          fallbackCpuC = Math.round((t / 1000) * 10) / 10;
        }
        if (name === 'thinkpad') {
          const fan = await readNumberSafe(path.join(dir, 'fan1_input'));
          if (fan !== null && fan >= 0) fanRpm = Math.round(fan);
        }
      } else if (name === 'amdgpu') {
        const t = await readNumberSafe(path.join(dir, 'temp1_input'));
        if (t !== null && t > 0) gpuC = Math.round((t / 1000) * 10) / 10;
        const p =
          (await readNumberSafe(path.join(dir, 'power1_input'))) ??
          (await readNumberSafe(path.join(dir, 'power1_average')));
        if (p !== null && p > 0) apuWatts = Math.round((p / 1_000_000) * 100) / 100;
      } else if (name === 'nvme') {
        const t = await readNumberSafe(path.join(dir, 'temp1_input'));
        if (t !== null && t > 0 && nvmeC === null) {
          nvmeC = Math.round((t / 1000) * 10) / 10;
        }
      }

      if (fanRpm === null) {
        const fan = await readNumberSafe(path.join(dir, 'fan1_input'));
        if (fan !== null && fan >= 0) fanRpm = Math.round(fan);
      }
    }
  } catch {
    // hwmon unavailable
  }

  if (cpuC === null) cpuC = fallbackCpuC;

  // Power supply (AC + BAT*)
  let acOnline: boolean | null = null;
  let batPresent = false;
  let batStatus: string | null = null;
  let batCapacity: number | null = null;
  let batPowerWatts: number | null = null;

  try {
    const supplies = await fs.readdir(psDir);
    for (const sup of supplies) {
      const dir = path.join(psDir, sup);
      if (sup === 'AC' || sup.startsWith('ADP') || sup.startsWith('ACAD')) {
        const online = await readNumberSafe(path.join(dir, 'online'));
        if (online !== null) acOnline = online === 1;
      } else if (sup.startsWith('BAT')) {
        batPresent = true;
        batStatus = await readTextSafe(path.join(dir, 'status'));
        batCapacity = await readNumberSafe(path.join(dir, 'capacity'));
        const powerNow = await readNumberSafe(path.join(dir, 'power_now'));
        if (powerNow !== null) {
          batPowerWatts = Math.round((powerNow / 1_000_000) * 100) / 100;
        }
      }
    }
  } catch {
    // power_supply unavailable
  }

  const load = os.loadavg();
  return {
    hostname: os.hostname(),
    uptimeSeconds,
    cpu: {
      usagePercent: cpuUsagePercent,
      cores: os.cpus().length,
      loadAvg: [
        Math.round(load[0] * 100) / 100,
        Math.round(load[1] * 100) / 100,
        Math.round(load[2] * 100) / 100,
      ],
    },
    memory,
    temperatures: {
      cpuC,
      gpuC,
      nvmeC,
    },
    fanRpm,
    battery: {
      present: batPresent,
      acOnline,
      status: batStatus,
      capacityPercent: batCapacity,
      powerWatts: batPowerWatts,
    },
    apuWatts,
  };
}

function localDayKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function localMonthKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function estimatePower(
  snap: HardwareSnapshot,
  overheadWatts: number,
): { currentWatts: number; source: PowerReadingSource } {
  if (
    snap.battery.present &&
    snap.battery.status?.toLowerCase() === 'discharging' &&
    snap.battery.powerWatts !== null &&
    snap.battery.powerWatts > 0
  ) {
    return {
      currentWatts: Math.round(snap.battery.powerWatts * 100) / 100,
      source: 'battery-discharge',
    };
  }
  if (snap.apuWatts !== null && snap.apuWatts > 0) {
    return {
      currentWatts: Math.round((snap.apuWatts + overheadWatts) * 100) / 100,
      source: 'apu-ppt',
    };
  }
  return {
    currentWatts: Math.round((DEFAULT_FALLBACK_COMPUTE_WATTS + overheadWatts) * 100) / 100,
    source: 'fallback',
  };
}

export class SystemMonitor {
  private readonly statePath: string;
  private readonly sampleIntervalMs: number;
  private readonly maxSampleDeltaSeconds: number;
  private readonly now: () => Date;
  private readonly readHardwareImpl: () => Promise<HardwareSnapshot>;

  private prevCpuTimes: CpuTimes | null = null;
  private state: PersistedEnergyState | null = null;
  private lastSampleTimeMs: number | null = null;
  private lastPersistTimeMs = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private samplingPromise: Promise<SystemMetricsResponse> | null = null;

  constructor(options: SystemMonitorOptions = {}) {
    this.statePath = options.statePath ?? defaultEnergyStatePath();
    this.sampleIntervalMs = options.sampleIntervalMs ?? 15_000;
    this.maxSampleDeltaSeconds = options.maxSampleDeltaSeconds ?? 120;
    this.now = options.now ?? (() => new Date());
    this.readHardwareImpl =
      options.readHardware ??
      (() =>
        readLinuxHardwareSnapshot({
          prevCpuTimes: this.prevCpuTimes,
          onCpuTimes: (t) => {
            this.prevCpuTimes = t;
          },
        }));
  }

  start(): void {
    if (this.timer) return;
    void this.getMetrics().catch(() => {});
    this.timer = setInterval(() => {
      void this.getMetrics().catch(() => {});
    }, this.sampleIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.state) {
      await this.persistState().catch(() => {});
    }
  }

  private async ensureStateLoaded(nowDate: Date): Promise<PersistedEnergyState> {
    const todayKey = localDayKey(nowDate);
    const monthKey = localMonthKey(nowDate);

    if (!this.state) {
      try {
        const raw = await fs.readFile(this.statePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedEnergyState>;
        this.state = {
          pricePerKwh:
            typeof parsed.pricePerKwh === 'number' && parsed.pricePerKwh >= 0
              ? parsed.pricePerKwh
              : DEFAULT_PRICE_PER_KWH,
          overheadWatts:
            typeof parsed.overheadWatts === 'number' && parsed.overheadWatts >= 0
              ? parsed.overheadWatts
              : DEFAULT_OVERHEAD_WATTS,
          todayKey: typeof parsed.todayKey === 'string' ? parsed.todayKey : todayKey,
          todayKwh: typeof parsed.todayKwh === 'number' && parsed.todayKwh >= 0 ? parsed.todayKwh : 0,
          todaySeconds:
            typeof parsed.todaySeconds === 'number' && parsed.todaySeconds >= 0
              ? parsed.todaySeconds
              : 0,
          monthKey: typeof parsed.monthKey === 'string' ? parsed.monthKey : monthKey,
          monthKwh: typeof parsed.monthKwh === 'number' && parsed.monthKwh >= 0 ? parsed.monthKwh : 0,
          monthSeconds:
            typeof parsed.monthSeconds === 'number' && parsed.monthSeconds >= 0
              ? parsed.monthSeconds
              : 0,
        };
      } catch {
        this.state = {
          pricePerKwh: DEFAULT_PRICE_PER_KWH,
          overheadWatts: DEFAULT_OVERHEAD_WATTS,
          todayKey,
          todayKwh: 0,
          todaySeconds: 0,
          monthKey,
          monthKwh: 0,
          monthSeconds: 0,
        };
      }
    }

    // Roll over day / month if date advanced
    if (this.state.todayKey !== todayKey) {
      this.state.todayKey = todayKey;
      this.state.todayKwh = 0;
      this.state.todaySeconds = 0;
    }
    if (this.state.monthKey !== monthKey) {
      this.state.monthKey = monthKey;
      this.state.monthKwh = 0;
      this.state.monthSeconds = 0;
    }

    return this.state;
  }

  private async persistState(): Promise<void> {
    if (!this.state) return;
    await fs.mkdir(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.statePath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(this.state, null, 2) + '\n', { mode: 0o600 });
    await fs.rename(tmpPath, this.statePath);
    this.lastPersistTimeMs = this.now().getTime();
  }

  private buildResponse(
    snap: HardwareSnapshot,
    state: PersistedEnergyState,
    nowDate: Date,
  ): SystemMetricsResponse {
    const { currentWatts, source } = estimatePower(snap, state.overheadWatts);
    const projectedDayKwh = (currentWatts * 24) / 1000;
    const projectedMonthKwh = projectedDayKwh * 30;

    return {
      timestamp: nowDate.toISOString(),
      hostname: snap.hostname,
      uptimeSeconds: Math.round(snap.uptimeSeconds),
      cpu: snap.cpu,
      memory: snap.memory,
      temperatures: snap.temperatures,
      fanRpm: snap.fanRpm,
      battery: snap.battery,
      power: {
        currentWatts,
        apuWatts: snap.apuWatts,
        overheadWatts: state.overheadWatts,
        source,
      },
      energy: {
        pricePerKwh: state.pricePerKwh,
        todayKey: state.todayKey,
        todayKwh: Math.round(state.todayKwh * 1_000_000) / 1_000_000,
        todayCostEur: Math.round(state.todayKwh * state.pricePerKwh * 10_000) / 10_000,
        todaySeconds: Math.round(state.todaySeconds),
        monthKey: state.monthKey,
        monthKwh: Math.round(state.monthKwh * 1_000_000) / 1_000_000,
        monthCostEur: Math.round(state.monthKwh * state.pricePerKwh * 10_000) / 10_000,
        monthSeconds: Math.round(state.monthSeconds),
        projectedDayCostEur: Math.round(projectedDayKwh * state.pricePerKwh * 1000) / 1000,
        projectedMonthCostEur: Math.round(projectedMonthKwh * state.pricePerKwh * 100) / 100,
      },
    };
  }

  async getMetrics(): Promise<SystemMetricsResponse> {
    if (this.samplingPromise) return this.samplingPromise;

    this.samplingPromise = (async () => {
      const nowDate = this.now();
      const nowMs = nowDate.getTime();
      const state = await this.ensureStateLoaded(nowDate);
      const snap = await this.readHardwareImpl();
      const { currentWatts } = estimatePower(snap, state.overheadWatts);

      if (this.lastSampleTimeMs !== null) {
        const dtSec = (nowMs - this.lastSampleTimeMs) / 1000;
        if (dtSec > 0 && dtSec <= this.maxSampleDeltaSeconds) {
          const kwhDelta = (currentWatts * dtSec) / 3_600_000;
          state.todayKwh += kwhDelta;
          state.todaySeconds += dtSec;
          state.monthKwh += kwhDelta;
          state.monthSeconds += dtSec;
        }
      }
      this.lastSampleTimeMs = nowMs;

      if (nowMs - this.lastPersistTimeMs >= 60_000) {
        await this.persistState().catch(() => {});
      }

      return this.buildResponse(snap, state, nowDate);
    })();

    try {
      return await this.samplingPromise;
    } finally {
      this.samplingPromise = null;
    }
  }

  async updateSettings(req: UpdateEnergySettingsRequest): Promise<SystemMetricsResponse> {
    const nowDate = this.now();
    const state = await this.ensureStateLoaded(nowDate);

    if (typeof req.pricePerKwh === 'number' && Number.isFinite(req.pricePerKwh) && req.pricePerKwh >= 0) {
      state.pricePerKwh = Math.round(req.pricePerKwh * 10000) / 10000;
    }
    if (
      typeof req.overheadWatts === 'number' &&
      Number.isFinite(req.overheadWatts) &&
      req.overheadWatts >= 0
    ) {
      state.overheadWatts = Math.round(req.overheadWatts * 100) / 100;
    }
    if (req.reset === 'today' || req.reset === 'all') {
      state.todayKwh = 0;
      state.todaySeconds = 0;
    }
    if (req.reset === 'month' || req.reset === 'all') {
      state.monthKwh = 0;
      state.monthSeconds = 0;
    }

    await this.persistState();
    const snap = await this.readHardwareImpl();
    this.lastSampleTimeMs = this.now().getTime();
    return this.buildResponse(snap, state, this.now());
  }
}
