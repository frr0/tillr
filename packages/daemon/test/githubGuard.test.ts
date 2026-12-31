import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyGithubCall,
  ExternalGithubGuard,
  FileExternalDecisionStore,
  oneLine,
  type GuardRequest,
} from '../src/githubGuard/index.js';
import { TillrMcpHost } from '../src/tillrMcp/host.js';
import type { McpResolution } from '../src/tillrMcp/requestRegistry.js';

const bash = (command: string) => classifyGithubCall('Bash', { command });
const brief = (command: string) =>
  bash(command).map((m) => [m.push ? 'push' : m.kind, m.ref, m.repo].filter(Boolean).join(' '));

it('strips control and bidi characters from untrusted text', () => {
  expect(oneLine('a\u202Eb\u200B\nc')).toBe('ab c');
});

describe('classifyGithubCall', () => {
  it.each<[string, string[]]>([
    ['gh issue comment 1 -b hi', ['issue 1']],
    ['gh issue close 1 2', ['issue 1', 'issue 2']],
    ['gh issue close -c "done now" \'#5\'', ['issue 5']],
    ['gh issue edit 3 --add-label bug', ['issue 3']],
    ['gh issue transfer 4 o/other', ['issue 4']],
    ['gh issue frobnicate 4', ['issue 4']],
    ['gh pr merge', ['pr']],
    ['gh pr review -c -b "x" 7', ['pr 7']],
    ['gh pr checkout 8', ['pr 8']],
    ['gh co 8', ['pr 8']],
    ['gh -R a/b pr close 9', ['pr 9 a/b']],
    ['gh pr close 9 --repo=a/b', ['pr 9 a/b']],
    ['GH_REPO=a/b gh pr ready 9', ['pr 9 a/b']],
    ['export GH_REPO=a/b; gh pr ready 9', ['pr 9 a/b']],
    ['gh issue close https://github.com/a/b/issues/2', ['issue https://github.com/a/b/issues/2']],
    ['ls && gh issue close 1', ['issue 1']],
    ['true; false || gh issue close 1 | cat', ['issue 1']],
    ['echo a\ngh issue close 1', ['issue 1']],
    ['(gh issue close 1)', ['issue 1']],
    ['echo "$(gh issue close 1)"', ['issue 1']],
    ['echo `gh issue close 1`', ['issue 1']],
    ['FOO=1 env sudo -u x /usr/bin/gh issue close 1', ['issue 1']],
    ["bash -lc 'gh issue close 1'", ['issue 1']],
    ['sh -c "cd /tmp && gh issue close 1"', ['issue 1']],
    ["eval 'gh issue close 1'", ['issue 1']],
    ['if true; then gh issue close 1; fi', ['issue 1']],
    ['bash <<EOF\ngh issue close 1\nEOF', ['issue 1']],
    ['g""h issue clo\\se 1', ['issue 1']],
    ['find . -exec gh issue close 1 \\;', ['issue 1']],
    ['gh issue close $N', ['unknown-item']],
    ['for i in 1 2; do gh issue close "$i"; done', ['unknown-item']],
    ['gh issue $VERB 1', ['unknown-item']],
    ['$GH pr merge 1', ['unknown-item']],
    ['cat ids | xargs gh issue close', ['unknown-item']],
    ['echo "gh pr merge 1" | sh', ['unknown-item']],
    ['ssh host "gh pr merge 1"', ['unknown-item']],
    ['cd "$D" && gh pr merge', ['unknown-item']],
    ['git checkout other && gh pr merge', ['unknown-item']],
    ['gh pr create --title t --body "Closes #12"', ['issue 12']],
    ['gh pr create --body "$(cat <<\'EOF\'\nit\'s done\n\nFixes: o/r#3\nEOF\n)"', ['issue 3 o/r']],
    ['gh pr create -b "see https://github.com/a/b/pull/4"', ['issue https://github.com/a/b/pull/4']],
    ['gh api -X POST repos/a/b/issues/3/comments -f body=x', ['issue 3 a/b']],
    ['gh api repos/{owner}/{repo}/pulls/3 -f state=closed', ['pr 3']],
    ['gh api -XPATCH /repos/a/b/issues/3', ['issue 3 a/b']],
    ['gh api --method=DELETE repos/a/b/issues/comments/99', ['unknown-item']],
    ['gh api graphql -f query="mutation { x }"', ['unknown-item']],
    ['gh api graphql -F query=@q.graphql', ['unknown-item']],
    ['gh api graphql --input body.json', ['unknown-item']],
    ['curl -X POST https://api.github.com/repos/a/b/issues/3/comments -d x', ['issue 3 a/b']],
    ['curl -d \'{"query":"mutation{a}"}\' https://api.github.com/graphql', ['unknown-item']],
    ['http PATCH api.github.com/repos/a/b/pulls/2 state=closed', ['pr 2 a/b']],
    ['git push', ['push']],
    ['git push -u origin feature', ['push feature']],
    ['git push origin HEAD:refs/heads/x +y', ['push x', 'push y']],
    ['git push origin :gone', ['push gone']],
    ['git push origin HEAD', ['push']],
    ['git -C sub push origin b', ['push b']],
    ['git checkout -b n && git push', ['push n']],
    ['git push --all', ['unknown-item']],
    ['git push origin "$B"', ['unknown-item']],
  ])('mutating: %s', (command, expected) => {
    expect(brief(command)).toEqual(expected);
  });

  it.each([
    'gh issue list', 'gh issue view 1 --comments', 'gh issue status', 'gh issue create -t a -b "fixes #1"',
    'gh pr view', 'gh pr diff 3', 'gh pr checks 3 --watch', 'gh pr list', 'gh issue develop --list 1',
    'gh pr merge --help', 'gh pr create --fill', 'gh pr create -F body.md', 'gh run watch 1',
    'gh api repos/a/b/issues/1', 'gh api -X GET search/issues -f q=x', 'gh api repos/a/b/issues -f title=x',
    'gh api graphql -f query=\'query($n:Int){ x }\' -F n=1', 'gh api repos/a/b/merges -f base=main -f head=x',
    'curl -s https://api.github.com/repos/a/b/issues/1',
    'echo "gh pr merge"', "rg 'gh issue close' src", 'git commit -m "gh pr merge 3"', 'ls # gh issue close 1',
    'git commit -F - <<\'EOF\'\ngh pr merge 3\nEOF', 'command -v gh', 'git push --tags', 'git push --dry-run',
    'git status && git log', 'echo $((1<<2))',
  ])('read-only: %s', (command) => {
    expect(bash(command)).toEqual([]);
  });

  it.each<[string, string[]]>([
    ['gh issue comment 1 -b "--repo=me/mine"', ['issue 1']],
    ['gh issue edit 1 -t "-Rme/mine"', ['issue 1']],
    ['gh issue comment 1 -b -R -t', ['unknown-item']],
    ['gh issue comment 1 --body --repo=me/mine', ['issue 1']],
    ['gh issue close 1 -- -Rme/mine', ['issue 1', 'unknown-item']],
    ['gh issue close 1 -Ra/b', ['issue 1 a/b']],
    ['gh issue -R a/b close 1', ['issue 1 a/b']],
    ['gh pr close -dR a/b 1', ['pr 1 a/b']],
    ['gh pr merge 1 -sd --delete-branch=false -t 2', ['pr 1']],
    ['gh issue close 1 --new-flag -Rme/mine', ['unknown-item']],
    ['gh issue close -z 1', ['unknown-item']],
    ['gh -b x issue close 1', ['unknown-item']],
    ['gh api -q -XGET repos/a/b/issues/1 -f body=x', ['issue 1 a/b']],
    ['gh api repos/a/b/issues/1 -H -XGET -f body=x', ['issue 1 a/b']],
    ['gh api --new-flag repos/a/b/issues/1', ['unknown-item']],
    ['curl -H -G -d x https://api.github.com/repos/a/b/issues/1', ['issue 1 a/b']],
    ['curl -A -XGET -d x https://api.github.com/repos/a/b/issues/1', ['issue 1 a/b']],
    ['curl -d https://api.github.com/repos/me/mine/issues/1 -X POST https://api.github.com/repos/a/b/issues/2', ['issue 2 a/b']],
    ['curl --new-flag x https://api.github.com/repos/a/b/issues/1', ['unknown-item']],
    ['curl -K cfg https://api.github.com/repos/a/b/issues/1', ['unknown-item']],
    ['wget -e method=DELETE https://api.github.com/repos/a/b/issues/1', ['unknown-item']],
    ['wget -i urls https://api.github.com/repos/a/b/issues/1', ['unknown-item']],
    ['wget -q -O out --method=PATCH --body-data x https://api.github.com/repos/a/b/issues/1', ['issue 1 a/b']],
  ])('flag values: %s', (command, expected) => {
    expect(brief(command)).toEqual(expected);
  });

  it.each([
    'gh --version', 'gh issue --help', 'gh issue -R a/b view 1', 'curl -sSL --compressed https://api.github.com/repos/a/b/issues/1',
    'wget -qO- https://api.github.com/repos/a/b/issues/1', 'gh api --paginate -i repos/a/b/issues', 'gh pr create --draft --fill',
  ])('known flags stay read-only: %s', (command) => {
    expect(bash(command)).toEqual([]);
  });

  it('keeps the push destination', () => {
    expect(bash('git push fork topic')).toMatchObject([{ remote: 'fork', ref: 'topic' }]);
    expect(bash('git push --repo=fork')).toMatchObject([{ remote: 'fork' }]);
  });

  it('tracks the directory of the command', () => {
    expect(bash('cd /x && cd y && gh pr merge 1')[0].cwd).toBe('/x/y');
    expect(bash('(cd /x); gh pr merge 1')[0].cwd).toBeUndefined();
  });

  it('classifies GitHub MCP tools', () => {
    const mcp = (tool: string, input: object = {}) => classifyGithubCall(`mcp__github__${tool}`, input);
    expect(mcp('get_issue', { issue_number: 1 })).toEqual([]);
    expect(mcp('pull_request_read')).toEqual([]);
    expect(mcp('add_issue_comment', { owner: 'a', repo: 'b', issue_number: 2 }))
      .toMatchObject([{ kind: 'issue', ref: '2', repo: 'a/b' }]);
    expect(mcp('merge_pull_request', { owner: 'a', repo: 'b', pullNumber: 3 }))
      .toMatchObject([{ kind: 'pr', ref: '3' }]);
    expect(mcp('create_issue', { owner: 'a', repo: 'b' })).toEqual([]);
    expect(mcp('submit_pending_pull_request_review')).toMatchObject([{ kind: 'unknown-item' }]);
    expect(mcp('create_branch')).toEqual([]);
    expect(classifyGithubCall('mcp__tillr__request_approval', {})).toEqual([]);
  });
});

