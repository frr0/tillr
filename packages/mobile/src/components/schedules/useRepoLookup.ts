import { useEffect, useRef, useState } from 'react';
import type { ScheduleGithubReposResponse } from '@tillr/shared';

export type RepoLookup =
  /** No lookup: nothing to ask, or a daemon without the route. */
  | { status: 'idle' | 'unsupported' | 'loading' | 'failed' }
  | { status: 'known'; repos: string[] };

const DEBOUNCE_MS = 300;

/** GitHub remotes of `folder`. Pass no `list` when they are not needed. */
export function useRepoLookup(
  folder: string,
  list?: (cwd: string) => Promise<ScheduleGithubReposResponse>,
): { lookup: RepoLookup; retry: () => void } {
  const cwd = folder.trim();
  const enabled = Boolean(list) && cwd !== '';
  const listRef = useRef(list);
  listRef.current = list;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ cwd: string; lookup: RepoLookup } | null>(null);

  useEffect(() => {
    if (!enabled) {
      setResult(null);
      return;
    }
    let stale = false;
    setResult(null);
    const timer = setTimeout(() => {
      const done = (lookup: RepoLookup) => {
        if (!stale) setResult({ cwd, lookup });
      };
      listRef.current!(cwd).then(
        (res) => done({ status: 'known', repos: res.repos ?? [] }),
        (err: { status?: number }) =>
          done({ status: err?.status === 404 ? 'unsupported' : 'failed' }),
      );
    }, DEBOUNCE_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [cwd, enabled, attempt]);

  const lookup: RepoLookup = !enabled
    ? { status: 'idle' }
    : result?.cwd === cwd
      ? result.lookup
      : { status: 'loading' };
  return { lookup, retry: () => setAttempt((n) => n + 1) };
}
