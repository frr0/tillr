import os from 'node:os';
import path from 'node:path';

/** One thing a tool call may change on GitHub. */
export interface GithubMutation {
  kind: 'issue' | 'pr' | 'unknown-item';
  /** Number, URL or branch; absent means the PR of the current branch. */
  ref?: string;
  repo?: string;
  /** Directory the command moves to, relative to the call's cwd unless absolute. */
  cwd?: string;
  /** `git push`: `ref` is the destination branch. */
  push?: boolean;
  action: string;
}

// --- shell lexer ---

interface Word {
  v: string;
  /** Contains a shell expansion, so the real value is not known. */
  exp: boolean;
}

type ShellEvent =
  | { t: 'cmd'; words: Word[]; piped: boolean; heredocs: string[] }
  | { t: 'open' }
  | { t: 'close' };

const MAX_DEPTH = 8;

function skipBalanced(src: string, i: number, open: string, close: string): number {
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === open) depth++;
    else if (src[i] === close && --depth === 0) return i + 1;
  }
  return src.length;
}

/** Parses `src` from `i` until the end or the `)` closing a substitution. */
function lex(src: string, i: number, sub: boolean, out: ShellEvent[], depth: number): number {
  if (depth > MAX_DEPTH) throw new Error('command is nested too deeply');
  let words: Word[] = [];
  let heredocs: string[] = [];
  let word: Word | undefined;
  let drop = false;
  let hereString = false;
  let piped = false;
  let parens = 0;
  const pending: Array<{ delim: string; quoted: boolean; tabs: boolean; into: string[] }> = [];

  const add = (text: string, exp = false) => {
    word ??= { v: '', exp: false };
    word.v += text;
    word.exp ||= exp;
  };
  const endWord = () => {
    if (!word) return;
    if (hereString) heredocs.push(word.v);
    else if (!drop) words.push(word);
    hereString = false;
    drop = false;
    word = undefined;
  };
  const flush = (pipe = false) => {
    endWord();
    drop = false;
    if (words.length > 0) {
      out.push({ t: 'cmd', words, piped, heredocs });
      piped = pipe;
    } else if (pipe) piped = true;
    words = [];
    heredocs = [];
  };
  const nested = (from: number): number => {
    out.push({ t: 'open' });
    const end = lex(src, from, true, out, depth + 1);
    out.push({ t: 'close' });
    return end;
  };
  const inner = (text: string) => {
    out.push({ t: 'open' });
    lex(text, 0, false, out, depth + 1);
    out.push({ t: 'close' });
  };
  /** `$...` or backticks at `i`; returns the next index, or -1 when it is literal text. */
  const expansion = (): number => {
    if (src[i] === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== '`') j += src[j] === '\\' ? 2 : 1;
      inner(src.slice(i + 1, j).replace(/\\([`\\$])/g, '$1'));
      add(src.slice(i, j + 1), true);
      return j + 1;
    }
    if (src[i] !== '$') return -1;
    let end = -1;
    if (src.startsWith('$((', i)) end = skipBalanced(src, i + 1, '(', ')');
    else if (src[i + 1] === '(') end = nested(i + 2);
    else if (src[i + 1] === '{') end = skipBalanced(src, i + 1, '{', '}');
    else {
      const name = /^\$(?:[A-Za-z_]\w*|[0-9@*#?!$-])/.exec(src.slice(i, i + 200));
      if (name) end = i + name[0].length;
    }
    if (end >= 0) add(src.slice(i, end), true);
    return end;
  };
  const readHeredocs = () => {
    for (const doc of pending.splice(0)) {
      const lines: string[] = [];
      let j = i + 1;
      let found = false;
      while (j <= src.length) {
        let nl = src.indexOf('\n', j);
        if (nl < 0) nl = src.length;
        const line = src.slice(j, nl);
        j = nl + 1;
        if ((doc.tabs ? line.replace(/^\t+/, '') : line) === doc.delim) {
          found = true;
          break;
        }
        lines.push(line);
      }
      // Without a terminator the lines stay ordinary commands.
      if (!found) continue;
      const body = lines.join('\n');
      doc.into.push(body);
      if (!doc.quoted) {
        for (const m of body.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) inner(m[1] ?? m[2] ?? '');
      }
      i = j - 1;
    }
  };

  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      if (src[i + 1] !== '\n') add(src[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (c === "'") {
      let j = src.indexOf("'", i + 1);
      if (j < 0) j = src.length;
      add(src.slice(i + 1, j));
      i = j + 1;
      continue;
    }
    if (c === '$' && src[i + 1] === "'") {
      let j = i + 2;
      while (j < src.length && src[j] !== "'") j += src[j] === '\\' ? 2 : 1;
      const body = src.slice(i + 2, j);
      add(body.replace(/\\(.)/g, '$1'), body.includes('\\'));
      i = j + 1;
      continue;
    }
    if (c === '"') {
      add('');
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && '$`"\\\n'.includes(src[i + 1] ?? '')) {
          if (src[i + 1] !== '\n') add(src[i + 1]);
          i += 2;
          continue;
        }
        const next = expansion();
        if (next >= 0) i = next;
        else add(src[i++]);
      }
      i++;
      continue;
    }
    const next = expansion();
    if (next >= 0) {
      i = next;
      continue;
    }
    if (c === '#' && !word) {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if ((c === '<' || c === '>') && src[i + 1] === '(') {
      const end = nested(i + 2);
      add(src.slice(i, end), true);
      i = end;
      continue;
    }
    if (src.startsWith('<<<', i)) {
      endWord();
      hereString = true;
      i += 3;
      continue;
    }
    if (src.startsWith('<<', i)) {
      endWord();
      const m = /^<<(-?)[ \t]*(\\?)(?:'([^']*)'|"([^"]*)"|([^\s;&|<>()'"]+))/.exec(src.slice(i, i + 200));
      if (m) {
        pending.push({
          delim: m[3] ?? m[4] ?? m[5],
          quoted: Boolean(m[2]) || m[5] === undefined,
          tabs: m[1] === '-',
          into: heredocs,
        });
        i += m[0].length;
      } else i += 2;
      continue;
    }
    if (c === '>' || c === '<' || (c === '&' && src[i + 1] === '>')) {
      if (word && /^\d+$/.test(word.v)) word = undefined;
      else endWord();
      i++;
      while ('<>&|'.includes(src[i] ?? 'x')) i++;
      drop = true;
      continue;
    }
    if (c === '(') {
      flush();
      parens++;
      out.push({ t: 'open' });
      i++;
      continue;
    }
    if (c === ')') {
      flush();
      if (parens > 0) {
        parens--;
        out.push({ t: 'close' });
      } else if (sub) return i + 1;
      i++;
      continue;
    }
    if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '\r') {
      if (c === '|' && src[i + 1] === '|') i++;
      else if (c === '&' && src[i + 1] === '&') i++;
      else if (c === '|') {
        if (src[i + 1] === '&') i++;
        flush(true);
        i++;
        continue;
      }
      // A newline right after `|` keeps the pipe.
      flush(piped && words.length === 0 && !word);
      if (c === '\n') readHeredocs();
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      endWord();
      i++;
      continue;
    }
    add(c);
    i++;
  }
  flush();
  while (parens-- > 0) out.push({ t: 'close' });
  return src.length;
}

