import type {
  ExternalGithubItem,
  ScheduleAction,
  ScheduleIssueSkipReason,
  ScheduleIssueWorkerConfig,
  ScheduleSkippedIssue,
} from '@tillr/shared';
import {
  authorLogin,
  buildExternalGithubGuardrail,
  contentHash,
  createGithubIdentity,
  DEFAULT_GH_TIMEOUT_MS,
  defaultGhRunner,
  FileExternalDecisionStore,
  isOwnAuthor,
  itemKey,
  oneLine,
  parseItemUrl,
  type ExternalDecisionStore,
  type GhRunner,
  type GithubIdentity,
} from '../githubGuard/index.js';
import type { QuotaPacedPreflightHook } from './scheduler.js';

export const DEFAULT_NO_ISSUE_RETRY_MS = 60 * 60 * 1000;
export const NO_ELIGIBLE_ISSUES_CODE = 'no_eligible_issues';
export const MAX_ISSUE_BODY_CHARS = 16_000;
export const GH_REPO_REGEX = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;
export const EXTERNAL_APPROVAL_CODE = 'external_approval_required';
const MAX_GH_ERROR_RETRY_MS = 5 * 60 * 1000;
const MAX_GH_ERROR_CHARS = 240;
// The list is persisted with the job status, so keep it small.
const MAX_SKIPPED_ISSUES = 20;
const MAX_SKIPPED_TITLE_CHARS = 120;

const ISSUE_LIST_FIELDS = 'number,title,body,url,labels,assignees,milestone,createdAt,author';
const PR_LIST_FIELDS = 'number,title,body,headRefName,closingIssuesReferences,author,url';

const PR_TITLE_ISSUE_RE = /(?:^|[^\w])#(\d+)\b/g;
const PR_BODY_ISSUE_RE =
  /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|part\s+of|refs?|references?|for)\s*:?\s+#(\d+)\b/gi;
const PR_BRANCH_DATE_RE = /\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g;
const PR_BRANCH_ISSUE_KEYWORD_RE = /(?<=^|[-_/])issue[-_/](\d+)(?=[-_/]|$)/gi;
const PR_BRANCH_CONVENTIONAL_RE =
  /(?:^|\/)(?:feat|fix|bug|refactor|perf|docs|test|style|chore)\/(\d+)(?:[-_/]|$)/gi;
const PR_BRANCH_LEADING_NUM_RE = /^(\d+)(?:[-_]|$)/;
const TEMPLATE_TOKEN_RE = /\{\{(number|title|body|url|labels)\}\}/g;

export interface GhIssueLabel {
  name: string;
}

export interface GhIssueAssignee {
  login: string;
}

export interface GhIssueMilestone {
  title: string;
}

export interface GhOpenIssue {
  number: number;
  title: string;
  body?: string | null;
  url: string;
  labels?: GhIssueLabel[];
  assignees?: GhIssueAssignee[];
  milestone?: GhIssueMilestone | null;
  createdAt: string;
  author?: GhIssueAssignee | null;
}

export interface GhOpenPr {
  number: number;
  title?: string | null;
  body?: string | null;
  headRefName?: string | null;
  closingIssuesReferences?: Array<{ number: number }> | null;
  author?: GhIssueAssignee | null;
  url?: string;
}

export type { GhRunner };

export interface IssueSelectionResult {
  selected: GhOpenIssue | null;
  totalOpen: number;
  skippedCount: number;
  eligibleCount: number;
  /** Per-cause tally of skipped issues (an issue is counted once, under its first matching cause). */
  skipReasons: Partial<Record<IssueSkipReason, number>>;
  skippedIssues: ScheduleSkippedIssue[];
}

export type IssueSkipReason = ScheduleIssueSkipReason;

const SKIP_REASON_LABELS: Record<IssueSkipReason, string> = {
  excluded: 'excluded by number',
  in_flight: 'already taken by another chat',
  open_pr: 'with an open PR',
  labels: 'not matching labels',
  keywords: 'with an excluded keyword',
  assignee: 'not matching assignee',
  milestone: 'not matching milestone',
  rejected: 'rejected by you',
};

