import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface AssetSpec {
  url: string;
  size: number;
  sha256: string;
}

/** A failed download; the message is safe to show to the user. */
export class DownloadError extends Error {}

export interface DownloadOptions {
  fetch: typeof fetch;
  signal: AbortSignal;
  /** Longest wait for response headers or the next chunk. */
  stallTimeoutMs: number;
  onBytes?: (bytes: number) => void;
}

/** Downloads `asset` into `dest` (mode 0600), enforcing its exact size and SHA-256. */
export async function downloadAsset(asset: AssetSpec, dest: string, options: DownloadOptions): Promise<void> {
  const stall = new AbortController();
  const signal = AbortSignal.any([options.signal, stall.signal]);
  const timer = setTimeout(() => stall.abort(), options.stallTimeoutMs);
  try {
    const res = await options.fetch(asset.url, { signal });
    timer.refresh();
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new DownloadError(`Download failed (HTTP ${res.status}).`);
    }
    const hash = crypto.createHash('sha256');
    let size = 0;
    const verify = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        timer.refresh();
        size += chunk.length;
        if (size > asset.size) return callback(new DownloadError('Downloaded file is larger than expected.'));
        hash.update(chunk);
        options.onBytes?.(chunk.length);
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
      throw new DownloadError('Downloaded file failed verification.');
    }
  } catch (err) {
    if (stall.signal.aborted) throw new DownloadError('Download stalled. Check the connection and try again.');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