// --- analysis ---

interface State {
  /** `undefined`: the call's cwd; `null`: unknown. */
  cwd?: string | null;
  ghRepo?: Word;
  /** Branch checked out earlier in the same command; `null`: unknown. */
  branch?: string | null;
}

interface Context {
  state: State;
  out: GithubMutation[];
  depth: number;
  text: string;
  /** Runs on another host, so nothing can be looked up. */
  remote: boolean;
}

function emit(ctx: Context, m: GithubMutation): void {
  const state = ctx.state;
  const byUrl = /^https?:\/\//i.test(m.ref ?? '');
  const entry: GithubMutation = { ...m };
  if (state.cwd) entry.cwd = state.cwd;
  if (ctx.remote || (state.cwd === null && !byUrl && !m.repo)) entry.kind = 'unknown-item';
  if (entry.kind === 'unknown-item') {
    delete entry.ref;
    delete entry.push;
  }
  if (!ctx.out.some((o) => JSON.stringify(o) === JSON.stringify(entry))) ctx.out.push(entry);
}

const unknown = (ctx: Context, action: string) => emit(ctx, { kind: 'unknown-item', action });

const REFERENCE_RE =
  /\b(?:close[sd]?|closing|fix(?:es|ed)?|resolve[sd]?|refs?|references?|see|part of|related to|addresses)\b\s*:?\s*([\w.-]+\/[\w.-]+)?#(\d+)/gi;