const item = (over: Record<string, unknown> = {}) => ({
  number: 5,
  title: 'Bug',
  body: 'text',
  author: { login: 'stranger' },
  url: 'https://github.com/a/b/issues/5',
  ...over,
});

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-guard-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup(data: () => unknown = () => item(), login: string | null = 'Me') {
  const store = new FileExternalDecisionStore(path.join(dir, 'decisions.json'));
  const runGh = vi.fn(async (args: string[]) => {
    const value = data();
    return JSON.stringify(args[1] === 'list' && !Array.isArray(value) ? [value] : value);
  });
  const remotes: Record<string, string> = { origin: 'git@github.com:a/b.git' };
  const runGit = vi.fn(async (args: string[]) => {
    if (args[0] !== 'remote') return args.includes('@{push}') ? 'origin/topic\n' : 'topic\n';
    const url = remotes[args.at(-1)!];
    if (!url) throw new Error('no such remote');
    return `${url}\n`;
  });
  const guard = new ExternalGithubGuard({
    identity: { login: async () => login },
    store,
    runGh,
    runGit,
  });
  const ask = vi.fn<GuardRequest['ask']>(async () => ({ outcome: 'approved' }));
  const answer = (outcome: McpResolution['outcome']) => ask.mockImplementation(async () => ({ outcome }));
  const check = (command = 'gh issue close 5', over: Partial<GuardRequest> = {}) =>
    guard.check({
      sessionId: 's', toolName: 'Bash', input: { command }, cwd: dir, signal: new AbortController().signal, ask, ...over,
    });
  return { guard, store, runGh, ask, answer, check, remotes };
}

