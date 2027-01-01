import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ExternalGithubItem } from '@tillr/shared';
import { tillrConfigDir } from '../legacy.js';
import type { ExternalDecision, ExternalDecisionStore, StoredExternalDecision } from './types.js';

/** Decisions in a JSON file. An unreadable file counts as "nothing approved". */
export class FileExternalDecisionStore implements ExternalDecisionStore {
  private items: Map<string, StoredExternalDecision> | undefined;
  private unreadable = false;

  constructor(private readonly filePath = path.join(tillrConfigDir(), 'external-github.json')) {}

  private load(): Map<string, StoredExternalDecision> {
    if (this.items) return this.items;
    const items = new Map<string, StoredExternalDecision>();
    this.unreadable = false;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as { items?: unknown };
      for (const item of Array.isArray(raw?.items) ? (raw.items as StoredExternalDecision[]) : []) {
        if (typeof item?.key === 'string' && (item.decision === 'approved' || item.decision === 'rejected')) {
          const { headSha, ...rest } = item;
          items.set(item.key, typeof headSha === 'string' && headSha ? item : rest);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[tillr] could not read GitHub approvals:', (err as Error).message);
        // Not cached, so a repaired file is picked up again.
        this.unreadable = true;
        return new Map();
      }
    }
    this.items = items;
    return items;
  }

  get(key: string): StoredExternalDecision | undefined {
    return this.load().get(key);
  }

  set(item: ExternalGithubItem, decision: ExternalDecision, hash?: string, headSha?: string): void {
    const { key, kind, number, title, author, url } = item;
    const items = this.load();
    if (this.unreadable) {
      throw new Error(`Cannot save the decision: ${this.filePath} is unreadable. Fix or remove it first.`);
    }
    items.set(key, {
      key,
      kind,
      number,
      title,
      ...(author ? { author } : {}),
      url,
      decision,
      decidedAt: new Date().toISOString(),
      ...(hash ? { contentHash: hash } : {}),
      ...(headSha ? { headSha } : {}),
    });
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, items: [...items.values()] }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
}
