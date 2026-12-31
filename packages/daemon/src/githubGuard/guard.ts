import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import type { ExternalGithubItem, StreamEventPayload } from '@tillr/shared';
import type { McpResolution } from '../tillrMcp/requestRegistry.js';
import { classifyGithubCall, type GithubMutation } from './classify.js';
import { DEFAULT_GH_TIMEOUT_MS, defaultGhRunner } from './gh.js';
import { authorLogin, contentHash, describeItem, isOwnAuthor, itemKey, oneLine, parseItemUrl } from './items.js';
import type { ExternalDecisionStore, GhRunner, GithubIdentity } from './types.js';

export type GitRunner = (args: string[], cwd: string) => Promise<string>;

export type GuardAsk = (
  event: StreamEventPayload & { requestId: string },
  signal: AbortSignal,
) => Promise<McpResolution>;

export interface GuardRequest {
  sessionId: string;
  toolName: string;
  input: unknown;
  cwd: string;
  signal: AbortSignal;
  ask: GuardAsk;
}

export type GuardVerdict = { allowed: true } | { allowed: false; reason: string };

const JSON_FIELDS = 'number,title,body,author,url';
const MAX_COMMAND_CHARS = 1000;
const NEXT_STEP =
  'Leave the item untouched, do not ask again or try another way to change it, and continue with other work.';

const defaultGitRunner: GitRunner = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: 5000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

const GITHUB_REMOTE_RE =
  /^(?:(?:https?|git):\/\/(?:[^/@\s]+@)?github\.com\/|ssh:\/\/(?:[^/@\s]+@)?(?:ssh\.)?github\.com(?::\d+)?\/|(?:[^/@\s]+@)?github\.com:\/?)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

interface Resolved {
  item: ExternalGithubItem;
  own: boolean;
  hash: string;
}

/** Asks the user before a tool call changes an issue or PR opened by someone else. Fails closed. */
export class ExternalGithubGuard {
  private readonly identity: GithubIdentity;
  private readonly store: ExternalDecisionStore;
  private readonly runGh: GhRunner;
  private readonly runGit: GitRunner;
  /** Per session: items and commands that were not approved. */
  private readonly declined = new Map<string, Set<string>>();
  private readonly inFlight = new Map<string, Promise<McpResolution>>();

  constructor(options: {
    identity: GithubIdentity;
    store: ExternalDecisionStore;
    runGh?: GhRunner;
    runGit?: GitRunner;
  }) {
    this.identity = options.identity;
    this.store = options.store;
    this.runGh = options.runGh ?? defaultGhRunner;
    this.runGit = options.runGit ?? defaultGitRunner;
  }

  forgetSession(sessionId: string): void {
    this.declined.delete(sessionId);
  }

  async check(req: GuardRequest): Promise<GuardVerdict> {
    try {
      const mutations = classifyGithubCall(req.toolName, req.input);
      const items = new Map<string, Resolved>();
      const unverified: GithubMutation[] = [];
      for (const mutation of mutations) {
        try {
          for (const found of await this.resolve(mutation, req.cwd)) items.set(found.item.key, found);
        } catch {
          unverified.push(mutation);
        }
      }
      for (const found of items.values()) {
        const actions = [...new Set(mutations.map((m) => m.action))].join(', ');
        const verdict = await this.decide(req, found, actions);
        if (!verdict.allowed) return verdict;
      }
      if (unverified.length > 0) return await this.decideUnknown(req, unverified);
      return { allowed: true };
    } catch (err) {
      return { allowed: false, reason: `The GitHub approval check failed (${oneLine((err as Error).message)}). ${NEXT_STEP}` };
    }
  }