const ITEM_URL_RE = /https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+/gi;

/** Issues a new PR would close or cross-reference. */
function references(ctx: Context, texts: string[], repo: string | undefined, action: string): void {
  for (const text of texts) {
    for (const m of text.matchAll(REFERENCE_RE)) {
      const target = m[1] ?? repo;
      emit(ctx, { kind: 'issue', ref: m[2], ...(target ? { repo: target } : {}), action });
    }
    for (const m of text.matchAll(ITEM_URL_RE)) emit(ctx, { kind: 'issue', ref: m[0], action });
  }
}

interface Args {
  positionals: Word[];
  /** Option name -> values, for the options that take one. */
  values: Map<string, Word[]>;
  flags: Set<string>;
}

function parseArgs(args: Word[], valueOptions: Set<string>): Args {
  const result: Args = { positionals: [], values: new Map(), flags: new Set() };
  const set = (name: string, value: Word | undefined) => {
    if (value) result.values.set(name, [...(result.values.get(name) ?? []), value]);
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const v = arg.v;
    if (v === '--') {
      result.positionals.push(...args.slice(i + 1));
      break;
    }
    if (v.startsWith('--')) {
      const eq = v.indexOf('=');
      const name = eq > 0 ? v.slice(0, eq) : v;
      if (eq > 0) set(name, { v: v.slice(eq + 1), exp: arg.exp });
      else if (valueOptions.has(name)) set(name, args[++i]);
      else result.flags.add(name);
      continue;
    }
    if (v.startsWith('-') && v.length > 1) {
      for (let k = 1; k < v.length; k++) {
        const name = `-${v[k]}`;
        if (!valueOptions.has(name)) {
          result.flags.add(name);
          continue;
        }
        const attached = v.slice(k + 1).replace(/^=/, '');
        set(name, attached ? { v: attached, exp: arg.exp } : args[++i]);
        break;
      }
      continue;
    }
    result.positionals.push(arg);
  }
  return result;
}

const values = (...names: string[]) => new Set(['-R', '--repo', ...names]);
const BODY = ['-b', '--body', '-F', '--body-file'];
const EDIT = [
  ...BODY, '-t', '--title', '-m', '--milestone', '--add-label', '--remove-label', '--add-assignee',
  '--remove-assignee', '--add-project', '--remove-project',
];

const GH_VALUE_OPTIONS: Record<string, Set<string>> = {
  'issue comment': values(...BODY),
  'issue edit': values(...EDIT, '--type', '--parent'),
  'issue close': values('-c', '--comment', '-r', '--reason', '--duplicate-of'),
  'issue reopen': values('-c', '--comment'),
  'issue lock': values('-r', '--reason'),
  'issue develop': values('-b', '--base', '-n', '--name', '--branch-repo'),
  'pr comment': values(...BODY),
  'pr review': values(...BODY),
  'pr edit': values(...EDIT, '-B', '--base', '--add-reviewer', '--remove-reviewer'),
  'pr close': values('-c', '--comment'),
  'pr reopen': values('-c', '--comment'),
  'pr merge': values(...BODY, '-t', '--subject', '-A', '--author-email', '--match-head-commit'),
  'pr checkout': values('-b', '--branch'),
  'pr lock': values('-r', '--reason'),
  'pr revert': values(...BODY, '-t', '--title'),
};

const READ_ONLY = {
  issue: new Set(['list', 'ls', 'view', 'status']),
  pr: new Set(['list', 'ls', 'view', 'status', 'diff', 'checks']),
};

const REPO_OPTION = /^(?:-R|--repo)(?:=|$)|^-R./;

/** A ref that the shell would rewrite cannot be trusted. */
const unclear = (w: Word) => w.exp || /[*?[\]{}]/.test(w.v);

