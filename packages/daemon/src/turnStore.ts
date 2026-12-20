import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentType, TurnInterruption } from '@shellgui/shared';
import { AGENT_TYPES } from './agents.js';

const MAX_ENTRIES = 200;

export function defaultTurnStorePath(): string {
  return path.join(os.homedir(), '.config', 'shellgui', 'turn-state.json');
}

export interface TurnRecord {
  agent: AgentType;
  conversationId: string;
  /** `in_flight` was written when a turn started and never cleared, so the daemon died mid-turn. */
  state: 'in_flight' | 'interrupted';
  /** Interruption details when state is `interrupted`; otherwise when the turn started. */
  reason?: TurnInterruption['reason'];
  at: string;
}

const AGENTS = new Set<string>(AGENT_TYPES);

function parseRecord(raw: unknown): TurnRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.agent !== 'string' || !AGENTS.has(r.agent)) return null;
  if (typeof r.conversationId !== 'string' || !r.conversationId) return null;
  if (r.state !== 'in_flight' && r.state !== 'interrupted') return null;
  if (typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at))) return null;
  const reason =
    r.reason === 'process_exit' || r.reason === 'daemon_restart' ? r.reason : undefined;
  return {
    agent: r.agent as AgentType,
    conversationId: r.conversationId,
    state: r.state,
    ...(reason ? { reason } : {}),
    at: r.at,
  };
}

/** Turns in flight or cut off, so a daemon restart does not forget them. Tolerates a bad file. */
export class TurnStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string = defaultTurnStorePath()) {}

  private async read(): Promise<TurnRecord[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    try {
      const turns = (JSON.parse(raw) as { turns?: unknown } | null)?.turns;
      if (!Array.isArray(turns)) return [];
      return turns.map(parseRecord).filter((t): t is TurnRecord => t !== null);
    } catch {
      return [];
    }
  }

  async list(): Promise<TurnRecord[]> {
    await this.queue;
    try {
      return await this.read();
    } catch {
      return [];
    }
  }

  /** Replaces the record of that conversation (latest last), or just removes it when null. */
  update(agent: AgentType, conversationId: string, record: TurnRecord | null): Promise<void> {
    const run = this.queue.then(async () => {
      const current = await this.read();
      const next = current.filter((t) => !(t.agent === agent && t.conversationId === conversationId));
      if (!record && next.length === current.length) return;
      if (record) next.push(record);
      const turns = next.slice(-MAX_ENTRIES);
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmpPath = `${this.filePath}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify({ turns }, null, 2) + '\n', { mode: 0o600 });
      await fs.rename(tmpPath, this.filePath);
    });
    this.queue = run.catch(() => {});
    return run;
  }
}