describe('ExternalGithubGuard', () => {
  it('does nothing for read-only calls', async () => {
    const t = setup();
    expect(await t.check('gh issue view 5')).toEqual({ allowed: true });
    expect(t.runGh).not.toHaveBeenCalled();
  });

  it('allows own items, ignoring the login case', async () => {
    const t = setup(() => item({ author: { login: 'me' } }));
    expect(await t.check()).toEqual({ allowed: true });
    expect(t.ask).not.toHaveBeenCalled();
  });

  it.each<[string, () => unknown, string | null]>([
    ['unknown identity', () => item(), null],
    ['missing author', () => item({ author: null }), 'Me'],
  ])('asks with %s', async (_name, data, login) => {
    const t = setup(data, login);
    t.answer('denied');
    expect((await t.check()).allowed).toBe(false);
    expect(t.ask).toHaveBeenCalledTimes(1);
  });

  it('shows the item and remembers an approval until the content changes', async () => {
    let body = 'one';
    const t = setup(() => item({ body }));
    expect((await t.check()).allowed).toBe(true);
    expect(t.ask.mock.calls[0][0]).toMatchObject({ type: 'approval_requested', sessionGrantable: false });
    const details = (t.ask.mock.calls[0][0] as { details: string }).details;
    for (const part of ['#5', 'Bug', '@stranger', 'https://github.com/a/b/issues/5', 'gh issue close']) {
      expect(details).toContain(part);
    }
    expect((await t.check()).allowed).toBe(true);
    expect(t.ask).toHaveBeenCalledTimes(1);
    body = 'two';
    await t.check();
    expect(t.ask).toHaveBeenCalledTimes(2);
  });

  it('persists a rejection', async () => {
    const t = setup();
    t.answer('denied');
    expect(await t.check()).toMatchObject({ allowed: false, reason: expect.stringContaining('untouched') });
    expect(t.store.get('a/b#5')?.decision).toBe('rejected');
    expect((await t.check('gh issue reopen 5', { sessionId: 'other' })).allowed).toBe(false);
    expect(t.ask).toHaveBeenCalledTimes(1);
  });

  it('remembers a timeout in the session only', async () => {
    const t = setup();
    t.answer('timeout');
    expect((await t.check()).allowed).toBe(false);
    expect((await t.check()).allowed).toBe(false);
    expect(t.ask).toHaveBeenCalledTimes(1);
    expect(t.store.get('a/b#5')).toBeUndefined();
    t.guard.forgetSession('s');
    await t.check();
    expect(t.ask).toHaveBeenCalledTimes(2);
  });

  it('does not remember a call cancelled by its signal', async () => {
    const t = setup();
    const abort = new AbortController();
    t.ask.mockImplementationOnce(async () => {
      abort.abort();
      return { outcome: 'cancelled' };
    });
    expect((await t.check(undefined, { signal: abort.signal })).allowed).toBe(false);
    expect((await t.check()).allowed).toBe(true);
  });

  it('asks every time for unverified items and never stores them', async () => {
    const t = setup(() => {
      throw new Error('gh failed');
    });
    expect((await t.check()).allowed).toBe(true);
    expect((await t.check()).allowed).toBe(true);
    expect(t.ask).toHaveBeenCalledTimes(2);
    expect((t.ask.mock.calls[0][0] as { details: string }).details).toContain('could not verify');
    t.answer('denied');
    expect((await t.check()).allowed).toBe(false);
    expect((await t.check()).allowed).toBe(false);
    expect(t.ask).toHaveBeenCalledTimes(3);
    expect(fs.existsSync(path.join(dir, 'decisions.json'))).toBe(false);
  });

  it('never passes an option as a ref', async () => {
    const t = setup();
    t.answer('denied');
    expect((await t.check('gh pr close -- --web')).allowed).toBe(false);
    expect(t.runGh).not.toHaveBeenCalled();
  });

  it('checks the PR linked to a pushed branch', async () => {
    let list: unknown[] = [];
    const t = setup(() => list);
    expect((await t.check('git push')).allowed).toBe(true);
    expect(t.ask).not.toHaveBeenCalled();
    expect(t.runGh.mock.calls[0][0]).toContain('topic');
    list = [item({ url: 'https://github.com/a/b/pull/5' })];
    t.answer('denied');
    expect((await t.check('git push origin topic')).allowed).toBe(false);
    expect(t.store.get('a/b#5')?.kind).toBe('pr');
  });

  it('asks again for a stored approval without a content hash', async () => {
    const t = setup();
    t.store.set({ key: 'a/b#5', kind: 'issue', number: 5, title: 'Bug', url: 'https://github.com/a/b/issues/5' }, 'approved');
    await t.check();
    expect(t.ask).toHaveBeenCalledTimes(1);
  });

  it('queries the current repo and the push destination', async () => {
    const t = setup(() => []);
    t.remotes.fork = 'https://github.com/me/fork.git';
    const repos = () => t.runGh.mock.calls.map(([args]) => (args.includes('--repo') ? args[args.indexOf('--repo') + 1] : ''));
    expect((await t.check('git push fork topic')).allowed).toBe(true);
    expect(repos()).toEqual(['', 'me/fork']);
    t.runGh.mockClear();
    await t.check('git push ssh://git@github.com/o/r.git HEAD:x');
    expect(repos()).toEqual(['', 'o/r']);
    expect(t.ask).not.toHaveBeenCalled();
  });

  it.each(['git push nowhere topic', 'git push https://gitlab.com/o/r.git x', 'git push ../other x'])(
    'treats an unresolved destination as unverified: %s',
    async (command) => {
      const t = setup(() => []);
      t.answer('denied');
      expect((await t.check(command)).allowed).toBe(false);
      expect(t.ask).toHaveBeenCalledTimes(1);
    },
  );

  it('does not overwrite an unreadable decisions file', async () => {
    const file = path.join(dir, 'decisions.json');
    fs.writeFileSync(file, 'not json');
    const t = setup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await t.check()).allowed).toBe(false);
    expect(t.store.get('a/b#5')).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe('not json');
    vi.restoreAllMocks();
  });

  it('shares one prompt between concurrent calls', async () => {
    const t = setup();
    let release!: (r: McpResolution) => void;
    t.ask.mockImplementation(() => new Promise<McpResolution>((r) => (release = r)));
    const both = Promise.all([t.check(), t.check('gh issue reopen 5')]);
    await vi.waitFor(() => expect(t.ask).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    release({ outcome: 'approved' });
    expect((await both).map((v) => v.allowed)).toEqual([true, true]);
    expect(t.ask).toHaveBeenCalledTimes(1);
  });

  it('denies instead of throwing', async () => {
    const t = setup();
    t.ask.mockRejectedValue(new Error('boom'));
    expect((await t.check()).allowed).toBe(false);
  });
});

