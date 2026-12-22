import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentType, HarnessEvent, HarnessEventPayload, ImageAttachment } from '@shellgui/shared';
import { isAgentType } from './agents.js';

export function defaultHarnessLogDir(): string {
  return path.join(os.homedir(), '.config', 'shellgui', 'events');
}

const SAFE_ID = /^[A-Za-z0-9._-]+$/;

function isSafeId(id: string): boolean {
  return SAFE_ID.test(id) && id !== '.' && id !== '..' && !id.startsWith('-');
}

const BLOB_HASH = /^[a-f0-9]{64}$/;

/** On-disk shape of an image in a logged `user_message`: the payload lives in the blob store. */
interface StoredImage {
  name: string;
  mimeType: string;
  blobHash: string;
}

/**
 * Contract: only `dehydrate` produces `StoredImage` entries and only `hydrate` (or a caller passing
 * `hydrateImages: false`, which accepts metadata-only images) consumes them. The shared event type keeps
 * `ImageAttachment[]`, so unhydrated reads expose entries with a `blobHash` and no `dataBase64`.
 */
function asLoggedImages(images: Array<ImageAttachment | StoredImage>): ImageAttachment[] {
  return images as unknown as ImageAttachment[];
}

function parseLine(line: string): HarnessEvent | null {
  try {
    const r = JSON.parse(line) as Partial<HarnessEvent> | null;
    if (!r || r.v !== 1 || typeof r.seq !== 'number' || !r.event) return null;
    return r as HarnessEvent;
  } catch {
    return null;
  }
}

async function endsMidLine(file: string): Promise<boolean> {
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(file, 'r');
  } catch {
    return false;
  }
  try {
    const { size } = await fh.stat();
    if (size === 0) return false;
    const buf = Buffer.alloc(1);
    await fh.read(buf, 0, 1, size - 1);
    return buf[0] !== 0x0a;
  } finally {
    await fh.close();
  }
}

/**
 * Canonical append-only event log: one JSONL file per conversation under
 * `<root>/<agent>/<id>.jsonl`. Raw events are stored un-coalesced.
 */
