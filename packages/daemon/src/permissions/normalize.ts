import path from 'node:path';

export interface NormalizedCall {
  tool: string;
  kind: 'read' | 'write' | 'exec' | 'network' | 'mcp' | 'other';
  paths: string[];
  commands: string[];
  hosts: string[];
  segments: Array<{ command: string; hosts: string[] }>;
}

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function resolvePath(value: string, cwd: string, home: string): string {
  const expanded = value === '~' ? home : value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\')) ? path.join(home, value.slice(2)) : value;
  return path.normalize(path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded));
}

function splitCommands(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | '`' | undefined;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      current += char;
      escaped = true;
      continue;
    }
    if (quote) {
      current += char;
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '&' && command[i + 1] === '&' || char === '|' && command[i + 1] === '|') {
      const segment = current.trim();
      if (segment) segments.push(segment);
      current = '';
      i++;
      continue;
    }
    if (
      char === ';' ||
      char === '|' ||
      char === '\n' ||
      char === '\r' ||
      (char === '&' && command[i + 1] !== '&' && command[i + 1] !== '>' && command[i - 1] !== '>' && command[i - 1] !== '<')
    ) {
      const segment = current.trim();
      if (segment) segments.push(segment);
      current = '';
      continue;
    }
    current += char;
  }
  const segment = current.trim();
  if (segment) segments.push(segment);
  return segments;
}

function extractHosts(values: string[]): string[] {
  const hosts = new Set<string>();
  for (const value of values) {
    for (const match of value.matchAll(/\bhttps?:\/\/[^\s"'<>]+/gi)) {
      const candidate = match[0].replace(/[),.;]+$/, '');
      try {
        const hostname = new URL(candidate).hostname.toLowerCase();
        hosts.add(cleanHost(hostname) ?? hostname.replace(/\.+$/, ''));
      } catch {
        // Ignore malformed URL-like text.
      }
    }
  }
  return [...hosts];
}

/**
 * Splits one command segment into shell words, removing quotes and escapes.
 * Unquoted redirections (`>out`, `2>&1`, `< in`) and their targets are dropped.
 */
function shellWords(command: string): string[] {
  const words: string[] = [];
  let current = '';
  let inWord = false;
  let quote: "'" | '"' | undefined;
  let dropNext = false;
  const endWord = () => {
    if (inWord) {
      if (dropNext) dropNext = false;
      else words.push(current);
    }
    current = '';
    inWord = false;
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote) {
      if (char === quote) quote = undefined;
      else if (char === '\\' && quote === '"' && i + 1 < command.length) current += command[++i];
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
      continue;
    }
    if (char === '\\' && i + 1 < command.length) {
      current += command[++i];
      inWord = true;
      continue;
    }
    if (/\s/.test(char)) {
      endWord();
      continue;
    }
    if (char === '>' || char === '<') {
      // A pure fd number (`2>`) or `&` (`&>`, `&>>`) belongs to the redirection.
      if (/^\d+$/.test(current) || (char === '>' && current === '&')) {
        current = '';
        inWord = false;
      } else {
        endWord();
      }
      while (command[i + 1] === '>' || command[i + 1] === '<' || command[i + 1] === '&' || command[i + 1] === '|') i++;
      // `>&1` / `<&0` duplicate an fd: the target is that fd, drop it too.
      dropNext = true;
      continue;
    }
    current += char;
    inWord = true;
  }
  endWord();
  return words;
}

// Single labels are accepted: they are valid ssh aliases / LAN names, and the
// callers only pass words that the command itself treats as a host or URL.
const HOSTNAME = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*$/i;
const IPV6 = /^\[[0-9a-f:.]+\]$/i;

function cleanHost(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const host = value.toLowerCase().replace(/\.$/, '');
  if (IPV6.test(host)) return host.slice(1, -1);
  return HOSTNAME.test(host) ? host : undefined;
}

