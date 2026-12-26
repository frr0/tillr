import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentType } from '@tillr/shared';
import { tillrConfigDir } from './legacy.js';

const MAX_ENTRIES = 500;

export interface BrowserGrantState {
  /** The Browser grant of the chat. */
  enabled: boolean;
  /** A browser call was made: web content is in the context, so the chat keeps asking for approval. */
  used: boolean;
}

interface Entry extends BrowserGrantState {
  key: string;
}

export function defaultBrowserGrantsPath(): string {
  return path.join(tillrConfigDir(), 'browser-chats.json');
}

/**
 * Browser grant of each conversation, so it survives a daemon restart. Unlike other stores, a file
 * that cannot be understood is an error: the callers then keep the grant off and require approvals.
 * Only the latest 500 written conversations are kept; the oldest are forgotten, `used` included.
 */
export class BrowserGrantStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string = defaultBrowserGrantsPath()) {}

  private async read(): Promise<Entry[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const chats = (JSON.parse(raw) as { chats?: unknown } | null)?.chats;
    const valid = (c: unknown): c is Entry => {
      const e = c as Partial<Entry> | null;
      return typeof e?.key === 'string' && typeof e.enabled === 'boolean' && typeof e.used === 'boolean';
    };
    if (!Array.isArray(chats) || !chats.every(valid)) throw new Error('Invalid browser grants file');
    return chats;
  }

  async get(agent: AgentType, conversationId: string): Promise<BrowserGrantState | undefined> {
    await this.queue;
    const found = (await this.read()).find((e) => e.key === `${agent}:${conversationId}`);
    return found ? { enabled: found.enabled, used: found.used } : undefined;
  }

  /** Serialized and atomic. `used` is never cleared once stored. */
  set(agent: AgentType, conversationId: string, state: BrowserGrantState): Promise<void> {
    const key = `${agent}:${conversationId}`;
    const run = this.queue.then(async () => {
      const current = await this.read();
      const previous = current.find((e) => e.key === key);
      const used = state.used || Boolean(previous?.used);
      if (previous ? previous.enabled === state.enabled && previous.used === used : !state.enabled && !used) return;
      const chats = current.filter((e) => e.key !== key);
      if (state.enabled || used) chats.push({ key, enabled: state.enabled, used });
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmpPath = `${this.filePath}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify({ chats: chats.slice(-MAX_ENTRIES) }, null, 2) + '\n', { mode: 0o600 });
      await fs.chmod(tmpPath, 0o600);
      await fs.rename(tmpPath, this.filePath);
    });
    this.queue = run.catch(() => {});
    return run;
  }
}