function analyzeGh(ctx: Context, args: Word[], env: Word | undefined): void {
  // The repo flag may appear anywhere, also before the subcommand.
  let repoWord = env;
  const rest: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const v = args[i].v;
    if (args[0]?.v !== 'api' && REPO_OPTION.test(v)) {
      if (v === '-R' || v === '--repo') repoWord = args[++i];
      else repoWord = { v: v.replace(/^(?:--repo=|-R=?)/, ''), exp: args[i].exp };
      continue;
    }
    rest.push(args[i]);
  }
  const [group, ...tail] = rest;
  if (!group) return;
  if (group.v === 'api') return analyzeApi(ctx, tail, env);
  let kind: 'issue' | 'pr';
  let verb: Word | undefined;
  let verbArgs: Word[];
  if (group.v === 'co') {
    kind = 'pr';
    verb = { v: 'checkout', exp: false };
    verbArgs = tail;
  } else if (group.v === 'issue' || group.v === 'pr') {
    kind = group.v;
    [verb, ...verbArgs] = tail;
  } else {
    if (group.exp) unknown(ctx, 'gh command with a variable subcommand');
    return;
  }
  if (!verb) return;
  if (verb.exp) return unknown(ctx, `gh ${kind} command with a variable subcommand`);
  if (verb.v.startsWith('-') || READ_ONLY[kind].has(verb.v)) return;
  const name = verb.v === 'co' ? 'checkout' : verb.v;
  const action = `gh ${kind} ${name}`;
  const repoBad = repoWord !== undefined && (repoWord.exp || repoWord.v.startsWith('-'));
  const repo = repoWord?.v || undefined;

  if (name === 'create' || name === 'new') {
    if (kind === 'pr') references(ctx, verbArgs.map((w) => w.v), repoBad ? undefined : repo, 'gh pr create');
    return;
  }
  const parsed = parseArgs(verbArgs, GH_VALUE_OPTIONS[`${kind} ${name}`] ?? values());
  if (parsed.flags.has('--help')) return;
  if (name === 'develop' && (parsed.flags.has('--list') || parsed.flags.has('-l'))) return;
  if (repoBad) return unknown(ctx, action);
  let refs = parsed.positionals;
  if (name === 'transfer') refs = refs.slice(0, 1);
  const base = { kind, action, ...(repo ? { repo } : {}) };
  if (refs.length === 0) {
    if (kind === 'issue' || ctx.state.branch === null) unknown(ctx, action);
    else emit(ctx, { ...base, ...(ctx.state.branch ? { ref: ctx.state.branch } : {}) });
  }
  for (const ref of refs) {
    const value = ref.v.replace(/^#/, '');
    if (unclear(ref) || !value || value.startsWith('-')) unknown(ctx, action);
    else emit(ctx, { ...base, ref: value });
  }
  if (kind === 'pr' && name === 'checkout') ctx.state.branch = null;
}

const API_VALUE_OPTIONS = new Set([
  '-X', '--method', '-f', '--raw-field', '-F', '--field', '--input', '-H', '--header', '-q', '--jq',
  '-t', '--template', '--hostname', '--cache', '-p', '--preview',
]);

interface ApiRequest {
  endpoint: Word;
  mutating: boolean;
  /** `key=value` or raw payloads that are visible in the command. */
  fields: Word[];
  /** Part of the payload comes from a file or stdin. */
  hidden: boolean;
  repo?: Word;
}

