import type { ExternalGithubItem } from '@tillr/shared';

export type GhRunner = (args: string[], cwd: string, timeoutMs: number) => Promise<string>;

export type ExternalDecision = 'approved' | 'rejected';

export interface StoredExternalDecision extends ExternalGithubItem {
  decision: ExternalDecision;
  decidedAt: string;
  /** Hash of the title and body the user approved; when it changes, the approval no longer applies. */
  contentHash?: string;
}

/** Persistent per-item decisions, shared by every schedule. */
export interface ExternalDecisionStore {
  get(key: string): StoredExternalDecision | undefined;
  set(item: ExternalGithubItem, decision: ExternalDecision, contentHash?: string): void;
}

/** Resolves the authenticated login; `null` when unknown, which makes every item external. */
export interface GithubIdentity {
  login(cwd: string): Promise<string | null>;
}