/** Human-readable breakdown such as "2 with an open PR, 1 not matching labels". */
export function formatSkipReasons(reasons: Partial<Record<IssueSkipReason, number>>): string {
  return (Object.keys(SKIP_REASON_LABELS) as IssueSkipReason[])
    .filter((k) => (reasons[k] ?? 0) > 0)
    .map((k) => `${reasons[k]} ${SKIP_REASON_LABELS[k]}`)
    .join(', ');
}

export function isIssueWorkerEnabled(
  action: ScheduleAction,
): action is Extract<ScheduleAction, { kind: 'new_session' }> & {
  issueWorker: ScheduleIssueWorkerConfig;
} {
  return (
    action.kind === 'new_session' &&
    action.issueWorker !== undefined &&
    action.issueWorker.enabled !== false
  );
}

function addPositiveIssueNumber(target: Set<number>, raw: unknown): void {
  const num = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
  if (Number.isSafeInteger(num) && num > 0) {
    target.add(num);
  }
}

export function extractLinkedIssueNumbersFromPrs(prs: GhOpenPr[]): Set<number> {
  const linked = new Set<number>();

  for (const pr of prs) {
    if (Array.isArray(pr.closingIssuesReferences)) {
      for (const ref of pr.closingIssuesReferences) {
        if (ref && typeof ref === 'object') {
          addPositiveIssueNumber(linked, ref.number);
        }
      }
    }

    if (typeof pr.title === 'string' && pr.title.length > 0) {
      PR_TITLE_ISSUE_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = PR_TITLE_ISSUE_RE.exec(pr.title)) !== null) {
        addPositiveIssueNumber(linked, match[1]);
      }
    }

    if (typeof pr.body === 'string' && pr.body.length > 0) {
      PR_BODY_ISSUE_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = PR_BODY_ISSUE_RE.exec(pr.body)) !== null) {
        addPositiveIssueNumber(linked, match[1]);
      }
    }

    if (typeof pr.headRefName === 'string' && pr.headRefName.length > 0) {
      const sanitizedBranch = pr.headRefName.replace(PR_BRANCH_DATE_RE, '');
      PR_BRANCH_ISSUE_KEYWORD_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = PR_BRANCH_ISSUE_KEYWORD_RE.exec(sanitizedBranch)) !== null) {
        addPositiveIssueNumber(linked, match[1]);
      }
      PR_BRANCH_CONVENTIONAL_RE.lastIndex = 0;
      while ((match = PR_BRANCH_CONVENTIONAL_RE.exec(sanitizedBranch)) !== null) {
        addPositiveIssueNumber(linked, match[1]);
      }
      const leadingMatch = PR_BRANCH_LEADING_NUM_RE.exec(sanitizedBranch);
      if (leadingMatch) {
        addPositiveIssueNumber(linked, leadingMatch[1]);
      }
    }
  }

  return linked;
}

