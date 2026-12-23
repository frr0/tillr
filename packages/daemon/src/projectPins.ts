import fs from 'node:fs/promises';
import path from 'node:path';
import { tillrConfigDir } from './legacy.js';

export function defaultProjectPinsPath(): string {
  return path.join(tillrConfigDir(), 'pins.json');
}

/** Pinned project paths, stored on the PC so every client shares them. */
export class ProjectPinStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string = defaultProjectPinsPath()) {}

  async list(): Promise<Set<string>> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
      throw err;
    }
    try {
      const pinned = (JSON.parse(raw) as { pinned?: unknown } | null)?.pinned;
      return new Set(
        Array.isArray(pinned) ? pinned.filter((p): p is string => typeof p === 'string') : [],
      );
    } catch {
      return new Set();
    }
  }

  /** Serialized so that concurrent updates from two clients are not lost. */
  set(projectPath: string, pinned: boolean): Promise<void> {
    const run = this.queue.then(async () => {
      const pins = await this.list();
      if (pins.has(projectPath) === pinned) return;
      if (pinned) pins.add(projectPath);
      else pins.delete(projectPath);
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmpPath = `${this.filePath}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify({ pinned: [...pins] }, null, 2) + '\n', {
        mode: 0o600,
      });
      await fs.rename(tmpPath, this.filePath);
    });
    this.queue = run.catch(() => {});
    return run;
  }
}
