import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentType } from '@tillr/shared';
import { tillrConfigDir } from '../legacy.js';

export function defaultExternalGatePath(): string {
  return path.join(tillrConfigDir(), 'external-github-gate.json');
}

/**
 * Conversations with the GitHub gate on. Only a missing file means "none": any other read error
 * throws, so the caller keeps the gate on and the file is never overwritten.
 */
export class ExternalGateStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string = defaultExternalGatePath()) {}

  private async read(): Promise<string[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const chats = (JSON.parse(raw) as { chats?: unknown } | null)?.chats;
    if (!Array.isArray(chats)) throw new Error('Invalid GitHub gate file');
    return chats.filter((c): c is string => typeof c === 'string');
  }

  async has(agent: AgentType, conversationId: string): Promise<boolean> {
    await this.queue;
    return (await this.read()).includes(`${agent}:${conversationId}`);
  }

  add(agent: AgentType, conversationId: string): Promise<void> {
    const run = this.queue.then(async () => {
      const chats = await this.read();
      const key = `${agent}:${conversationId}`;
      if (chats.includes(key)) return;
      chats.push(key);
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmpPath = `${this.filePath}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify({ chats }, null, 2) + '\n', { mode: 0o600 });
      await fs.rename(tmpPath, this.filePath);
    });
    this.queue = run.catch(() => {});
    return run;
  }
}