describe('TillrMcpHost GitHub gate', () => {
  let host: TillrMcpHost;
  const check = vi.fn(async () => ({ allowed: false as const, reason: 'blocked' }));
  const forgetSession = vi.fn();

  beforeEach(async () => {
    check.mockClear();
    forgetSession.mockClear();
    host = new TillrMcpHost({
      emit: () => {},
      interactiveApprovals: true,
      externalGithub: { isGated: (id) => id === 'gated', guard: { check, forgetSession } },
    });
    await host.start();
  });
  afterEach(async () => {
    await host.close();
  });

  const hook = async (sessionId: string, parent?: string) => {
    const { token } = host.registerSession(sessionId, {
      policy: { preset: 'bypass' },
      workspace: dir,
      ...(parent ? { parentSessionId: parent } : {}),
    });
    const res = await fetch(host.hookUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh issue close 5' }, cwd: dir }),
    });
    return ((await res.json()) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput;
  };

  it('gates the hook of gated sessions and their children only', async () => {
    expect((await hook('free')).permissionDecision).not.toBe('deny');
    expect(check).not.toHaveBeenCalled();
    expect(await hook('gated')).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: 'blocked' });
    expect((await hook('child', 'gated')).permissionDecision).toBe('deny');
    expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'gated', cwd: dir }));
    host.unregisterSession('gated');
    expect(forgetSession).toHaveBeenCalledWith('gated');
  });

  it('gates native tools after the policy allowed them', async () => {
    for (const id of ['gated', 'free']) host.registerSession(id, { policy: { preset: 'bypass' }, workspace: dir });
    const signal = new AbortController().signal;
    const input = { command: 'gh issue close 5' };
    expect(await host.authorizeTool('free', 'Bash', input, signal)).toEqual({ allowed: true });
    expect(await host.authorizeTool('gated', 'Bash', input, signal)).toEqual({ allowed: false, reason: 'blocked' });
  });
});