/** Host of a URL with any scheme (`ssh://`, `git://`, `ftp://`, ...). */
function hostFromUrl(value: string): string | undefined {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return undefined;
  try {
    return cleanHost(new URL(value).hostname);
  } catch {
    return undefined;
  }
}

/** `host`, `host:port`, `host/path`, `user@host` (no scheme), as used by curl/wget/ssh. */
function hostFromBare(value: string): string | undefined {
  const fromUrl = hostFromUrl(value);
  if (fromUrl) return fromUrl;
  const match = /^(?:[^@\s/]+@)?(\[[0-9a-f:.]+\]|[^:/?#@\s]+)(?::\d+)?(?:[/?#].*)?$/i.exec(value);
  return cleanHost(match?.[1]);
}

/** scp/rsync style remote: `[user@]host:path` or rsync `host::module`. */
function hostFromRemoteSpec(value: string): string | undefined {
  const fromUrl = hostFromUrl(value);
  if (fromUrl) return fromUrl;
  const match = /^(?:[^@\s/:]+@)?(\[[0-9a-f:.]+\]|[^:/@\s]+):/i.exec(value);
  if (!match) return undefined;
  // Bare names are valid ssh aliases (`scp build:out .`) but also look like
  // Windows drive letters; require more than one character.
  if (match[1].length < 2) return undefined;
  return cleanHost(match[1]);
}

interface CommandSpec {
  /** Options whose value is the next word (and is not itself a host). */
  valueOptions: Set<string>;
  /** Options whose value is a host (proxy, jump host, ...). */
  hostOptions?: Set<string>;
  /** How positional arguments name hosts. */
  positional: 'bare-all' | 'bare-first' | 'remote-spec';
}

const optionSet = (...names: string[]) => new Set(names);

const COMMAND_SPECS: Record<string, CommandSpec> = {
  curl: {
    valueOptions: optionSet(
      '-o', '-H', '-d', '-X', '-u', '-A', '-e', '-F', '-T', '-w', '-b', '-c', '-K', '-m', '-r', '-E',
      '-C', '-Y', '-y', '-z', '-D', '-U', '-Q', '-t', '-P',
      '--output', '--header', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--json',
      '--request', '--user', '--user-agent', '--referer', '--form', '--upload-file', '--write-out',
      '--cookie', '--cookie-jar', '--config', '--max-time', '--connect-timeout', '--retry', '--range',
      '--cert', '--key', '--cacert', '--capath', '--dump-header', '--resolve', '--connect-to',
      '--output-dir', '--proxy-user', '--oauth2-bearer',
    ),
    hostOptions: optionSet('-x', '--proxy', '--url'),
    positional: 'bare-all',
  },
  wget: {
    valueOptions: optionSet(
      '-O', '-o', '-a', '-P', '-U', '-t', '-T', '-w', '-e', '-i', '-B', '-Q', '-l', '-A', '-R', '-D', '-I', '-X',
      '--output-document', '--output-file', '--append-output', '--directory-prefix', '--user-agent',
      '--tries', '--timeout', '--wait', '--execute', '--input-file', '--base', '--quota', '--level',
      '--accept', '--reject', '--domains', '--header', '--post-data', '--post-file', '--user', '--password',
      '--http-user', '--http-password', '--load-cookies', '--save-cookies', '--ca-certificate',
      '--certificate', '--private-key', '--method', '--body-data', '--body-file', '--referer',
    ),
    positional: 'bare-all',
  },
  ssh: {
    valueOptions: optionSet(
      '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w', '-B',
    ),
    hostOptions: optionSet('-J'),
    positional: 'bare-first',
  },
  mosh: { valueOptions: optionSet('--ssh', '--port', '-p', '--predict'), positional: 'bare-first' },
  sftp: {
    valueOptions: optionSet('-B', '-b', '-c', '-D', '-F', '-i', '-l', '-o', '-P', '-R', '-S', '-s', '-X'),
    hostOptions: optionSet('-J'),
    positional: 'bare-first',
  },
  scp: {
    valueOptions: optionSet('-c', '-D', '-F', '-i', '-l', '-o', '-P', '-S', '-X'),
    hostOptions: optionSet('-J'),
    positional: 'remote-spec',
  },
  rsync: {
    valueOptions: optionSet(
      '-e', '--rsh', '-f', '--filter', '--exclude', '--include', '--exclude-from', '--include-from',
      '--files-from', '-T', '--temp-dir', '--log-file', '--password-file', '--chmod', '--chown', '-B',
      '--block-size', '--compare-dest', '--copy-dest', '--link-dest', '--partial-dir', '--backup-dir',
      '--suffix', '--bwlimit', '--timeout', '--port', '--rsync-path',
    ),
    positional: 'remote-spec',
  },
  nc: {
    valueOptions: optionSet('-p', '-s', '-w', '-i', '-X', '-T', '-I', '-O', '-V'),
    hostOptions: optionSet('-x'),
    positional: 'bare-first',
  },
  ncat: {
    valueOptions: optionSet('-p', '-s', '-w', '-i', '-e', '-c', '--proxy-type', '--proxy-auth'),
    hostOptions: optionSet('--proxy'),
    positional: 'bare-first',
  },
  telnet: { valueOptions: optionSet('-l', '-n', '-e', '-b'), positional: 'bare-first' },
  ftp: { valueOptions: optionSet('-P', '-o', '-s'), positional: 'bare-first' },
  ping: { valueOptions: optionSet('-c', '-i', '-I', '-s', '-t', '-W', '-w', '-p', '-Q', '-M'), positional: 'bare-first' },
};

/** Words that run the next word as the actual command. */
const COMMAND_PREFIXES = new Set(['sudo', 'env', 'nohup', 'time', 'command', 'exec', 'nice', 'doas', 'stdbuf', 'timeout']);
const PREFIX_VALUE_OPTIONS: Record<string, Set<string>> = {
  sudo: optionSet('-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T'),
  doas: optionSet('-u', '-C'),
  env: optionSet('-u', '-C', '-S'),
  nice: optionSet('-n'),
  timeout: optionSet('-s', '-k', '--signal', '--kill-after'),
  stdbuf: optionSet('-i', '-o', '-e'),
};

/** git subcommands that contact a remote, with the remote name/url as first positional. */
const GIT_NETWORK_SUBCOMMANDS = new Set(['push', 'pull', 'fetch', 'clone', 'ls-remote', 'remote', 'submodule']);
const GIT_GLOBAL_VALUE_OPTIONS = optionSet('-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path');
const GIT_VALUE_OPTIONS = optionSet(
  '-o', '--push-option', '--receive-pack', '--upload-pack', '--exec', '-b', '--branch', '--origin',
  '--depth', '--shallow-since', '--shallow-exclude', '--reference', '--reference-if-able',
  '--separate-git-dir', '-j', '--jobs', '--filter', '--template', '--config', '--server-option',
  '--negotiation-tip', '--refmap', '--name',
);
/** `git remote add` options that take a separate value. */
const GIT_REMOTE_VALUE_OPTIONS = optionSet('-t', '-m', '--track', '--master');

export interface NormalizeOptions {
  /**
   * Resolves a named git remote (e.g. `origin`) to all its URLs for the given
   * cwd (push URLs when `push` is true). Without it, only URL/scp-style git
   * remotes yield hosts.
   */
  resolveGitRemote?: (remote: string, cwd: string, push: boolean) => string[];
}

function stripCommandPrefixes(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      i++;
      continue;
    }
    const prefix = path.basename(word);
    if (COMMAND_PREFIXES.has(prefix)) {
      i++;
      const valueOptions = PREFIX_VALUE_OPTIONS[prefix];
      // Skip the prefix's own options (and their values), then a timeout/nice duration.
      while (i < words.length && (words[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) {
        if (valueOptions?.has(words[i])) i++;
        i++;
      }
      if (prefix === 'timeout' && /^\d/.test(words[i] ?? '')) i++;
      continue;
    }
    break;
  }
  return words.slice(i);
}

function hostsFromSpec(spec: CommandSpec, args: string[]): string[] {
  const hosts: string[] = [];
  const addHosts = (value: string | undefined) => {
    for (const part of (value ?? '').split(',')) {
      const host = hostFromBare(part);
      if (host) hosts.push(host);
    }
  };
  const addPositional = (value: string) => {
    const host = spec.positional === 'remote-spec' ? hostFromRemoteSpec(value) : hostFromBare(value);
    if (host) hosts.push(host);
  };
  let firstPositionalSeen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      const rest = args.slice(i + 1);
      for (const value of spec.positional === 'bare-first' ? rest.slice(0, firstPositionalSeen ? 0 : 1) : rest) {
        addPositional(value);
      }
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq > 0 ? arg.slice(0, eq) : arg;
      const inlineValue = eq > 0 ? arg.slice(eq + 1) : undefined;
      if (spec.hostOptions?.has(name)) addHosts(inlineValue ?? args[++i]);
      else if (spec.valueOptions.has(name) && inlineValue === undefined) i++;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      // Short option cluster (`-vp 22`, `-4ikey`, `-Jjump`): the first option
      // that takes a value consumes the rest of the cluster or the next word.
      for (let k = 1; k < arg.length; k++) {
        const name = `-${arg[k]}`;
        const isHost = spec.hostOptions?.has(name) ?? false;
        if (!isHost && !spec.valueOptions.has(name)) continue;
        const attached = arg.slice(k + 1);
        const value = attached.length > 0 ? attached : args[++i];
        if (isHost) addHosts(value);
        break;
      }
      continue;
    }
    if (spec.positional === 'bare-first' && firstPositionalSeen) continue;
    firstPositionalSeen = true;
    addPositional(arg);
  }
  return hosts;
}

