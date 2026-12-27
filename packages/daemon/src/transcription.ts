import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { TranscriptionConfig, TranscriptionInfo, TranscriptionModel } from '@tillr/shared';
import { tillrDataDir } from './legacy.js';

export const MAX_DURATION_SEC = 300;
const SAMPLE_RATE = 16_000;
const BYTES_PER_SEC = SAMPLE_RATE * 2;
/** Room for the RIFF header and any extra chunks on top of the longest accepted clip. */
export const MAX_WAV_BYTES = MAX_DURATION_SEC * BYTES_PER_SEC + 64 * 1024;

export interface AssetSpec {
  url: string;
  size: number;
  sha256: string;
}

export interface TranscriptionAssets {
  engineVersion: string;
  engine: Partial<Record<string, AssetSpec>>;
  models: Record<TranscriptionModel, AssetSpec>;
}

const ENGINE_VERSION = 'b5907';
const ENGINE_BASE = `https://github.com/ggml-org/whisper.cpp/releases/download/${ENGINE_VERSION}`;
const MODEL_BASE = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1';

export const DEFAULT_ASSETS: TranscriptionAssets = {
  engineVersion: ENGINE_VERSION,
  engine: {
    x64: {
      url: `${ENGINE_BASE}/whisper-bin-ubuntu-x64.tar.gz`,
      size: 10_413_708,
      sha256: 'a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd',
    },
    arm64: {
      url: `${ENGINE_BASE}/whisper-bin-ubuntu-arm64.tar.gz`,
      size: 4_623_550,
      sha256: 'da2e86ac058e1db0281167355428665b82c0d92e4506d186a3894bec55ceefef',
    },
  },
  models: {
    base: {
      url: `${MODEL_BASE}/ggml-base-q5_1.bin`,
      size: 59_707_625,
      sha256: '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898',
    },
    small: {
      url: `${MODEL_BASE}/ggml-small-q5_1.bin`,
      size: 190_085_487,
      sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
    },
  },
};

/** An error whose message is safe to show to the user. */
export class TranscriptionError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export interface RunOptions {
  signal: AbortSignal;
  timeoutMs: number;
  maxBytes: number;
}

/** Runs a program without a shell and resolves with its stdout once the process has exited. */
export type ProcessRunner = (file: string, args: string[], options: RunOptions) => Promise<string>;

export class ProcessTimeoutError extends Error {}

export const runProcess: ProcessRunner = (file, args, { signal, timeoutMs, maxBytes }) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Aborted'));
    let timedOut = false;
    const child = execFile(file, args, { maxBuffer: maxBytes, killSignal: 'SIGKILL' }, (err, stdout) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      if (timedOut) reject(new ProcessTimeoutError('Timed out'));
      else if (signal.aborted) reject(new Error('Aborted'));
      // The original error carries the command line and stderr, which may quote the transcript.
      else if (err) reject(new Error('Process failed'));
      else resolve(String(stdout));
    });
    const kill = () => child.kill('SIGKILL');
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal.addEventListener('abort', kill, { once: true });
  });

/** Validates a 16 kHz mono 16-bit PCM WAV file and returns its samples. */
export function parseWav(wav: Buffer): Buffer {
  const invalid = () => new TranscriptionError(400, 'Invalid audio: expected a 16 kHz mono 16-bit PCM WAV file.');
  if (wav.length < 12 || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE') {
    throw invalid();
  }
  let formatSeen = false;
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('latin1', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (size > wav.length - start) throw invalid();
    if (id === 'fmt ') {
      if (
        size < 16 ||
        wav.readUInt16LE(start) !== 1 ||
        wav.readUInt16LE(start + 2) !== 1 ||
        wav.readUInt32LE(start + 4) !== SAMPLE_RATE ||
        wav.readUInt16LE(start + 12) !== 2 ||
        wav.readUInt16LE(start + 14) !== 16
      ) {
        throw invalid();
      }
      formatSeen = true;
    } else if (id === 'data') {
      if (!formatSeen || size % 2 !== 0) throw invalid();
      return wav.subarray(start, start + size);
    }
    offset = start + size + (size % 2);
  }
  throw invalid();
}

function canonicalWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(BYTES_PER_SEC, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const WINDOW_SAMPLES = SAMPLE_RATE / 50;
/** About -52 dBFS: low enough for quiet speech, above the noise floor of a muted input. */
const SPEECH_RMS = 80;
const SPEECH_WINDOWS = 4;

/** True unless at least a few 20 ms windows carry energy above the noise floor. */
export function isSilent(pcm: Buffer): boolean {
  const samples = Math.floor(pcm.length / 2);
  let loud = 0;
  for (let start = 0; start + WINDOW_SAMPLES <= samples; start += WINDOW_SAMPLES) {
    let sum = 0;
    let squares = 0;
    for (let i = start; i < start + WINDOW_SAMPLES; i++) {
      const s = pcm.readInt16LE(i * 2);
      sum += s;
      squares += s * s;
    }
    // Subtracting the mean ignores a constant DC offset.
    const variance = squares / WINDOW_SAMPLES - (sum / WINDOW_SAMPLES) ** 2;
    if (variance > SPEECH_RMS ** 2 && ++loud >= SPEECH_WINDOWS) return false;
  }
  return true;
}

export interface TranscriptionManagerOptions {
  getConfig: () => TranscriptionConfig;
  /** Defaults to `<tillr data dir>/transcription`. */
  baseDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetch?: typeof fetch;
  run?: ProcessRunner;
  assets?: TranscriptionAssets;
  timeoutMs?: number;
  /** Longest wait for response headers or the next chunk of a download. */
  stallTimeoutMs?: number;
}

interface InstallJob {
  abort: AbortController;
  total: number;
  received: number;
  done: Promise<void>;
}

export class TranscriptionManager {
  private readonly getConfig: () => TranscriptionConfig;
  private readonly baseDir: string;
  private readonly tmpDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly fetchImpl: typeof fetch;
  private readonly run: ProcessRunner;
  private readonly assets: TranscriptionAssets;
  private readonly timeoutMs: number;
  private readonly stallTimeoutMs: number;
  private job?: InstallJob;
  private active?: { abort: AbortController; done: Promise<unknown> };
  private lastError?: { model: TranscriptionModel; message: string };
  private closed = false;

  constructor(options: TranscriptionManagerOptions) {
    this.getConfig = options.getConfig;
    this.baseDir = options.baseDir ?? path.join(tillrDataDir(), 'transcription');
    this.tmpDir = path.join(this.baseDir, 'tmp');
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.fetchImpl = options.fetch ?? fetch;
    this.run = options.run ?? runProcess;
    this.assets = options.assets ?? DEFAULT_ASSETS;
    this.timeoutMs = options.timeoutMs ?? 5 * 60_000;
    this.stallTimeoutMs = options.stallTimeoutMs ?? 60_000;
    this.purgeTmp();
  }

  get downloading(): boolean {
    return this.job !== undefined;
  }

  info(): TranscriptionInfo {
    const { model, language, autoSend } = this.getConfig();
    const base = { model, language, autoSend, downloadedBytes: 0, maxDurationSec: MAX_DURATION_SEC };
    if (!this.engineAsset()) return { ...base, state: 'unsupported', downloadBytes: 0 };
    if (this.job) {
      return { ...base, state: 'downloading', downloadBytes: this.job.total, downloadedBytes: this.job.received };
    }
    const missing = this.missingBytes(model);
    if (missing === 0) return { ...base, state: 'ready', downloadBytes: 0 };
    const error = this.lastError?.model === model ? this.lastError.message : undefined;
    return error
      ? { ...base, state: 'failed', downloadBytes: missing, error }
      : { ...base, state: 'not_installed', downloadBytes: missing };
  }

  /** Starts the background download of whatever is missing for the selected model. */
  install(): TranscriptionInfo {
    if (!this.engineAsset()) throw new TranscriptionError(409, 'Local transcription is not supported on this platform.');
    const { model } = this.getConfig();
    const total = this.missingBytes(model);
    if (this.job || this.closed || total === 0) return this.info();
    this.lastError = undefined;
    const job: InstallJob = { abort: new AbortController(), total, received: 0, done: Promise.resolve() };
    this.job = job;
    job.done = this.download(job, model)
      .catch((err: unknown) => {
        if (job.abort.signal.aborted) return;
        const message = err instanceof TranscriptionError ? err.message : 'Download failed. Check the connection and disk space.';
        this.lastError = { model, message };
      })
      .finally(() => {
        this.job = undefined;
      });
    return this.info();
  }

  /** Cancels a running download, or removes the downloaded engine and models. */
  async remove(): Promise<TranscriptionInfo> {
    this.lastError = undefined;
    if (this.job) {
      this.job.abort.abort();
      await this.job.done;
    } else {
      if (this.active) {
        throw new TranscriptionError(409, 'A transcription is running. Try again when it has finished.');
      }
      // Synchronous, so that a concurrent install cannot interleave with the removal.
      for (const entry of [this.engineDir(), path.join(this.baseDir, 'models')]) {
        fs.rmSync(entry, { recursive: true, force: true });
      }
    }
    return this.info();
  }

  async transcribe(wav: Buffer, signal: AbortSignal): Promise<string> {
    const pcm = parseWav(wav);
    if (pcm.length > MAX_DURATION_SEC * BYTES_PER_SEC) {
      throw new TranscriptionError(413, `The recording is too long (maximum ${MAX_DURATION_SEC} seconds).`);
    }
    const { model, language } = this.getConfig();
    if (!this.engineAsset()) throw new TranscriptionError(409, 'Local transcription is not supported on this platform.');
    if (this.closed || this.missingBytes(model) > 0) {
      throw new TranscriptionError(409, 'Local transcription is not installed. Download it in Settings.');
    }
    if (this.active) throw new TranscriptionError(429, 'Another transcription is already running. Try again shortly.');
    const noSpeech = () => new TranscriptionError(422, 'No speech detected in the recording.');
    if (isSilent(pcm)) throw noSpeech();
    if (signal.aborted) throw new TranscriptionError(500, 'Transcription cancelled.');

    const abort = new AbortController();
    const onAbort = () => abort.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    const done = this.runEngine(pcm, model, language, abort.signal);
    this.active = { abort, done };
    try {
      const text = (await done)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' ');
      // Whisper reports non-speech as tags such as [BLANK_AUDIO] or (music).
      if (!text.replace(/\[[^\]]*\]|\([^)]*\)/g, '').trim()) throw noSpeech();
      return text;
    } catch (err) {
      if (err instanceof TranscriptionError) throw err;
      if (err instanceof ProcessTimeoutError) throw new TranscriptionError(504, 'Transcription timed out.');
      throw new TranscriptionError(500, 'Transcription failed.');
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.active = undefined;
    }
  }

  /** Stops the running download and transcription. */
  async close(): Promise<void> {
    this.closed = true;
    this.job?.abort.abort();
    this.active?.abort.abort();
    await Promise.allSettled([this.job?.done, this.active?.done]);
  }

  private async runEngine(pcm: Buffer, model: TranscriptionModel, language: string, signal: AbortSignal): Promise<string> {
    const dir = await this.makeTmpDir('wav-');
    try {
      const file = path.join(dir, 'clip.wav');
      await fsp.writeFile(file, canonicalWav(pcm), { mode: 0o600 });
      const threads = Math.min(6, Math.max(1, Math.floor(os.availableParallelism() / 2)));
      return await this.run(
        this.engineBinary(),
        ['-m', this.modelPath(model), '-f', file, '-l', language, '-t', String(threads), '-np', '-nt'],
        { signal, timeoutMs: this.timeoutMs, maxBytes: 1024 * 1024 },
      );
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  private async download(job: InstallJob, model: TranscriptionModel): Promise<void> {
    const signal = job.abort.signal;
    const dir = await this.makeTmpDir('dl-');
    try {
      if (!fs.existsSync(this.engineBinary())) {
        const archive = path.join(dir, 'engine.tar.gz');
        await this.fetchAsset(this.engineAsset()!, archive, job);
        const unpacked = path.join(dir, 'engine');
        await fsp.mkdir(unpacked);
        try {
          await this.run('tar', ['-xzf', archive, '-C', unpacked, '--strip-components=1'], {
            signal,
            timeoutMs: 60_000,
            maxBytes: 64 * 1024,
          });
        } catch {
          throw new TranscriptionError(500, 'Could not extract the transcription engine.');
        }
        if (!fs.existsSync(path.join(unpacked, 'whisper-cli'))) {
          throw new TranscriptionError(500, 'The engine archive does not contain whisper-cli.');
        }
        signal.throwIfAborted();
        await fsp.rm(this.engineDir(), { recursive: true, force: true });
        await fsp.rename(unpacked, this.engineDir());
      }
      if (!this.hasModel(model)) {
        const file = path.join(dir, 'model.bin');
        await this.fetchAsset(this.assets.models[model], file, job);
        signal.throwIfAborted();
        await fsp.mkdir(path.dirname(this.modelPath(model)), { recursive: true, mode: 0o700 });
        await fsp.rename(file, this.modelPath(model));
      }
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  private async fetchAsset(asset: AssetSpec, dest: string, job: InstallJob): Promise<void> {
    const stall = new AbortController();
    const signal = AbortSignal.any([job.abort.signal, stall.signal]);
    const timer = setTimeout(() => stall.abort(), this.stallTimeoutMs);
    try {
      const res = await this.fetchImpl(asset.url, { signal });
      timer.refresh();
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw new TranscriptionError(500, `Download failed (HTTP ${res.status}).`);
      }
      const hash = crypto.createHash('sha256');
      let size = 0;
      const verify = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          timer.refresh();
          size += chunk.length;
          if (size > asset.size) return callback(new TranscriptionError(500, 'Downloaded file is larger than expected.'));
          hash.update(chunk);
          job.received += chunk.length;
          callback(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
        verify,
        fs.createWriteStream(dest, { mode: 0o600 }),
        { signal },
      );
      if (size !== asset.size || hash.digest('hex') !== asset.sha256) {
        throw new TranscriptionError(500, 'Downloaded file failed verification.');
      }
    } catch (err) {
      if (stall.signal.aborted) throw new TranscriptionError(500, 'Download stalled. Check the connection and try again.');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async makeTmpDir(prefix: string): Promise<string> {
    await fsp.mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    return fsp.mkdtemp(path.join(this.tmpDir, prefix));
  }

  /** Drops partial downloads and audio left behind by a previous run. */
  private purgeTmp(): void {
    try {
      fs.rmSync(this.tmpDir, { recursive: true, force: true });
    } catch {
      console.warn('[transcription] Could not remove leftover temporary files.');
    }
  }

  private engineAsset(): AssetSpec | undefined {
    return this.platform === 'linux' ? this.assets.engine[this.arch] : undefined;
  }

  private engineDir(): string {
    return path.join(this.baseDir, `engine-${this.assets.engineVersion}-${this.arch}`);
  }

  private engineBinary(): string {
    return path.join(this.engineDir(), 'whisper-cli');
  }

  private modelPath(model: TranscriptionModel): string {
    return path.join(this.baseDir, 'models', path.posix.basename(this.assets.models[model].url));
  }

  private hasModel(model: TranscriptionModel): boolean {
    try {
      return fs.statSync(this.modelPath(model)).size === this.assets.models[model].size;
    } catch {
      return false;
    }
  }

  private missingBytes(model: TranscriptionModel): number {
    const engine = fs.existsSync(this.engineBinary()) ? 0 : (this.engineAsset()?.size ?? 0);
    return engine + (this.hasModel(model) ? 0 : this.assets.models[model].size);
  }
}