export class HarnessEventLog {
  private readonly nextSeq = new Map<string, number>();
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly root: string = defaultHarnessLogDir()) {}

  /**
   * Content-addressed blob store shared by every log under this root (`<root>/blobs/<sha256>`, raw bytes).
   * Identical images are stored once, and forks/rewinds reference the same hash instead of copying files.
   * Blobs are never garbage-collected.
   */
  private blobPath(hash: string): string {
    return path.join(this.root, 'blobs', hash);
  }

  private async putBlob(dataBase64: string): Promise<string> {
    const bytes = Buffer.from(dataBase64, 'base64');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const file = this.blobPath(hash);
    try {
      await fs.access(file);
      return hash;
    } catch {
      /* not stored yet */
    }
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, bytes, { mode: 0o600 });
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
    return hash;
  }

  /** Replaces inline image payloads of a `user_message` with blob references. Falls back to inline on write errors. */
  private async dehydrate(event: HarnessEventPayload): Promise<HarnessEventPayload> {
    if (event.type !== 'user_message' || !event.images?.length) return event;
    const images = await Promise.all(
      event.images.map(async (img) => {
        if (typeof img.dataBase64 !== 'string' || !img.dataBase64) return img;
        try {
          const stored: StoredImage = { name: img.name, mimeType: img.mimeType, blobHash: await this.putBlob(img.dataBase64) };
          return stored;
        } catch (err) {
          console.warn('[harness-log] image blob write failed, inlining:', err);
          return img;
        }
      }),
    );
    return { ...event, images: asLoggedImages(images) };
  }

  /** Inverse of `dehydrate`; legacy events that inline `dataBase64` pass through unchanged. */
  private async hydrate(rec: HarnessEvent): Promise<HarnessEvent> {
    const ev = rec.event;
    if (ev.type !== 'user_message' || !ev.images?.length) return rec;
    const images = await Promise.all(
      (ev.images as Array<ImageAttachment | StoredImage>).map(async (img) => {
        if (!('blobHash' in img) || typeof img.blobHash !== 'string') return img as ImageAttachment;
        let dataBase64 = '';
        const where = `${rec.agent}/${rec.conversationId} seq ${rec.seq}`;
        if (BLOB_HASH.test(img.blobHash)) {
          try {
            dataBase64 = (await fs.readFile(this.blobPath(img.blobHash))).toString('base64');
          } catch (err) {
            console.warn(`[harness-log] ${where}: image blob ${img.blobHash} unreadable, returning empty data:`, (err as Error).message);
          }
        } else {
          console.warn(`[harness-log] ${where}: invalid image blob hash, returning empty data`);
        }
        return { name: img.name, mimeType: img.mimeType, dataBase64 };
      }),
    );
    return { ...rec, event: { ...ev, images } };
  }

  private filePath(agent: string, conversationId: string): string {
    if (!isAgentType(agent)) throw new Error(`Invalid agent: ${agent}`);
    if (!isSafeId(conversationId)) throw new Error(`Invalid conversation id: ${conversationId}`);
    return path.join(this.root, agent, `${conversationId}.jsonl`);
  }

  private enqueue<T>(file: string, task: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(file) ?? Promise.resolve()).then(task);
    const tail = run.catch(() => {});
    this.queues.set(file, tail);
    void tail.then(() => {
      if (this.queues.get(file) === tail) this.queues.delete(file);
    });
    return run;
  }

  private async readFile(file: string): Promise<HarnessEvent[]> {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    return raw
      .split('\n')
      .filter((l) => l.trim())
      .map(parseLine)
      .filter((e): e is HarnessEvent => e !== null);
  }

  /** Resolves to the conversation sequence when written; failures are logged and resolve undefined. */
  append(
    agent: AgentType,
    conversationId: string,
    sessionId: string,
    event: HarnessEventPayload,
    ts: number = Date.now(),
    sessionSeq?: number,
  ): Promise<number | undefined> {
    let file: string;
    try {
      file = this.filePath(agent, conversationId);
    } catch (err) {
      console.warn(`[harness-log] skipped event: ${(err as Error).message}`);
      return Promise.resolve(undefined);
    }
    const id = randomUUID();
    return this.enqueue(file, async () => {
      event = await this.dehydrate(event);
      let seq = this.nextSeq.get(file);
      let prefix = '';
      if (seq === undefined) {
        const events = await this.readFile(file);
        seq = (events.length ? events[events.length - 1].seq : 0) + 1;
        // A crash can leave a truncated last line; start the next record on a fresh line.
        if (await endsMidLine(file)) prefix = '\n';
      }
      const record: HarnessEvent = {
        v: 1,
        id,
        seq,
        ...(sessionSeq !== undefined ? { sessionSeq } : {}),
        ts,
        agent,
        conversationId,
        sessionId,
        event,
      };
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.appendFile(file, prefix + JSON.stringify(record) + '\n', { mode: 0o600 });
      this.nextSeq.set(file, seq + 1);
      return seq;
    }).catch((err) => {
      this.nextSeq.delete(file);
      console.warn(`[harness-log] append failed for ${agent}/${conversationId}:`, err);
      return undefined;
    });
  }

  async flush(): Promise<void> {
    while (this.queues.size) await Promise.all([...this.queues.values()]);
  }

  async read(
    agent: AgentType,
    conversationId: string,
    opts: { sinceSeq?: number; limit?: number; hydrateImages?: boolean } = {},
  ): Promise<HarnessEvent[]> {
    const file = this.filePath(agent, conversationId);
    await this.queues.get(file);
    let events = await this.readFile(file);
    if (opts.sinceSeq !== undefined) events = events.filter((e) => e.seq > opts.sinceSeq!);
    if (opts.limit !== undefined) events = events.slice(0, opts.limit);
    // Image payloads are loaded from the blob store unless the caller only needs names/metadata.
    return opts.hydrateImages === false ? events : Promise.all(events.map((e) => this.hydrate(e)));
  }

  private headPath(agent: string, conversationId: string): string {
    return this.filePath(agent, conversationId).replace(/\.jsonl$/, '.head');
  }

  /**
   * Persists that `conversationId` currently continues in the forked log `headId` (atomic write).
   * `chainId` pins the checkpoint chain, which cannot be derived from an empty fork.
   */
  async setHead(agent: AgentType, conversationId: string, headId: string, chainId?: string): Promise<void> {
    if (!isSafeId(headId)) throw new Error(`Invalid conversation id: ${headId}`);
    if (chainId !== undefined && !isSafeId(chainId)) throw new Error(`Invalid chain id: ${chainId}`);
    const file = this.headPath(agent, conversationId);
    await this.enqueue(file, async () => {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmp, JSON.stringify({ head: headId, ...(chainId ? { chainId } : {}) }) + '\n', { mode: 0o600 });
        await fs.rename(tmp, file);
      } catch (err) {
        await fs.unlink(tmp).catch(() => {});
        throw err;
      }
    });
  }

  /**
   * Follows persisted fork pointers from `conversationId` to the latest log. Returns the id unchanged
   * when there is no (valid) pointer; `chainId` is the pinned checkpoint chain, if any.
   */
  async resolveHeadInfo(agent: AgentType, conversationId: string): Promise<{ headId: string; chainId?: string }> {
    let current = conversationId;
    let chainId: string | undefined;
    const seen = new Set<string>();
    while (!seen.has(current)) {
      seen.add(current);
      const file = this.headPath(agent, current);
      await this.queues.get(file);
      let raw: string;
      try {
        raw = (await fs.readFile(file, 'utf8')).trim();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw err;
      }
      let next: unknown = raw;
      let pinned: unknown;
      if (raw.startsWith('{')) {
        try {
          const parsed = JSON.parse(raw) as { head?: unknown; chainId?: unknown };
          next = parsed.head;
          pinned = parsed.chainId;
        } catch {
          break;
        }
      }
      if (typeof next !== 'string' || !isSafeId(next)) break;
      if (typeof pinned === 'string' && isSafeId(pinned)) chainId = pinned;
      current = next;
    }
    return { headId: current, ...(chainId ? { chainId } : {}) };
  }

  async resolveHead(agent: AgentType, conversationId: string): Promise<string> {
    return (await this.resolveHeadInfo(agent, conversationId)).headId;
  }

  /** Copies events with seq <= upToSeq into a new conversation log. Fails if the target exists. */
  async fork(
    agent: AgentType,
    srcConversationId: string,
    upToSeq: number,
    dstConversationId: string,
  ): Promise<void> {
    const dst = this.filePath(agent, dstConversationId);
    const events = (await this.read(agent, srcConversationId, { hydrateImages: false })).filter((e) => e.seq <= upToSeq);
    await this.enqueue(dst, async () => {
      await fs.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
      const body = events
        .map((e) => JSON.stringify({ ...e, conversationId: dstConversationId }) + '\n')
        .join('');
      await fs.writeFile(dst, body, { mode: 0o600, flag: 'wx' });
      this.nextSeq.delete(dst);
    });
  }
}