function hostFromGitUrl(url: string): string | undefined {
  return hostFromRemoteSpec(url) ?? hostFromUrl(url);
}

function gitHosts(args: string[], cwd: string, options: NormalizeOptions): string[] {
  let effectiveCwd = cwd;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const arg = args[i];
    if (arg === '-C' && args[i + 1] !== undefined) {
      effectiveCwd = path.resolve(effectiveCwd, args[++i]);
    } else if (arg.startsWith('-C') && arg.length > 2) {
      effectiveCwd = path.resolve(effectiveCwd, arg.slice(2));
    } else if (GIT_GLOBAL_VALUE_OPTIONS.has(arg)) {
      i++;
    }
    i++;
  }
  const subcommand = args[i];
  if (!subcommand || !GIT_NETWORK_SUBCOMMANDS.has(subcommand)) return [];
  let rest = args.slice(i + 1);
  if (subcommand === 'remote') {
    // Only `git remote add <name> <url>` / `set-url <name> <url>` name a host directly.
    if (rest[0] !== 'add' && rest[0] !== 'set-url') return [];
    const positionals: string[] = [];
    for (let j = 1; j < rest.length; j++) {
      if (rest[j].startsWith('-')) {
        if (GIT_REMOTE_VALUE_OPTIONS.has(rest[j])) j++;
        continue;
      }
      positionals.push(rest[j]);
    }
    const host = positionals[1] ? hostFromGitUrl(positionals[1]) ?? hostFromBare(positionals[1]) : undefined;
    return host ? [host] : [];
  }
  if (subcommand === 'submodule') {
    if (rest[0] !== 'add') return [];
    rest = rest.slice(1);
  }
  const targets: string[] = [];
  let positional: string | undefined;
  for (let j = 0; j < rest.length; j++) {
    const arg = rest[j];
    if (arg === '--') {
      positional = rest[j + 1];
      break;
    }
    if (arg.startsWith('-')) {
      // `--repo` (push) names the destination explicitly, like a positional.
      if (arg === '--repo') {
        if (rest[j + 1] !== undefined) targets.push(rest[++j]);
      } else if (arg.startsWith('--repo=')) {
        targets.push(arg.slice('--repo='.length));
      } else if (GIT_VALUE_OPTIONS.has(arg)) {
        j++;
      }
      continue;
    }
    positional = arg;
    break;
  }
  if (positional) targets.push(positional);
  const resolvesNames = subcommand !== 'clone' && subcommand !== 'submodule';
  // Without an explicit remote, git usually contacts the upstream; approximate with origin.
  if (targets.length === 0 && resolvesNames) targets.push('origin');

  const hosts = new Set<string>();
  for (const target of targets) {
    const direct = hostFromGitUrl(target);
    if (direct) {
      hosts.add(direct);
    } else if (resolvesNames && /^[\w.-]+$/.test(target) && options.resolveGitRemote) {
      for (const url of options.resolveGitRemote(target, effectiveCwd, subcommand === 'push')) {
        const host = hostFromGitUrl(url);
        if (host) hosts.add(host);
      }
    }
  }
  return [...hosts];
}