  /** Throws when the target or its author cannot be verified. */
  private async resolve(m: GithubMutation, base: string): Promise<Resolved[]> {
    if (m.kind === 'unknown-item') throw new Error('unknown item');
    if (m.ref?.startsWith('-') || m.repo?.startsWith('-')) throw new Error('unsafe argument');
    const cwd = m.cwd ? path.resolve(base, m.cwd) : base;
    const repo = m.repo ? ['--repo', m.repo] : [];
    const gh = async (args: string[]) => JSON.parse(await this.runGh(args, cwd, DEFAULT_GH_TIMEOUT_MS)) as unknown;
    let found: unknown[];
    if (m.push) {
      const branches = m.ref ? [m.ref] : await this.currentBranches(cwd);
      // The PR may live in the current repo (e.g. the parent of a fork) or in the push destination.
      const repos = [repo, ...(await this.destinations(cwd, m.remote)).map((name) => ['--repo', name])];
      const queries = branches.flatMap((branch) => repos.map(async (flags) => {
        const list = await gh(['pr', 'list', '--state', 'open', '--head', branch, '--json', JSON_FIELDS, ...flags]);
        if (!Array.isArray(list)) throw new Error('unexpected gh output');
        return list as unknown[];
      }));
      const lists = await Promise.all(queries);
      found = lists.flat();
    } else {
      if (m.kind === 'issue' && !m.ref) throw new Error('missing issue');
      found = [await gh([m.kind, 'view', ...(m.ref ? [m.ref] : []), '--json', JSON_FIELDS, ...repo])];
    }
    if (found.length === 0) return [];
    const login = await this.identity.login(cwd);
    return found.map((raw) => {
      const data = (raw ?? {}) as { title?: unknown; body?: unknown; author?: unknown; url?: unknown };
      const url = parseItemUrl(data.url);
      if (!url || typeof data.title !== 'string') throw new Error('unexpected gh output');
      const author = authorLogin(data.author);
      return {
        item: {
          key: itemKey(url.repo, url.number),
          kind: url.kind,
          number: url.number,
          title: data.title,
          ...(author ? { author } : {}),
          url: data.url as string,
        },
        own: isOwnAuthor(data.author, login),
        hash: contentHash(data.title, typeof data.body === 'string' ? data.body : ''),
      };
    });
  }

  /** `owner/repo` of every URL the push goes to; throws when one is not a GitHub repository. */
  private async destinations(cwd: string, given: string | undefined): Promise<string[]> {
    let remote = given;
    if (!remote) {
      try {
        const push = (await this.runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}'], cwd)).trim();
        remote = push.slice(0, push.indexOf('/'));
      } catch {
        // no upstream yet
      }
      remote ||= 'origin';
    }
    if (remote.startsWith('-')) throw new Error('unsafe argument');
    const urls = remote.includes(':')
      ? [remote]
      : (await this.runGit(['remote', 'get-url', '--push', '--all', '--', remote], cwd)).split('\n').filter(Boolean);
    const repos = urls.map((url) => GITHUB_REMOTE_RE.exec(url.trim())?.[1]);
    if (repos.length === 0 || repos.some((name) => !name)) throw new Error('unknown push destination');
    return [...new Set(repos as string[])];
  }

  private async currentBranches(cwd: string): Promise<string[]> {
    const current = (await this.runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).trim();
    if (!current || current === 'HEAD' || current.startsWith('-')) throw new Error('unknown branch');
    const branches = new Set([current]);
    try {
      // The upstream may have another name, e.g. after `gh pr checkout`.
      const push = (await this.runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}'], cwd)).trim();
      const name = push.slice(push.indexOf('/') + 1);
      if (name && !name.startsWith('-')) branches.add(name);
    } catch {
      // no upstream yet
    }
    return [...branches];
  }