function classifyApi(ctx: Context, req: ApiRequest, action: string): void {
  const route = req.endpoint.v
    .replace(/^https?:\/\/api\.github\.com(?::\d+)?/i, '')
    .replace(/[?#].*$/, '')
    .replace(/\/{2,}/g, '/')
    .replace(/^\/|\/$/g, '');
  if (route.toLowerCase() === 'graphql') {
    const visible = req.fields.filter((f) => /^query=|^\s*\{/.test(f.v));
    if (
      req.hidden || visible.length === 0 ||
      visible.some((f) => f.exp || f.v.startsWith('query=@')) ||
      req.fields.some((f) => /\bmutation\b/.test(f.v))
    ) unknown(ctx, `${action} (GraphQL)`);
    return;
  }
  if (!req.mutating) return;
  if (req.endpoint.exp) return unknown(ctx, action);
  const m = /^repos\/([^/]+)\/([^/]+)\/(issues|pulls)(?:\/(.*))?$/i.exec(route);
  if (!m) {
    if (/(^|\/)(issues|pulls)(\/|$)/i.test(route)) unknown(ctx, action);
    return;
  }
  const placeholder = /^(\{(owner|repo)\}|:(owner|repo))$/;
  const current = placeholder.test(m[1]) || placeholder.test(m[2]);
  if (current && req.repo?.exp) return unknown(ctx, action);
  const repo = current ? req.repo?.v : `${m[1]}/${m[2]}`;
  const item = m[3].toLowerCase() === 'pulls' ? 'pr' : 'issue';
  if (!m[4]) {
    // Creation: only what a new PR would close or reference matters.
    if (item === 'pr') references(ctx, req.fields.map((f) => f.v), repo, action);
    return;
  }
  const number = /^(\d+)(?:\/|$)/.exec(m[4]);
  if (!number) return unknown(ctx, action);
  emit(ctx, { kind: item, ref: number[1], ...(repo ? { repo } : {}), action });
}

function analyzeApi(ctx: Context, args: Word[], env: Word | undefined): void {
  const parsed = parseArgs(args, API_VALUE_OPTIONS);
  const get = (...names: string[]) => names.flatMap((n) => parsed.values.get(n) ?? []);
  const method = get('-X', '--method').at(-1);
  const fields = get('-f', '--raw-field', '-F', '--field');
  const input = get('--input').length > 0;
  const override = get('-H', '--header').some((h) => /method-override/i.test(h.v));
  const mutating = override || (method
    ? method.exp || !/^(get|head)$/i.test(method.v)
    : input || fields.length > 0);
  for (const endpoint of parsed.positionals.slice(0, 1)) {
    classifyApi(ctx, { endpoint, mutating, fields, hidden: input, ...(env ? { repo: env } : {}) }, 'gh api');
  }
}

const HTTP_DATA_OPTIONS = [
  '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json', '-F', '--form',
  '--form-string', '-T', '--upload-file', '--post-data', '--post-file', '--body-data', '--body-file',
];

function analyzeHttp(ctx: Context, program: string, args: Word[]): void {
  const urls = args.filter((w) => /(^|\/\/|=|@)api\.github\.com([:/?#]|$)/i.test(w.v));
  if (urls.length === 0) return;
  const httpie = program === 'http' || program === 'https' || program === 'xh';
  const parsed = parseArgs(args, new Set([
    ...(httpie ? [] : HTTP_DATA_OPTIONS), '-X', '--request', '--method', '-H', '--header', '-o', '--output',
    '-u', '--user', '-A', '--user-agent', '-w', '--write-out',
  ]));
  const get = (...names: string[]) => names.flatMap((n) => parsed.values.get(n) ?? []);
  let method = get('-X', '--request', '--method').at(-1);
  let fields = get(...HTTP_DATA_OPTIONS);
  let hidden = fields.some((f) => f.v.startsWith('@')) || get('-T', '--upload-file', '--post-file', '--body-file').length > 0;
  if (httpie) {
    method = parsed.positionals.find((w) => /^[A-Z]+$/.test(w.v)) ?? method;
    fields = parsed.positionals.filter((w) => !urls.includes(w) && /(:=|=(?!=)|@)/.test(w.v));
    hidden = fields.some((f) => f.v.includes('@'));
    // Fields are `key=value`; graphql queries use the same form as `gh api`.
  }
  const getFlag = parsed.flags.has('-G') || parsed.flags.has('--get');
  const mutating = method
    ? method.exp || !/^(get|head)$/i.test(method.v)
    : !getFlag && (fields.length > 0 || hidden);
  // A JSON payload carries the query as a property.
  const normalized = fields.map((f) => {
    const json = /^\s*\{\s*"query"\s*:\s*"([\s\S]*)/.exec(f.v);
    return json ? { v: `query=${json[1]}`, exp: f.exp } : f;
  });
  for (const url of urls) {
    const endpoint = { v: url.v.replace(/^.*?api\.github\.com(?::\d+)?/i, ''), exp: url.exp };
    classifyApi(ctx, { endpoint, mutating, fields: normalized, hidden }, `${program} to the GitHub API`);
  }
}

const GIT_PUSH_VALUE_OPTIONS = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);

function analyzePush(ctx: Context, args: Word[], env: Word | undefined): void {
  const parsed = parseArgs(args, GIT_PUSH_VALUE_OPTIONS);
  if (parsed.flags.has('--dry-run') || parsed.flags.has('-n') || parsed.flags.has('--help')) return;
  const action = 'git push';
  if (['--all', '--mirror', '--branches'].some((f) => parsed.flags.has(f))) return unknown(ctx, `${action} of all branches`);
  if (args.some((w) => w.exp)) return unknown(ctx, action);
  const refspecs = parsed.positionals.slice(parsed.values.has('--repo') ? 0 : 1).map((w) => w.v);
  const base = { kind: 'pr' as const, push: true, action, ...(env && !env.exp ? { repo: env.v } : {}) };
  const current = () => {
    if (ctx.state.branch === null) unknown(ctx, action);
    else emit(ctx, { ...base, ...(ctx.state.branch ? { ref: ctx.state.branch } : {}) });
  };
  if (refspecs.length === 0) {
    if (!parsed.flags.has('--tags')) current();
    return;
  }
  for (let i = 0; i < refspecs.length; i++) {
    if (refspecs[i] === 'tag') {
      i++;
      continue;
    }
    const spec = refspecs[i].replace(/^\+/, '');
    const colon = spec.indexOf(':');
    let dst = colon >= 0 ? spec.slice(colon + 1) : spec;
    if (dst.startsWith('refs/tags/')) continue;
    dst = dst.replace(/^refs\/heads\//, '').replace(/^heads\//, '');
    if (dst === 'HEAD' || dst === '@') current();
    else if (!dst || dst.startsWith('refs/') || dst.startsWith('-') || /[*?[\]{}~^]/.test(dst)) unknown(ctx, action);
    else emit(ctx, { ...base, ref: dst });
  }
}

function analyzeGit(ctx: Context, args: Word[], env: Word | undefined): void {
  const saved = ctx.state.cwd;
  let cwd = saved;
  let i = 0;
  for (; i < args.length && args[i].v.startsWith('-'); i++) {
    const v = args[i].v;
    if (v === '-C' || (v.startsWith('-C') && v.length > 2)) {
      cwd = moveTo(cwd, v === '-C' ? args[++i] : { v: v.slice(2), exp: args[i].exp });
    } else if (v === '--git-dir' || v === '--work-tree') {
      cwd = null;
      i++;
    } else if (v.startsWith('--git-dir=') || v.startsWith('--work-tree=')) cwd = null;
    else if (v === '-c' || v === '--namespace' || v === '--exec-path') i++;
  }
  const sub = args[i];
  if (!sub) return;
  const rest = args.slice(i + 1);
  if (sub.v === 'push') {
    ctx.state.cwd = cwd;
    analyzePush(ctx, rest, env);
    ctx.state.cwd = saved;
  } else if (sub.v === 'checkout' || sub.v === 'switch') {
    const create = rest.findIndex((w) => ['-b', '-B', '-c', '-C', '--create', '--orphan'].includes(w.v));
    if (create >= 0) ctx.state.branch = rest[create + 1] && !rest[create + 1].exp ? rest[create + 1].v : null;
    else if (!rest.some((w) => w.v === '--') && rest.filter((w) => !w.v.startsWith('-') || w.v === '-').length === 1) {
      ctx.state.branch = null;
    }
  } else if (sub.exp && args.some((w) => w.v === 'push')) unknown(ctx, 'git command with a variable subcommand');
}

function moveTo(cwd: string | null | undefined, target: Word | undefined): string | null {
  if (!target) return os.homedir();
  if (target.exp || target.v === '-') return null;
  const value = target.v.replace(/^~(?=$|\/)/, os.homedir());
  if (value.startsWith('~')) return null;
  if (path.isAbsolute(value)) return path.normalize(value);
  return cwd === null ? null : path.join(cwd ?? '.', value);
}

const KEYWORDS = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'coproc']);
const PREFIXES: Record<string, string[]> = {
  sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T'],
  doas: ['-u', '-C'],
  env: ['-u', '-C', '-S', '--unset', '--chdir', '--split-string'],
  nice: ['-n'],
  timeout: ['-s', '-k', '--signal', '--kill-after'],
  stdbuf: ['-i', '-o', '-e'],
  ionice: ['-c', '-n', '-p'],
  nohup: [], time: [], command: [], exec: ['-a'], builtin: [], setsid: [], unbuffer: [], chronic: [],
};
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const MENTIONS_GITHUB = /\bgh\b|api\.github\.com|\bgit\b[\s\S]*\bpush\b/;
const XARGS_VALUE_OPTIONS = new Set(['-I', '-n', '-P', '-d', '-a', '-E', '-L', '-s', '--max-args', '--max-procs', '--delimiter', '--arg-file']);
const SSH_VALUE_OPTIONS = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w', '-B']);

function script(ctx: Context, text: string, remote = false): void {
  if (ctx.depth >= MAX_DEPTH) return unknown(ctx, 'deeply nested command');
  const events: ShellEvent[] = [];
  lex(text, 0, false, events, 0);
  const inner: Context = { ...ctx, depth: ctx.depth + 1, state: { ...ctx.state }, remote: ctx.remote || remote };
  const stack: State[] = [];
  for (const ev of events) {
    if (ev.t === 'open') stack.push({ ...inner.state });
    else if (ev.t === 'close') inner.state = stack.pop() ?? inner.state;
    else command(inner, ev.words, ev.piped, ev.heredocs);
  }
}

function command(ctx: Context, words: Word[], piped: boolean, heredocs: string[]): void {
  let env = ctx.state.ghRepo;
  let i = 0;
  let cwd = ctx.state.cwd;
  const skipAssignments = () => {
    for (; i < words.length; i++) {
      const m = /^([A-Za-z_]\w*)\+?=([\s\S]*)$/.exec(words[i].v);
      if (!m) return;
      if (m[1] === 'GH_REPO') env = { v: m[2], exp: words[i].exp };
    }
  };
  for (;;) {
    skipAssignments();
    const word = words[i];
    if (!word) break;
    if (KEYWORDS.has(word.v)) {
      i++;
      continue;
    }
    const name = path.basename(word.v);
    const valueOptions = PREFIXES[name];
    if (!valueOptions) break;
    i++;
    while (i < words.length && words[i].v.startsWith('-')) {
      const opt = words[i].v;
      if (name === 'command' && /^-[vV]/.test(opt)) return;
      if (name === 'env' && (opt === '-S' || opt.startsWith('--split-string'))) {
        const text = opt.includes('=') ? opt.slice(opt.indexOf('=') + 1) : words[i + 1]?.v ?? '';
        return script(ctx, text);
      }
      if ((name === 'env' && (opt === '-C' || opt === '--chdir')) || (name === 'sudo' && opt === '-D')) {
        cwd = moveTo(cwd, words[i + 1]);
      } else if (name === 'env' && opt.startsWith('--chdir=')) {
        cwd = moveTo(cwd, { v: opt.slice(8), exp: words[i].exp });
      }
      if (valueOptions.includes(opt)) i++;
      i++;
    }
    if (name === 'timeout') i++;
  }
  if (words.length > 0 && i >= words.length) {
    // Assignments only: they stay for the rest of the script.
    if (env) ctx.state.ghRepo = env;
    return;
  }
  const head = words[i];
  const args = words.slice(i + 1);
  const name = path.basename(head.v).replace(/\.exe$/i, '');
  const saved = ctx.state.cwd;
  ctx.state.cwd = cwd;
  const restore = () => {
    ctx.state.cwd = saved;
  };

  if (head.exp) {
    // `$GH pr merge`: the program is unknown but the arguments look like gh.
    const at = args.findIndex((w) => w.v === 'issue' || w.v === 'pr');
    const verb = args[at + 1]?.v;
    if (at >= 0 && verb && !READ_ONLY[args[at].v as 'issue' | 'pr'].has(verb) && verb !== 'create') {
      unknown(ctx, 'command run through a variable');
    } else if (args[0]?.v === 'api') analyzeApi(ctx, args.slice(1), env);
    return restore();
  }
  if (name === 'cd' || name === 'pushd') {
    ctx.state.cwd = moveTo(saved, args.find((w) => !w.v.startsWith('-') || w.v === '-'));
    return;
  }
  if (name === 'popd') {
    ctx.state.cwd = null;
    return;
  }
  if (name === 'export' || name === 'declare' || name === 'typeset') {
    for (const w of args) {
      if (w.v.startsWith('GH_REPO=')) ctx.state.ghRepo = { v: w.v.slice(8), exp: w.exp };
    }
    return restore();
  }

  if (name === 'gh') analyzeGh(ctx, args, env);
  else if (name === 'git') analyzeGit(ctx, args, env);
  else if (['curl', 'wget', 'http', 'https', 'xh'].includes(name)) analyzeHttp(ctx, name, args);
  else if (name === 'eval' || name === 'watch') {
    const from = name === 'watch' ? args.findIndex((w, k) => !w.v.startsWith('-') && !/^(-n|--interval)$/.test(args[k - 1]?.v ?? '')) : 0;
    if (from >= 0) script(ctx, args.slice(from).map((w) => w.v).join(' '));
  } else if (name === 'trap') {
    if (args[0]) script(ctx, args[0].v);
  } else if (SHELLS.has(name) || name === 'su' || name === 'flock') {
    const c = args.findIndex((w) => /^-[A-Za-z]*c$/.test(w.v) || w.v === '--command');
    if (c >= 0) {
      const text = args.slice(c + 1).find((w) => !w.v.startsWith('-'));
      if (text) script(ctx, text.v);
    } else if (name === 'flock') {
      const rest = args.filter((w) => !w.v.startsWith('-')).slice(1);
      if (rest.length > 0) command(ctx, rest, piped, heredocs);
    } else if (SHELLS.has(name) && args.every((w) => w.v.startsWith('-'))) {
      if (heredocs.length > 0) for (const doc of heredocs) script(ctx, doc);
      else if (piped && MENTIONS_GITHUB.test(ctx.text)) unknown(ctx, 'commands piped into a shell');
    }
  } else if (name === 'xargs' || name === 'parallel') {
    let k = 0;
    while (k < args.length && args[k].v.startsWith('-')) k += XARGS_VALUE_OPTIONS.has(args[k].v) ? 2 : 1;
    // The extra arguments come from stdin, so they are unknown.
    if (k < args.length) command(ctx, [...args.slice(k), { v: '$stdin', exp: true }], false, []);
  } else if (name === 'find') {
    for (let k = 0; k < args.length; k++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(args[k].v)) continue;
      let end = k + 1;
      while (end < args.length && args[end].v !== ';' && args[end].v !== '+') end++;
      command(ctx, args.slice(k + 1, end), false, []);
      k = end;
    }
  } else if (name === 'ssh') {
    let k = 0;
    while (k < args.length && args[k].v.startsWith('-')) k += SSH_VALUE_OPTIONS.has(args[k].v) ? 2 : 1;
    const remote = args.slice(k + 1).map((w) => w.v).join(' ');
    if (remote) script(ctx, remote, true);
    else for (const doc of heredocs) script(ctx, doc, true);
  }
  restore();
}

// --- MCP tools ---

function classifyMcp(toolName: string, input: Record<string, unknown>): GithubMutation[] {
  const tool = toolName.split('__').at(-1)!.toLowerCase();
  if (/^(get|list|search|download)(_|$)|_read$/.test(tool)) return [];
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : undefined);
  const owner = text('owner');
  const name = text('repo');
  const repo = owner && name ? `${owner}/${name}` : undefined;
  const action = `MCP ${tool}`;
  if (tool === 'create_issue') return [];
  if (tool === 'create_pull_request') {
    const ctx: Context = { state: {}, out: [], depth: 0, text: '', remote: false };
    references(ctx, [text('title') ?? '', text('body') ?? ''], repo, action);
    return ctx.out;
  }
  const raw = ['issue_number', 'pull_number', 'pullNumber', 'issueNumber', 'number']
    .map((key) => input[key])
    .find((v) => v !== undefined && v !== null);
  const number = /^\d+$/.test(String(raw)) ? String(raw) : undefined;
  if (repo && number) {
    return [{ kind: /(pull|merge|review|(^|_)pr(_|$))/.test(tool) ? 'pr' : 'issue', ref: number, repo, action }];
  }
  return /(^|_)(issues?|pull|pr|comment|review|merge)/.test(tool) ? [{ kind: 'unknown-item', action }] : [];
}

/** What a tool call may change on GitHub issues and PRs. Empty for read-only and unrelated calls. */
export function classifyGithubCall(toolName: string, input: unknown): GithubMutation[] {
  const data = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  if (toolName.startsWith('mcp__')) {
    if (toolName.startsWith('mcp__tillr__') || !/^mcp__.*github/i.test(toolName)) return [];
    return classifyMcp(toolName, data);
  }
  if (toolName !== 'Bash' || typeof data.command !== 'string') return [];
  const ctx: Context = { state: {}, out: [], depth: 0, text: data.command, remote: false };
  script(ctx, data.command);
  return ctx.out;
}