/**
 * Hosts contacted by one Bash command segment: any `http(s)://` URL in the text
 * plus scheme-less targets of known network commands (`curl x.com`, `ssh host`,
 * `scp host:path`, `git push origin`, ...). Over-extraction is preferred to
 * under-extraction: extra hosts only add evaluation units.
 */
function extractSegmentHosts(command: string, cwd: string, options: NormalizeOptions): string[] {
  const hosts = new Set(extractHosts([command]));
  const words = stripCommandPrefixes(shellWords(command));
  const program = words[0] ? path.basename(words[0]) : undefined;
  if (program) {
    const args = words.slice(1);
    const found = program === 'git'
      ? gitHosts(args, cwd, options)
      : COMMAND_SPECS[program]
        ? hostsFromSpec(COMMAND_SPECS[program], args)
        : [];
    for (const host of found) hosts.add(host);
  }
  return [...hosts];
}

export function normalizeClaudeCall(
  toolName: string,
  input: unknown,
  cwd: string,
  home: string,
  options: NormalizeOptions = {},
): NormalizedCall {
  const data = asRecord(input);
  let kind: NormalizedCall['kind'] = 'other';
  if (READ_TOOLS.has(toolName)) kind = 'read';
  else if (WRITE_TOOLS.has(toolName)) kind = 'write';
  else if (toolName === 'Bash') kind = 'exec';
  else if (toolName === 'WebFetch' || toolName === 'WebSearch') kind = 'network';
  else if (toolName.startsWith('mcp__')) kind = 'mcp';

  const paths: string[] = [];
  const addPath = (value: unknown) => {
    const filePath = stringValue(value);
    if (filePath) paths.push(resolvePath(filePath, cwd, home));
  };

  addPath(data.file_path);
  addPath(data.notebook_path);
  addPath(data.path);
  if (toolName === 'MultiEdit' && Array.isArray(data.edits)) {
    for (const edit of data.edits) addPath(asRecord(edit).file_path);
  }

  const commandValue = stringValue(data.command);
  const commands = toolName === 'Bash' && commandValue ? splitCommands(commandValue) : [];
  const segments = commands.map((command) => ({ command, hosts: extractSegmentHosts(command, cwd, options) }));
  // For Bash, `hosts` is just the union: the engine evaluates Bash hosts per
  // segment (`segments`), pairing each host with the command that contacts it.
  const hosts = toolName === 'WebSearch'
    ? ['*']
    : toolName === 'WebFetch'
      ? extractHosts([stringValue(data.url) ?? ''])
      : [...new Set(segments.flatMap((segment) => segment.hosts))];

  return {
    tool: toolName,
    kind,
    paths: [...new Set(paths)],
    commands,
    hosts,
    segments,
  };
}

export { splitCommands };