  private async decide(req: GuardRequest, { item, own, hash }: Resolved, actions: string): Promise<GuardVerdict> {
    if (own) return { allowed: true };
    const what = describeItem(item);
    const deny = (why: string): GuardVerdict => ({ allowed: false, reason: `${what} was not opened by you: ${why}. ${NEXT_STEP}` });
    const stored = this.store.get(item.key);
    if (stored?.decision === 'rejected') return deny('the user rejected changes to it');
    if (stored?.decision === 'approved' && stored.contentHash === hash) return { allowed: true };
    if (this.declined.get(req.sessionId)?.has(item.key)) return deny('it was not approved in this session');

    const kind = item.kind === 'pr' ? 'PR' : 'issue';
    const event = this.event(req, `${actions} on third-party ${kind} #${item.number}`, [
      `${kind} #${item.number}: ${oneLine(item.title)}`,
      `Author: ${item.author ? `@${item.author}` : 'unknown'}`,
      `URL: ${item.url}`,
      `Action: ${actions}`,
      'Your answer is remembered for this item, in every schedule.',
    ]);
    const share = `${req.sessionId}\0${item.key}\0${hash}`;
    let pending = this.inFlight.get(share);
    const leader = !pending;
    if (!pending) {
      pending = req.ask(event, req.signal).finally(() => this.inFlight.delete(share));
      this.inFlight.set(share, pending);
    }
    const r = await untilAborted(pending, req.signal);
    // The shared prompt died with another call: ask again for this one.
    if (!leader && r.outcome === 'cancelled' && !req.signal.aborted && !this.declined.get(req.sessionId)?.has(item.key)) {
      return this.decide(req, { item, own, hash }, actions);
    }
    if (r.outcome === 'approved') {
      if (leader) this.store.set(item, 'approved', hash);
      return { allowed: true };
    }
    if (r.outcome === 'denied') {
      if (leader) this.store.set(item, 'rejected');
      return deny('the user rejected the request');
    }
    if (!req.signal.aborted) this.decline(req.sessionId, item.key);
    return deny(`the approval request ended without an answer (${r.outcome})`);
  }

  private async decideUnknown(req: GuardRequest, mutations: GithubMutation[]): Promise<GuardVerdict> {
    const actions = [...new Set(mutations.map((m) => m.action))].join(', ');
    const deny: GuardVerdict = {
      allowed: false,
      reason: `The author of the GitHub item affected by ${actions} could not be verified and the call was not approved. ${NEXT_STEP}`,
    };
    const key = `call:${crypto.createHash('sha256').update(JSON.stringify([req.toolName, req.input, req.cwd])).digest('hex')}`;
    if (this.declined.get(req.sessionId)?.has(key)) return deny;
    const event = this.event(req, `${actions}: author not verified`, [
      'tillr could not verify who opened the GitHub issue or PR this call changes.',
      `Action: ${actions}`,
    ]);
    const r = await untilAborted(req.ask(event, req.signal), req.signal);
    if (r.outcome === 'approved') return { allowed: true };
    if (!req.signal.aborted) this.decline(req.sessionId, key);
    return deny;
  }

  private decline(sessionId: string, key: string): void {
    const keys = this.declined.get(sessionId) ?? new Set<string>();
    keys.add(key);
    this.declined.set(sessionId, keys);
  }

  private event(req: GuardRequest, action: string, lines: string[]): StreamEventPayload & { requestId: string } {
    const command = (req.input as { command?: unknown } | null)?.command;
    const call = typeof command === 'string' ? command : `${req.toolName} ${JSON.stringify(req.input)}`;
    const preview = call.length > MAX_COMMAND_CHARS ? `${call.slice(0, MAX_COMMAND_CHARS)}…` : call;
    return {
      type: 'approval_requested',
      requestId: crypto.randomUUID(),
      action,
      details: [...lines, `Command: ${preview}`].join('\n'),
      tool: req.toolName,
      sessionGrantable: false,
      preview,
    };
  }
}

function untilAborted(pending: Promise<McpResolution>, signal: AbortSignal): Promise<McpResolution> {
  if (signal.aborted) return Promise.resolve({ outcome: 'cancelled' });
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve({ outcome: 'cancelled' });
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