export function selectNextIssue(
  issues: GhOpenIssue[],
  openPrs: GhOpenPr[],
  config: ScheduleIssueWorkerConfig,
  inFlightIssueNumbers?: ReadonlySet<number>,
): IssueSelectionResult {
  const totalOpen = issues.length;
  const skipWithOpenPr = config.skipWithOpenPr !== false;
  const linkedByPr = new Map<number, number>();
  for (const pr of skipWithOpenPr ? openPrs : []) {
    for (const number of extractLinkedIssueNumbersFromPrs([pr])) {
      if (!linkedByPr.has(number)) linkedByPr.set(number, pr.number);
    }
  }
  const excludeNumbers = new Set(config.excludeNumbers ?? []);
  const includeLabels = (config.includeLabels ?? [])
    .map((l) => l.trim().toLowerCase())
    .filter(Boolean);
  const includeLabelSet = new Set(includeLabels);
  const excludeLabelSet = new Set(
    (config.excludeLabels ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean),
  );
  const excludeKeywords = (config.excludeKeywords ?? [])
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
  const assigneeFilter = config.assignee?.trim().toLowerCase() || undefined;
  const milestoneFilter = config.milestone?.trim().toLowerCase() || undefined;

  const eligible: GhOpenIssue[] = [];
  const skipReasons: Partial<Record<IssueSkipReason, number>> = {};
  const skippedIssues: ScheduleSkippedIssue[] = [];
  const skip = (issue: GhOpenIssue, reason: IssueSkipReason): void => {
    skipReasons[reason] = (skipReasons[reason] ?? 0) + 1;
    const prNumber = reason === 'open_pr' ? linkedByPr.get(issue.number) : undefined;
    skippedIssues.push(toSkippedIssue(issue, reason, prNumber));
  };
  for (const issue of issues) {
    if (excludeNumbers.has(issue.number)) {
      skip(issue, 'excluded');
      continue;
    }
    if (inFlightIssueNumbers?.has(issue.number)) {
      skip(issue, 'in_flight');
      continue;
    }
    if (linkedByPr.has(issue.number)) {
      skip(issue, 'open_pr');
      continue;
    }

    const issueLabels = (issue.labels ?? [])
      .map((l) => (typeof l?.name === 'string' ? l.name.trim().toLowerCase() : ''))
      .filter(Boolean);

    if (includeLabelSet.size > 0 && !issueLabels.some((l) => includeLabelSet.has(l))) {
      skip(issue, 'labels');
      continue;
    }
    if (excludeLabelSet.size > 0 && issueLabels.some((l) => excludeLabelSet.has(l))) {
      skip(issue, 'labels');
      continue;
    }

    if (excludeKeywords.length > 0) {
      const haystack = `${issue.title ?? ''}\n${issue.body ?? ''}`.toLowerCase();
      if (excludeKeywords.some((kw) => haystack.includes(kw))) {
        skip(issue, 'keywords');
        continue;
      }
    }

    if (assigneeFilter) {
      const assignees = issue.assignees ?? [];
      if (assigneeFilter === 'none') {
        if (assignees.length > 0) {
          skip(issue, 'assignee');
          continue;
        }
      } else if (
        !assignees.some(
          (a) => typeof a?.login === 'string' && a.login.trim().toLowerCase() === assigneeFilter,
        )
      ) {
        skip(issue, 'assignee');
        continue;
      }
    }

    if (milestoneFilter) {
      const milestoneTitle =
        typeof issue.milestone?.title === 'string'
          ? issue.milestone.title.trim().toLowerCase()
          : undefined;
      if (milestoneTitle !== milestoneFilter) {
        skip(issue, 'milestone');
        continue;
      }
    }

    eligible.push(issue);
  }

  const direction = config.order === 'newest' ? -1 : 1;
  eligible.sort((a, b) => {
    const timeA = Date.parse(a.createdAt);
    const timeB = Date.parse(b.createdAt);
    const validA = Number.isFinite(timeA);
    const validB = Number.isFinite(timeB);
    if (validA && validB && timeA !== timeB) {
      return (timeA - timeB) * direction;
    }
    if (validA !== validB) {
      return validA ? -1 : 1;
    }
    return (a.number - b.number) * direction;
  });

  return {
    selected: eligible[0] ?? null,
    totalOpen,
    skippedCount: totalOpen - eligible.length,
    eligibleCount: eligible.length,
    skipReasons,
    skippedIssues,
  };
}

function toSkippedIssue(
  issue: GhOpenIssue,
  reason: IssueSkipReason,
  prNumber?: number,
): ScheduleSkippedIssue {
  return {
    number: issue.number,
    title: oneLine(issue.title ?? '').slice(0, MAX_SKIPPED_TITLE_CHARS),
    reason,
    ...(prNumber !== undefined ? { prNumber } : {}),
  };
}

