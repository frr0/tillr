import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentType } from '@tillr/shared';
import { tillrConfigDir } from './legacy.js';

const MAX_ENTRIES = 2000;

/** Agents whose CLI keeps the previous model of a resumed conversation when none is passed. */
export const MODEL_RESET_AGENTS: ReadonlySet<AgentType> = new Set<AgentType>(['claude', 'opencode']);

export function defaultModelResetsPath(): string {
  return path.join(tillrConfigDir(), 'model-resets.json');
}

/** Conversations reset to the default model, so the reset survives a daemon restart. */
export class ModelResetStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string = defaultModelResetsPath()) {}

  private async read(): Promise<string[]> {
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.filePath, 'utf8');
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

  async has(agent: AgentType, conversationId: string): Promise<boolean> {
    await this.queue;
    return (await this.read()).includes(`${agent}:${conversationId}`);
  }

  /** Serialized so that concurrent updates are not lost. Latest entries are kept last. */
  set(agent: AgentType, conversationId: string, on: boolean): Promise<void> {
    const key = `${agent}:${conversationId}`;
    const run = this.queue.then(async () => {
      const current = await this.read();
      const present = current.includes(key);
      if (!on && !present) return;
      if (on && current[current.length - 1] === key) return;
      const next = current.filter((c) => c !== key);
      if (on) next.push(key);
      const chats = next.slice(-MAX_ENTRIES);
      await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmpPath = `${this.filePath}.tmp`;
      await fs.promises.writeFile(tmpPath, JSON.stringify({ chats }, null, 2) + '\n', { mode: 0o600 });
      await fs.promises.rename(tmpPath, this.filePath);
    });
    this.queue = run.catch(() => {});
    return run;
  }
}

function usableModel(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.startsWith('-');
}

function settingsModel(file: string): unknown {
  try {
    return (JSON.parse(fs.readFileSync(file, 'utf8')) as { model?: unknown } | null)?.model;
  } catch {
    return undefined;
  }
}

/**
 * The model claude would start a new conversation with. `--model default` selects the account
 * default but ignores the `model` setting, so a configured one has to be resolved here.
 */
export function claudeDefaultModel(
  env: Record<string, string | undefined>,
  cwd: string,
  homeDir: string = os.homedir(),
): string {
  if (usableModel(env.ANTHROPIC_MODEL)) return env.ANTHROPIC_MODEL;
  const userDir = env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude');
  const files = [
    path.join(cwd, '.claude', 'settings.local.json'),
    path.join(cwd, '.claude', 'settings.json'),
    path.join(userDir, 'settings.json'),
  ];
  for (const file of files) {
    const model = settingsModel(file);
    if (usableModel(model)) return model;
  }
  return 'default';
}
