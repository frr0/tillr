import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { TranscriptionInfo } from '@tillr/shared';
import { loadOrCreateConfig, normalizeTranscriptionConfig, type DaemonConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import {
  isSilent,
  parseWav,
  ProcessTimeoutError,
  runProcess,
  TranscriptionManager,
  type ProcessRunner,
  type TranscriptionAssets,
  type TranscriptionManagerOptions,
} from '../src/transcription.js';

const token = 'test-secret-token-1234';
const auth = { authorization: `Bearer ${token}` };
const posix = process.platform !== 'win32';

function pcm(seconds: number, amplitude: number): Buffer {
  const buf = Buffer.alloc(Math.round(seconds * 16_000) * 2);
  for (let i = 0; i < buf.length / 2; i++) buf.writeInt16LE(Math.round(amplitude * Math.sin(i / 5)), i * 2);
  return buf;
}

function chunk(id: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(id, 'latin1');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
}

function wav(data: Buffer, fmt: { format?: number; channels?: number; rate?: number; bits?: number } = {}, extra: Buffer[] = []) {
  const { format = 1, channels = 1, rate = 16_000, bits = 16 } = fmt;
  const f = Buffer.alloc(16);
  f.writeUInt16LE(format, 0);
  f.writeUInt16LE(channels, 2);
  f.writeUInt32LE(rate, 4);
  f.writeUInt32LE((rate * channels * bits) / 8, 8);
  f.writeUInt16LE((channels * bits) / 8, 12);
  f.writeUInt16LE(bits, 14);
  const body = Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', f), ...extra, chunk('data', data)]);
  return chunk('RIFF', body);
}

const speech = wav(pcm(1, 8000));
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

describe('transcription helpers', () => {
  it('parses a valid WAV, skipping unknown chunks', () => {
    const data = pcm(0.1, 100);
    expect(parseWav(wav(data, {}, [chunk('LIST', Buffer.from('odd'))])).equals(data)).toBe(true);
  });

  it('rejects malformed or unsupported WAV files', () => {
    const data = pcm(0.1, 100);
    const lyingSize = wav(data);
    lyingSize.writeUInt32LE(0xffffffff, lyingSize.length - data.length - 4);
    for (const bad of [
      Buffer.from('nope'),
      Buffer.from('RIFF0000WAVE'),
      wav(data, { format: 3 }),
      wav(data, { channels: 2 }),
      wav(data, { rate: 44_100 }),
      wav(data, { bits: 8 }),
      wav(Buffer.alloc(3)),
      lyingSize,
      wav(data).subarray(0, 30),
    ]) {
      expect(() => parseWav(bad)).toThrow(/Invalid audio/);
    }
  });

  it('tells silence from quiet speech', () => {
    expect(isSilent(Buffer.alloc(32_000))).toBe(true);
    expect(isSilent(pcm(1, 30))).toBe(true);
    expect(isSilent(Buffer.from(new Int16Array(16_000).fill(2000).buffer))).toBe(true);
    expect(isSilent(pcm(1, 250))).toBe(false);
    expect(isSilent(Buffer.concat([Buffer.alloc(32_000), pcm(0.2, 250)]))).toBe(false);
  });

  it('normalizes the config', () => {
    expect(normalizeTranscriptionConfig(undefined)).toEqual({ model: 'small', language: 'auto', autoSend: true });
    expect(normalizeTranscriptionConfig({ model: 'huge', language: '--help', autoSend: 'yes' })).toEqual({
      model: 'small',
      language: 'auto',
      autoSend: true,
    });
    expect(normalizeTranscriptionConfig({ model: 'base', language: 'it', autoSend: false })).toEqual({
      model: 'base',
      language: 'it',
      autoSend: false,
    });
    expect(normalizeTranscriptionConfig({ model: 'base', language: 'it', autoSend: true })).toEqual({
      model: 'base',
      language: 'it',
      autoSend: true,
    });
  });

  it.skipIf(!posix)('kills the process on abort and on timeout', async () => {
    const abort = new AbortController();
    const running = runProcess('sleep', ['30'], { signal: abort.signal, timeoutMs: 10_000, maxBytes: 100 });
    abort.abort();
    await expect(running).rejects.toThrow('Aborted');
    await expect(
      runProcess('sleep', ['30'], { signal: new AbortController().signal, timeoutMs: 20, maxBytes: 100 }),
    ).rejects.toBeInstanceOf(ProcessTimeoutError);
  });
});

// The engine is only offered on Linux and the fixtures need a POSIX tar.
describe.skipIf(!posix)('transcription routes', () => {
  let tmp: string;
  let baseDir: string;
  let configPath: string;
  let config: DaemonConfig;
  let archive: Buffer;
  let assets: TranscriptionAssets;
  let apps: FastifyInstance[];
  const models = { base: Buffer.from('base-model'), small: Buffer.from('small-model-bytes') };

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-stt-'));
    baseDir = path.join(tmp, 'transcription');
    configPath = path.join(tmp, 'config.json');
    config = { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: tmp };
    apps = [];
    await fs.mkdir(path.join(tmp, 'src', 'top'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'src', 'top', 'whisper-cli'), '#!/bin/sh\n', { mode: 0o755 });
    execFileSync('tar', ['-czf', path.join(tmp, 'e.tgz'), '-C', path.join(tmp, 'src'), 'top']);
    archive = await fs.readFile(path.join(tmp, 'e.tgz'));
    assets = {
      engineVersion: 'test',
      engine: { x64: { url: 'http://x/engine', size: archive.length, sha256: sha(archive) } },
      models: {
        base: { url: 'http://x/base.bin', size: models.base.length, sha256: sha(models.base) },
        small: { url: 'http://x/small.bin', size: models.small.length, sha256: sha(models.small) },
      },
    };
  });

  afterEach(async () => {
    for (const app of apps) await app.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const body = (url: string): Buffer =>
    url.endsWith('engine') ? archive : url.endsWith('base.bin') ? models.base : models.small;
  const okFetch = (async (url: string) => new Response(new Uint8Array(body(url)))) as unknown as typeof fetch;
  /** Extracts with the real tar and answers for whisper-cli. */
  const fakeRun = (whisper: ProcessRunner): ProcessRunner => (file, args, options) =>
    file === 'tar' ? runProcess(file, args, options) : whisper(file, args, options);

  function start(options: Partial<TranscriptionManagerOptions> = {}) {
    const manager = new TranscriptionManager({
      getConfig: () => normalizeTranscriptionConfig(config.transcription),
      baseDir,
      platform: 'linux',
      arch: 'x64',
      assets,
      fetch: okFetch,
      run: fakeRun(async () => ' Hello\n world.\n'),
      ...options,
    });
    const app = buildServer({
      config,
      configPath,
      sessionManager: new SessionManager({} as never, { worktreesRoot: path.join(tmp, 'worktrees') }),
      transcriptionManager: manager,
      disableScheduler: true,
    });
    apps.push(app);
    return { app, manager };
  }

  const info = async (app: FastifyInstance): Promise<TranscriptionInfo> =>
    (await app.inject({ url: '/api/transcription', headers: auth })).json();
  const settle = (manager: TranscriptionManager) => vi.waitFor(() => expect(manager.downloading).toBe(false));
  const install = (app: FastifyInstance) => app.inject({ method: 'POST', url: '/api/transcription/install', headers: auth });
  const transcribe = (app: FastifyInstance, payload: Buffer = speech) =>
    app.inject({ method: 'POST', url: '/api/transcribe', headers: { ...auth, 'content-type': 'audio/wav' }, payload });
  const tmpEntries = () => fsSync.readdirSync(path.join(baseDir, 'tmp'));

  async function installed(options: Partial<TranscriptionManagerOptions> = {}) {
    const server = start(options);
    await install(server.app);
    await settle(server.manager);
    return server;
  }

  it('requires the token', async () => {
    const { app } = start();
    for (const [method, url] of [
      ['GET', '/api/transcription'],
      ['PUT', '/api/transcription/config'],
      ['POST', '/api/transcription/install'],
      ['DELETE', '/api/transcription/install'],
      ['POST', '/api/transcribe'],
    ] as const) {
      expect((await app.inject({ method, url })).statusCode).toBe(401);
    }
  });

  it('persists and validates the config', async () => {
    const { app } = start();
    expect(await info(app)).toMatchObject({ model: 'small', language: 'auto', autoSend: true });
    const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/transcription/config', headers: auth, payload });
    for (const bad of [{ model: 'large' }, { language: 'english' }, { autoSend: 'false' }, { autoSend: 1 }, { extra: 1 }, []]) {
      expect((await put(bad)).statusCode).toBe(400);
    }
    expect((await put({ language: 'it' })).json()).toMatchObject({ model: 'small', language: 'it', autoSend: true });
    expect((await put({ model: 'base' })).json()).toMatchObject({ model: 'base', language: 'it', autoSend: true });
    expect((await put({ autoSend: false })).json()).toMatchObject({ model: 'base', language: 'it', autoSend: false });
    expect(await info(app)).toMatchObject({ model: 'base', language: 'it', autoSend: false });
    expect((await loadOrCreateConfig({ configPath })).transcription).toEqual({ model: 'base', language: 'it', autoSend: false });
  });

  it('reports unsupported platforms', async () => {
    const { app } = start({ platform: 'darwin' });
    expect(await info(app)).toMatchObject({ state: 'unsupported', downloadBytes: 0, maxDurationSec: 300 });
    expect((await install(app)).statusCode).toBe(409);
    expect((await transcribe(app)).statusCode).toBe(409);
  });

  it('installs, becomes ready and can be removed', async () => {
    const { app, manager } = start();
    const total = archive.length + models.small.length;
    expect(await info(app)).toMatchObject({ state: 'not_installed', downloadBytes: total });
    expect((await transcribe(app)).statusCode).toBe(409);
    expect((await install(app)).json()).toMatchObject({ state: 'downloading', downloadBytes: total });
    await settle(manager);
    expect(await info(app)).toMatchObject({ state: 'ready', downloadBytes: 0, downloadedBytes: 0 });
    expect(tmpEntries()).toEqual([]);
    const removed = await app.inject({ method: 'DELETE', url: '/api/transcription/install', headers: auth });
    expect(removed.json()).toMatchObject({ state: 'not_installed', downloadBytes: total });
  });

  it.each([
    ['a checksum mismatch', () => Buffer.alloc(archive.length), /verification/],
    ['an oversized download', () => Buffer.alloc(archive.length + 1), /larger/],
    ['a truncated download', () => Buffer.alloc(1), /verification/],
  ])('fails on %s and leaves no partial file', async (_name, payload, error) => {
    const { app, manager } = await installed({
      fetch: (async () => new Response(new Uint8Array(payload()))) as unknown as typeof fetch,
    });
    const result = await info(app);
    expect(result.state).toBe('failed');
    expect(result.error).toMatch(error);
    expect(tmpEntries()).toEqual([]);
    expect(fsSync.readdirSync(baseDir)).toEqual(['tmp']);
  });

  it('runs one install at a time, blocks model changes and cancels', async () => {
    const stalled = vi.fn(async () => new Response(new ReadableStream()));
    const { app } = start({ fetch: stalled as unknown as typeof fetch });
    await install(app);
    expect((await install(app)).json()).toMatchObject({ state: 'downloading' });
    const change = await app.inject({
      method: 'PUT',
      url: '/api/transcription/config',
      headers: auth,
      payload: { model: 'base' },
    });
    expect(change.statusCode).toBe(409);
    const toggle = await app.inject({
      method: 'PUT',
      url: '/api/transcription/config',
      headers: auth,
      payload: { autoSend: false },
    });
    expect(toggle.statusCode).toBe(200);
    expect(toggle.json()).toMatchObject({ autoSend: false, state: 'downloading' });
    const cancelled = await app.inject({ method: 'DELETE', url: '/api/transcription/install', headers: auth });
    expect(cancelled.json()).toMatchObject({ state: 'not_installed' });
    expect(cancelled.json().error).toBeUndefined();
    expect(stalled).toHaveBeenCalledTimes(1);
    expect(tmpEntries()).toEqual([]);
  });

  it.each([
    ['response headers', ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))))) as unknown],
    ['the next chunk', (async () =>
      new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(1)) }))) as unknown],
  ])('fails a download stalled waiting for %s', async (_name, stalled) => {
    const { app } = await installed({ fetch: stalled as typeof fetch, stallTimeoutMs: 50 });
    const result = await info(app);
    expect(result.state).toBe('failed');
    expect(result.error).toMatch(/stalled/);
    expect(tmpEntries()).toEqual([]);
  });

  it('does not time out a slow download that keeps making progress', async () => {
    const slow = (async (url: string) => {
      const data = body(url);
      const step = Math.ceil(data.length / 6);
      let offset = 0;
      return new Response(
        new ReadableStream({
          async pull(c) {
            await new Promise((r) => setTimeout(r, 40));
            c.enqueue(new Uint8Array(data.subarray(offset, (offset += step))));
            if (offset >= data.length) c.close();
          },
        }),
      );
    }) as unknown as typeof fetch;
    // Each file takes about 240 ms in total, more than the inactivity limit.
    const { app } = await installed({ fetch: slow, stallTimeoutMs: 150 });
    expect(await info(app)).toMatchObject({ state: 'ready' });
  });

  it('does not start the engine for an already cancelled request', async () => {
    const whisper = vi.fn(async () => 'text');
    const { manager } = await installed({ run: fakeRun(whisper) });
    await expect(manager.transcribe(speech, AbortSignal.abort())).rejects.toThrow('cancelled');
    expect(whisper).not.toHaveBeenCalled();
    expect(tmpEntries()).toEqual([]);
  });

  it('stops the download on close and purges leftovers at startup', async () => {
    const { app, manager } = start({ fetch: (async () => new Response(new ReadableStream())) as unknown as typeof fetch });
    await install(app);
    await app.close();
    expect(manager.downloading).toBe(false);
    await fs.mkdir(path.join(baseDir, 'tmp', 'wav-old'), { recursive: true });
    start();
    expect(fsSync.existsSync(path.join(baseDir, 'tmp'))).toBe(false);
  });

  it('transcribes from a private temporary file that is then deleted', async () => {
    let seen: { args: string[]; mode: number; dirMode: number } | undefined;
    const { app } = await installed({
      run: fakeRun(async (_file, args) => {
        const file = args[args.indexOf('-f') + 1]!;
        seen = { args, mode: fsSync.statSync(file).mode & 0o777, dirMode: fsSync.statSync(path.dirname(file)).mode & 0o777 };
        return ' Hello\n world.\n';
      }),
    });
    const res = await transcribe(app);
    expect(res.json()).toEqual({ text: 'Hello world.' });
    expect(seen).toMatchObject({ mode: 0o600, dirMode: 0o700 });
    expect(seen!.args.slice(4, 6)).toEqual(['-l', 'auto']);
    expect(tmpEntries()).toEqual([]);
  });

  it.each([
    ['', 422],
    [' [BLANK_AUDIO]\n', 422],
    [new ProcessTimeoutError(), 504],
    [new Error('secret transcript'), 500],
  ] as const)('maps engine result %s to %i and deletes the audio', async (result, status) => {
    const { app } = await installed({
      run: fakeRun(async () => {
        if (typeof result !== 'string') throw result;
        return result;
      }),
    });
    const res = await transcribe(app);
    expect(res.statusCode).toBe(status);
    expect(res.json().error).not.toContain('secret');
    expect(tmpEntries()).toEqual([]);
  });

  it('rejects bad input, silence and long clips without running the engine', async () => {
    const whisper = vi.fn(async () => 'you');
    const { app } = await installed({ run: fakeRun(whisper) });
    const cases: Array<[Buffer, number]> = [
      [Buffer.from('garbage'), 400],
      [wav(Buffer.alloc(32_000)), 422],
      [wav(pcm(300.1, 0)), 413],
      [Buffer.alloc(11 * 1024 * 1024), 413],
    ];
    for (const [payload, status] of cases) {
      const res = await transcribe(app, payload);
      expect(res.statusCode).toBe(status);
      expect(typeof res.json().error).toBe('string');
    }
    const json = await app.inject({ method: 'POST', url: '/api/transcribe', headers: auth, payload: {} });
    expect(json.statusCode).toBe(400);
    expect(whisper).not.toHaveBeenCalled();
  });

  it('allows one transcription at a time and stops it when the client disconnects', async () => {
    let engineSignal: AbortSignal | undefined;
    const { app } = await installed({
      run: fakeRun((_file, _args, { signal }) => {
        engineSignal = signal;
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Aborted'))));
      }),
    });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = new AbortController();
    const first = fetch(`${url}/api/transcribe`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'audio/wav' },
      body: new Uint8Array(speech),
      signal: client.signal,
    });
    first.catch(() => {});
    await vi.waitFor(() => expect(engineSignal).toBeDefined());
    expect(engineSignal!.aborted).toBe(false);
    expect((await transcribe(app)).statusCode).toBe(429);
    const removal = await app.inject({ method: 'DELETE', url: '/api/transcription/install', headers: auth });
    expect(removal.statusCode).toBe(409);
    expect(removal.json().error).toMatch(/running/);
    expect(await info(app)).toMatchObject({ state: 'ready' });
    client.abort();
    await expect(first).rejects.toThrow();
    await vi.waitFor(() => expect(engineSignal!.aborted).toBe(true));
    await vi.waitFor(() => expect(tmpEntries()).toEqual([]));
  });
});
