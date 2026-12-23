import fs from 'node:fs/promises';
import path from 'node:path';
import { tillrConfigDir } from './legacy.js';

const MAX_ENTRIES = 500;

export function defaultChromeChatsPath(): string {
  return path.join(tillrConfigDir(), 'chrome-chats.json');
}

/** Claude conversation ids that have Chrome on, so the setting survives a daemon restart. */
export class ChromeChatStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string = defaultChromeChatsPath()) {}

  private async read(): Promise<string[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    try {
      const chats = (JSON.parse(raw) as { chats?: unknown } | null)?.chats;
      return Array.isArray(chats) ? chats.filter((c): c is string => typeof c === 'string') : [];
    } catch {
      return [];
    }
  }

  async has(conversationId: string): Promise<boolean> {
    await this.queue;
    return (await this.read()).includes(conversationId);
  }

  /** Serialized so that concurrent updates are not lost. Latest entries are kept last. */
  set(conversationId: string, on: boolean): Promise<void> {
    const run = this.queue.then(async () => {
      const current = await this.read();
      const present = current.includes(conversationId);
      if (!on && !present) return;
      if (on && current[current.length - 1] === conversationId) return;
      const next = current.filter((c) => c !== conversationId);
      if (on) next.push(conversationId);
      const chats = next.slice(-MAX_ENTRIES);
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmpPath = `${this.filePath}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify({ chats }, null, 2) + '\n', { mode: 0o600 });
      await fs.rename(tmpPath, this.filePath);
    });
    this.queue = run.catch(() => {});
    return run;
  }
}