export function buildIssueWorkerPrompt(
  issue: GhOpenIssue,
  basePrompt: string,
  config: ScheduleIssueWorkerConfig,
): string {
  const rawBody = issue.body ?? '';
  const body =
    rawBody.length > MAX_ISSUE_BODY_CHARS
      ? `${rawBody.slice(0, MAX_ISSUE_BODY_CHARS)}\n\n[truncated]`
      : rawBody;
  const labels = (issue.labels ?? [])
    .map((l) => (typeof l?.name === 'string' ? l.name.trim() : ''))
    .filter(Boolean)
    .join(', ');
  const extra = basePrompt.trim();

  if (config.promptTemplate && config.promptTemplate.trim().length > 0) {
    const values: Record<string, string> = {
      number: String(issue.number),
      title: issue.title,
      body,
      url: issue.url,
      labels,
    };
    const rendered = config.promptTemplate.replace(
      TEMPLATE_TOKEN_RE,
      (_match, key: string) => values[key] ?? '',
    );
    return extra ? `${rendered}\n\n${extra}` : rendered;
  }

  const lines = [
    `Work on GitHub issue #${issue.number}: ${issue.title}`,
    ...(issue.url ? [`URL: ${issue.url}`] : []),
    ...(labels ? [`Labels: ${labels}`] : []),
    '',
    '## Issue Description',
    body.trim().length > 0 ? body : '(no description)',
  ];
  if (extra) {
    lines.push('', '## Additional Instructions', extra);
  }
  return lines.join('\n');
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Unknown error';
  return cleaned.length > MAX_GH_ERROR_CHARS
    ? `${cleaned.slice(0, MAX_GH_ERROR_CHARS - 3)}...`
    : cleaned;
}

