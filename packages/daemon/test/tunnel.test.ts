import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandResult } from '../src/platform/types.js';
import { CLOUDFLARED_ASSETS, TunnelManager, type TunnelManagerOptions } from '../src/tunnel.js';

const binary = Buffer.from('fake cloudflared binary');
const asset = {
  url: 'https://example.test/cloudflared',
  size: binary.length,
  sha256: crypto.createHash('sha256').update(binary).digest('hex'),
};

let dir: string;
let baseDir: string;
let calls: string[][];
let unit: string;
let runCode: number;
let clock: number;
let ready: number;
let hostname: unknown;
let body: () => Response | Promise<Response>;

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });

const run = async (cmd: string, args: string[]): Promise<CommandResult> => {
  calls.push([cmd, ...args]);
  await new Promise((resolve) => setImmediate(resolve));
  if (cmd === 'systemd-run') {
    if (runCode === 0) unit = 'active';
    return { code: runCode, stdout: '', stderr: 'secret output' };
  }
  if (args[1] === 'show') return ok(`${unit}\n`);
  if (args[1] === 'stop') {
    if (unit === 'inactive') return { code: 5, stdout: '', stderr: 'not loaded' };
    unit = 'inactive';
  }
  return ok();
};

const fakeFetch = (async (input: string | URL | Request) => {
  const url = String(input);
  if (url.endsWith('/ready')) return new Response('', { status: ready });
  if (url.endsWith('/quicktunnel')) return Response.json({ hostname });
  return body();
}) as typeof fetch;

function manager(options: TunnelManagerOptions = {}): TunnelManager {
  return new TunnelManager({
    baseDir,
    platform: 'linux',
    arch: 'x64',
    pathEnv: '',
    fetch: fakeFetch,
    run,
    assets: { x64: asset },
    pickPort: async () => 4321,
    now: () => clock,
    probe: async () => true,
    ...options,
  });
}

function fakeBinary(folder: string, mode = 0o755): string {
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'cloudflared');
  fs.writeFileSync(file, binary, { mode });
  return file;
}

const managed = () => path.join(baseDir, 'bin', 'cloudflared-2026.12.2-x64');
const started = () => calls.filter(([cmd]) => cmd === 'systemd-run');

