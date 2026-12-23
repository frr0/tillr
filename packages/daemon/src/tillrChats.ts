import fs from 'node:fs/promises';
import path from 'node:path';
import { tillrConfigDir } from './legacy.js';

const MAX_ENTRIES = 5000;

export function defaultTillrChatsPath(): string {
  return path.join(tillrConfigDir(), 'helm-chats.json');
}

export interface TillrChatsSnapshot {
  /** Epoch ms when the registry was first created. */
  since: number;
  ids: Set<string>;
}

/**
 * Conversation ids that tillr itself started or resumed. Used to tell the user's chats from the
 * ones started by automation, which share the same transcript folders.
 */
export class TillrChatRegistry {
  private queue: Promise<unknown> = Promise.resolve();
  private fallbackSince = Date.now();

  constructor(private readonly filePath: string = defaultTillrChatsPath()) {}

  private async read(): Promise<{ since: number | null; ids: string[] }> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      // Only a missing file is an empty registry; any other error must not lead to an overwrite.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { since: null, ids: [] };
      throw err;
    }
    try {
      const data = JSON.parse(raw) as { since?: unknown; ids?: unknown } | null;
      const since = typeof data?.since === 'number' && Number.isFinite(data.since) ? data.since : null;
      const ids = Array.isArray(data?.ids)
        ? data.ids.filter((c): c is string => typeof c === 'string')
        : [];
      return { since, ids };
    } catch {
      return { since: null, ids: [] };
    }
  }

  private async write(since: number, ids: string[]): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify({ since, ids }, null, 2) + '\n', { mode: 0o600 });
    await fs.rename(tmpPath, this.filePath);
  }

  /** Creates the file on first use so that `since` is stable. Falls back to in-memory if unwritable. */
  snapshot(): Promise<TillrChatsSnapshot> {
    const run = this.queue.then(async () => {
      let current: { since: number | null; ids: string[] };
      try {
        current = await this.read();
      } catch {
        // Unreadable: degrade without touching the file.
        return { since: this.fallbackSince, ids: new Set<string>() };
      }
      if (current.since !== null) return { since: current.since, ids: new Set(current.ids) };
      // Missing or corrupt: start over, keeping any ids that could still be read.
      try {
        await this.write(this.fallbackSince, current.ids);
      } catch {
        // Keep the in-memory value; the next call retries.
      }
      return { since: this.fallbackSince, ids: new Set(current.ids) };
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Serialized so that concurrent updates are not lost. */
  add(conversationId: string): Promise<void> {
    const run = this.queue.then(async () => {
      const current = await this.read();
      if (current.ids[current.ids.length - 1] === conversationId) return;
      const ids = [...current.ids.filter((c) => c !== conversationId), conversationId].slice(
        -MAX_ENTRIES,
      );
      await this.write(current.since ?? this.fallbackSince, ids);
    });
    this.queue = run.catch(() => {});
    return run;
  }
}