export function createIssueWorkerPreflight(options?: {
  runGh?: GhRunner;
  timeoutMs?: number;
  identity?: GithubIdentity;
  decisions?: ExternalDecisionStore;
}): QuotaPacedPreflightHook {
  const runGh = options?.runGh ?? defaultGhRunner;
  const identity = options?.identity ?? createGithubIdentity();
  const decisions = options?.decisions ?? new FileExternalDecisionStore();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_GH_TIMEOUT_MS;

  return async ({ job, inFlightIssueNumbers }) => {
    if (!isIssueWorkerEnabled(job.action)) {
      return { ok: true };
    }

    const action = job.action;
    const config = action.issueWorker;
    const gated = action.requireApprovalForExternalGithub === true;
    const noIssueRetryMs = config.noIssueRetryMs ?? DEFAULT_NO_ISSUE_RETRY_MS;
    const errorRetryMs = Math.min(noIssueRetryMs, MAX_GH_ERROR_RETRY_MS);

    let repoArgs: string[] = [];
    if (config.repo !== undefined) {
      if (!GH_REPO_REGEX.test(config.repo)) {
        return {
          ok: false,
          reason: 'Issue pre-flight failed: invalid repository format',
          nextWakeupMs: errorRetryMs,
        };
      }
      repoArgs = ['--repo', config.repo];
    }

    let issues: GhOpenIssue[];
    let openPrs: GhOpenPr[] = [];
    try {
      const issueArgs = [
        'issue',
        'list',
        '--state',
        'open',
        '--limit',
        '100',
        '--json',
        ISSUE_LIST_FIELDS,
        ...repoArgs,
      ];
      const rawIssues = await runGh(issueArgs, action.cwd, timeoutMs);
      const parsedIssues: unknown = JSON.parse(rawIssues);
      if (!Array.isArray(parsedIssues)) {
        throw new Error('gh issue list returned non-array JSON');
      }
      issues = parsedIssues as GhOpenIssue[];

      if (gated || config.skipWithOpenPr !== false) {
        const prArgs = [
          'pr',
          'list',
          '--state',
          'open',
          '--limit',
          '100',
          '--json',
          PR_LIST_FIELDS,
          ...repoArgs,
        ];
        const rawPrs = await runGh(prArgs, action.cwd, timeoutMs);
        const parsedPrs: unknown = JSON.parse(rawPrs);
        if (!Array.isArray(parsedPrs)) {
          throw new Error('gh pr list returned non-array JSON');
        }
        openPrs = parsedPrs as GhOpenPr[];
      }
    } catch (err) {
      return {
        ok: false,
        reason: `Issue pre-flight failed: ${sanitizeErrorMessage(err)}`,
        nextWakeupMs: errorRetryMs,
      };
    }

    const login = gated ? await identity.login(action.cwd) : null;
    const trusted: GhOpenIssue[] = [];
    const undecided: GhOpenIssue[] = [];
    const rejected: ScheduleSkippedIssue[] = [];
    let unidentified = 0;
    for (const issue of issues) {
      if (!gated || isOwnAuthor(issue.author, login)) {
        trusted.push(issue);
        continue;
      }
      const repo = parseItemUrl(issue.url)?.repo ?? config.repo;
      if (!repo) {
        unidentified++;
        continue;
      }
      const stored = decisions.get(itemKey(repo, issue.number));
      if (stored?.decision === 'rejected') rejected.push(toSkippedIssue(issue, 'rejected'));
      else if (stored?.decision === 'approved' && stored.contentHash === contentHash(issue.title, issue.body)) {
        trusted.push(issue);
      } else undecided.push(issue);
    }

    const selection = selectNextIssue(trusted, openPrs, config, inFlightIssueNumbers);
    if (!selection.selected) {
      const external = selectNextIssue(undecided, openPrs, config, inFlightIssueNumbers);
      if (external.selected) {
        const issue = external.selected;
        const repo = (parseItemUrl(issue.url)?.repo ?? config.repo)!;
        const author = authorLogin(issue.author);
        const pendingApproval = {
          key: itemKey(repo, issue.number),
          kind: 'issue' as const,
          number: issue.number,
          title: oneLine(issue.title ?? ''),
          ...(author ? { author } : {}),
          url: issue.url || `https://github.com/${repo}/issues/${issue.number}`,
          contentHash: contentHash(issue.title, issue.body),
        };
        return {
          ok: false,
          code: EXTERNAL_APPROVAL_CODE,
          reason: `Waiting for your approval: issue #${issue.number} "${pendingApproval.title}" by ${author ? `@${author}` : 'an unknown author'}`,
          nextWakeupMs: noIssueRetryMs,
          pendingApproval,
        };
      }
      const skipReasons = { ...selection.skipReasons };
      for (const [reason, count] of Object.entries(external.skipReasons) as [IssueSkipReason, number][]) {
        skipReasons[reason] = (skipReasons[reason] ?? 0) + count;
      }
      if (rejected.length > 0) skipReasons.rejected = rejected.length;
      const skipped = selection.skippedCount + external.skippedCount + rejected.length + unidentified;
      // Rejections first: they are the ones the user can revisit, so the cap must not drop them.
      const skippedIssues = [...rejected, ...selection.skippedIssues, ...external.skippedIssues].slice(
        0,
        MAX_SKIPPED_ISSUES,
      );
      return {
        ok: false,
        reason: `No eligible open issues (checked ${issues.length}, skipped ${skipped})`,
        code: NO_ELIGIBLE_ISSUES_CODE,
        detail: formatSkipReasons(skipReasons) || undefined,
        ...(skippedIssues.length > 0 ? { skippedIssues } : {}),
        nextWakeupMs: noIssueRetryMs,
      };
    }

    const selected = selection.selected;
    let prompt = buildIssueWorkerPrompt(selected, action.prompt, config);
    if (gated) {
      if (!isOwnAuthor(selected.author, login)) {
        prompt += `\n\nThe user approved working on issue #${selected.number}.`;
      }
      prompt += `\n\n${buildExternalGithubGuardrail(login, externalLinkedPrs(selected.number, openPrs, login, config.repo))}`;
    }
    const worktree = action.worktree ?? true;

    return {
      ok: true,
      prompt,
      worktree,
      issueNumber: selected.number,
      issueTitle: selected.title,
      ...(gated ? { guardrailApplied: true } : {}),
    };
  };

  /** Open PRs linked to the issue, opened by someone else and not approved. */
  function externalLinkedPrs(
    issueNumber: number,
    prs: GhOpenPr[],
    login: string | null,
    configRepo: string | undefined,
  ): ExternalGithubItem[] {
    const out: ExternalGithubItem[] = [];
    for (const pr of prs) {
      if (!extractLinkedIssueNumbersFromPrs([pr]).has(issueNumber) || isOwnAuthor(pr.author, login)) continue;
      const repo = parseItemUrl(pr.url)?.repo ?? configRepo;
      const key = repo ? itemKey(repo, pr.number) : `#${pr.number}`;
      const stored = repo ? decisions.get(key) : undefined;
      if (stored?.decision === 'approved' && stored.contentHash === contentHash(pr.title ?? '', pr.body)) continue;
      const author = authorLogin(pr.author);
      out.push({
        key,
        kind: 'pr',
        number: pr.number,
        title: oneLine(pr.title ?? ''),
        ...(author ? { author } : {}),
        url: pr.url ?? '',
      });
    }
    return out;
  }
}