async function settled(tunnel: TunnelManager) {
  for (;;) {
    const status = await tunnel.status();
    if (status.state !== 'downloading') return status;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-tunnel-'));
  baseDir = path.join(dir, 'base');
  calls = [];
  unit = 'inactive';
  runCode = 0;
  clock = 1_000_000;
  ready = 200;
  hostname = 'blue-sky-1.trycloudflare.com';
  body = () => new Response(binary);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('TunnelManager install', () => {
  it('reports unsupported platforms without running anything', async () => {
    for (const options of [{ platform: 'darwin' as const }, { arch: 'ia32' }]) {
      const tunnel = manager(options);
      expect((await tunnel.status()).state).toBe('unsupported');
      await expect(tunnel.install()).rejects.toThrow(/not supported/);
      await expect(tunnel.start(8787)).rejects.toThrow(/not supported/);
      expect((await tunnel.stop()).state).toBe('unsupported');
    }
    expect(calls).toEqual([]);
  });

  it('pins both release assets', () => {
    expect(CLOUDFLARED_ASSETS.x64?.url).toMatch(/2026\.12\.2\/cloudflared-linux-amd64$/);
    expect(CLOUDFLARED_ASSETS.arm64?.url).toMatch(/2026\.12\.2\/cloudflared-linux-arm64$/);
  });

  it('prefers an executable on an absolute PATH entry over the managed copy', async () => {
    fakeBinary(path.join(dir, 'noexec'), 0o644);
    const onPath = fakeBinary(path.join(dir, 'bin'));
    const relative = path.relative(process.cwd(), path.dirname(onPath));
    expect((await manager({ pathEnv: relative }).status()).state).toBe('not_installed');
    await manager({ pathEnv: `${path.join(dir, 'noexec')}:${path.dirname(onPath)}` }).start(8787);
    expect(started()[0]).toContain(onPath);
  });

  it('downloads the managed copy once and makes it executable', async () => {
    let downloads = 0;
    body = () => {
      downloads++;
      return new Response(binary);
    };
    const tunnel = manager();
    expect(await tunnel.status()).toMatchObject({ state: 'not_installed', downloadBytes: binary.length });
    const first = tunnel.install();
    const second = tunnel.install();
    expect((await first).state).toBe('downloading');
    await second;
    expect((await settled(tunnel)).state).toBe('stopped');
    expect(downloads).toBe(1);
    expect(fs.statSync(managed()).mode & 0o777).toBe(0o755);
    await tunnel.start(8787);
    expect(started()[0]).toContain(managed());
  });

  it('reports a checksum mismatch and leaves no binary behind', async () => {
    body = () => new Response(Buffer.alloc(binary.length));
    const tunnel = manager();
    await tunnel.install();
    const status = await settled(tunnel);
    expect(status).toMatchObject({ state: 'not_installed', error: 'Downloaded file failed verification.' });
    expect(fs.existsSync(managed())).toBe(false);
    expect(fs.readdirSync(path.join(baseDir, 'tmp'))).toEqual([]);
  });

  it('cancels a running download, also on close, without touching the tunnel', async () => {
    for (const cancel of [(t: TunnelManager) => t.cancelInstall(), (t: TunnelManager) => t.close()]) {
      body = () => new Response(new ReadableStream({ start: (c) => c.enqueue(binary.subarray(0, 4)) }));
      const tunnel = manager();
      await tunnel.install();
      await cancel(tunnel);
      expect(await tunnel.status()).toMatchObject({ state: 'not_installed', error: undefined });
      expect(fs.existsSync(managed())).toBe(false);
    }
    expect(calls.some((call) => call.includes('stop'))).toBe(false);
  });
});

describe('TunnelManager tunnel', () => {
  let bin: string;
  let tunnel: TunnelManager;
  beforeEach(() => {
    bin = fakeBinary(path.join(dir, 'path'));
    tunnel = manager({ pathEnv: path.dirname(bin) });
  });

  it('starts a transient unit with its own config and persists the ports', async () => {
    expect(await tunnel.start(8787)).toMatchObject({ state: 'ready', url: 'https://blue-sky-1.trycloudflare.com' });
    const config = path.join(baseDir, 'cloudflared.yml');
    expect(started()).toEqual([
      [
        'systemd-run', '--user', '--unit=tillr-tunnel', '--collect', '--quiet',
        '--property=Restart=on-failure', '--property=RestartSec=5', '--',
        bin, 'tunnel', '--no-autoupdate', '--grace-period', '2s', '--config', config,
        '--metrics', '127.0.0.1:4321', '--url', 'http://127.0.0.1:8787',
      ],
    ]);
    expect(fs.readFileSync(config, 'utf8')).toBe('');
    const state = path.join(baseDir, 'tunnel.json');
    expect(JSON.parse(fs.readFileSync(state, 'utf8'))).toEqual({ metricsPort: 4321, daemonPort: 8787, startedAt: clock });
    expect(fs.statSync(state).mode & 0o777).toBe(0o600);
    const reset = calls.findIndex((call) => call.includes('reset-failed'));
    expect(reset).toBeLessThan(calls.findIndex(([cmd]) => cmd === 'systemd-run'));
  });

  it('knows whether it left a tunnel behind', async () => {
    expect(tunnel.hasState()).toBe(false);
    await tunnel.start(8787);
    expect(tunnel.hasState()).toBe(true);
    await tunnel.stop();
    expect(tunnel.hasState()).toBe(false);
  });

  it('stops a tunnel on another port even when the binary is gone', async () => {
    await tunnel.start(8787);
    fs.rmSync(bin);
    await expect(tunnel.start(9999)).rejects.toThrow(/not installed/);
    expect(unit).toBe('inactive');
  });

  it('is rediscovered by a new instance and follows hostname changes', async () => {
    await tunnel.start(8787);
    const next = manager();
    expect((await next.status()).url).toBe('https://blue-sky-1.trycloudflare.com');
    hostname = 'red-sea-2.trycloudflare.com';
    expect((await next.status()).url).toBe('https://red-sea-2.trycloudflare.com');
    await next.start(8787);
    expect(started()).toHaveLength(1);
  });

  it('rejects hostile hostnames', async () => {
    await tunnel.start(8787);
    for (const bad of [
      'evil.com',
      'a.trycloudflare.com.evil.com',
      'x@evil.com',
      'x@a.trycloudflare.com',
      'a.trycloudflare.com/path',
      'a.trycloudflare.com:443',
      'a.b.trycloudflare.com',
      'A.trycloudflare.com',
      'a.trycloudflare.com\n',
      'trycloudflare.com',
      '',
      42,
    ]) {
      hostname = bad;
      expect(await tunnel.status()).toMatchObject({ state: 'starting', url: null });
    }
  });

  it('turns a tunnel without connections into a failure after the timeout', async () => {
    ready = 503;
    expect(await tunnel.start(8787)).toMatchObject({ state: 'starting', url: null });
    clock += 60_001;
    expect(await manager().status()).toMatchObject({ state: 'failed', url: null, downloadBytes: 0 });
    unit = 'failed';
    expect((await tunnel.status()).state).toBe('failed');
  });

  it('restarts when the daemon port changes or the state is corrupt', async () => {
    await tunnel.start(8787);
    await tunnel.start(9000);
    expect(calls.filter((call) => call.includes('stop'))).toHaveLength(1);
    fs.writeFileSync(path.join(baseDir, 'tunnel.json'), 'nope');
    expect((await tunnel.status()).state).toBe('failed');
    await tunnel.start(9000);
    expect(started()).toHaveLength(3);
  });

  it('reports a failed launch without leaking command output', async () => {
    runCode = 1;
    const status = await tunnel.start(8787);
    expect(status).toMatchObject({ state: 'failed', error: 'Could not start the tunnel service.' });
    expect(JSON.stringify(status)).not.toContain('secret');
    expect(fs.existsSync(path.join(baseDir, 'tunnel.json'))).toBe(false);
  });

  it('reports a crashed unit that systemd already collected', async () => {
    await tunnel.start(8787);
    unit = 'inactive';
    clock += 60_001;
    expect(await tunnel.status()).toMatchObject({ state: 'failed', url: null, error: 'The tunnel stopped unexpectedly.' });
    expect((await tunnel.stop()).state).toBe('stopped');
  });

  it('keeps the state of a running tunnel that cannot be stopped', async () => {
    await tunnel.start(8787);
    const stuck = manager({
      run: async (cmd, args) => (args[1] === 'stop' ? { code: 1, stdout: '', stderr: 'denied' } : run(cmd, args)),
    });
    fakeBinary(path.dirname(managed()));
    fs.renameSync(path.join(path.dirname(managed()), 'cloudflared'), managed());
    await expect(stuck.start(9000)).rejects.toThrow('Could not stop the tunnel service.');
    expect((await stuck.status()).state).toBe('ready');
    expect(started()).toHaveLength(1);
  });

  it('rejects invalid ports and a missing binary', async () => {
    await expect(tunnel.start(0)).rejects.toMatchObject({ statusCode: 400 });
    await expect(manager({ baseDir: path.join(dir, 'empty') }).start(8787)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('stops only a tunnel that serves the given port', async () => {
    await tunnel.start(8787);
    await tunnel.stopIfServing(9000);
    expect(unit).toBe('active');
    await tunnel.stopIfServing(8787);
    expect(unit).toBe('inactive');
  });

  it('stops idempotently and removes the state file', async () => {
    await tunnel.start(8787);
    expect((await tunnel.stop()).state).toBe('stopped');
    expect((await tunnel.stop()).state).toBe('stopped');
    expect(fs.existsSync(path.join(baseDir, 'tunnel.json'))).toBe(false);
  });

  it('serializes start and stop', async () => {
    const results = await Promise.all([tunnel.start(8787), tunnel.start(8787), tunnel.stop()]);
    expect(results.map((status) => status.state)).toEqual(['ready', 'ready', 'stopped']);
    expect(started()).toHaveLength(1);
    expect(unit).toBe('inactive');
  });
});

describe('TunnelManager publication', () => {
  let pathEnv: string;
  let probes: { hostname: string; answer: (reachable: boolean) => void }[];
  let tunnel: TunnelManager;
  const probe = (hostname: string) => new Promise<boolean>((answer) => probes.push({ hostname, answer }));
  const answer = async (index: number, reachable: boolean) => {
    probes[index]!.answer(reachable);
    await new Promise((resolve) => setImmediate(resolve));
  };

  beforeEach(() => {
    pathEnv = path.dirname(fakeBinary(path.join(dir, 'path')));
    probes = [];
    tunnel = manager({ pathEnv, probe });
  });

  it('is publishing without a URL until the public address answers, however long it takes', async () => {
    expect(await tunnel.start(8787)).toMatchObject({ state: 'publishing', url: null });
    await answer(0, false);
    clock += 30 * 60_000;
    expect(await tunnel.status()).toMatchObject({ state: 'publishing', url: null });
    await answer(1, true);
    expect(await tunnel.status()).toMatchObject({ state: 'ready', url: 'https://blue-sky-1.trycloudflare.com' });
    clock += 60_000;
    expect((await tunnel.status()).state).toBe('ready');
    expect(probes.map((p) => p.hostname)).toEqual(Array(2).fill('blue-sky-1.trycloudflare.com'));
  });

  it('keeps one probe in flight and at most one every 5 seconds', async () => {
    await tunnel.start(8787);
    clock += 60_000;
    await tunnel.status();
    expect(probes).toHaveLength(1);
    await answer(0, false);
    await tunnel.status();
    expect(probes).toHaveLength(2);
    await answer(1, false);
    clock += 4_999;
    await tunnel.status();
    expect(probes).toHaveLength(2);
    clock += 1;
    await tunnel.status();
    expect(probes).toHaveLength(3);
  });

  it('probes again when the hostname changes, ignoring the late answer for the old one', async () => {
    await tunnel.start(8787);
    hostname = 'red-sea-2.trycloudflare.com';
    expect((await tunnel.status()).state).toBe('publishing');
    await answer(0, true);
    expect((await tunnel.status()).state).toBe('publishing');
    expect(probes[1]!.hostname).toBe('red-sea-2.trycloudflare.com');
    await answer(1, true);
    expect((await tunnel.status()).state).toBe('ready');
  });

  it('ignores a probe that finishes after stop', async () => {
    await tunnel.start(8787);
    await tunnel.stop();
    await answer(0, true);
    expect(await tunnel.start(8787)).toMatchObject({ state: 'publishing', url: null });
    expect(probes).toHaveLength(2);
  });

  it.each([
    [401, 'ready'],
    [429, 'ready'],
    [200, 'publishing'],
    [302, 'publishing'],
    [530, 'publishing'],
    ['error', 'publishing'],
  ])('default probe: %s means %s, without resolving the hostname or sending credentials', async (answered, state) => {
    const get = vi.spyOn(https, 'get').mockImplementation(((_options: unknown, onResponse: (res: unknown) => void) => ({
      on: (_event: string, onError: (err: Error) => void) => {
        if (answered === 'error') onError(new Error('refused'));
        else onResponse({ statusCode: answered, destroy: () => {} });
      },
    })) as unknown as typeof https.get);
    expect((await manager({ pathEnv, probe: undefined }).start(8787)).state).toBe(state);
    expect(get.mock.calls[0]![0]).toMatchObject({
      host: 'trycloudflare.com',
      servername: 'blue-sky-1.trycloudflare.com',
      headers: { Host: 'blue-sky-1.trycloudflare.com' },
      path: '/api/remote-access',
      rejectUnauthorized: true,
    });
    expect(Object.keys((get.mock.calls[0]![0] as { headers: object }).headers)).toEqual(['Host']);
  });
});

describe('TunnelManager start without a binary', () => {
  it('removes the stale state file after stopping the unit', async () => {
    const bin = fakeBinary(path.join(dir, 'path'));
    const tunnel = manager({ pathEnv: path.dirname(bin) });
    await tunnel.start(8787);
    fs.rmSync(bin);
    await expect(tunnel.start(9999)).rejects.toMatchObject({ statusCode: 409 });
    expect(unit).toBe('inactive');
    expect(tunnel.hasState()).toBe(false);
  });

  it('gives 409 when systemctl cannot be queried', async () => {
    const tunnel = manager({ run: async () => ({ code: 1, stdout: '', stderr: 'no bus' }) });
    await expect(tunnel.start(8787)).rejects.toMatchObject({ statusCode: 409 });
  });
});
