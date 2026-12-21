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

function resolvePath(value: string, cwd: string, home: string): string {
  const expanded = value === '~' ? home : value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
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
        hosts.add(new URL(candidate).hostname.toLowerCase());
      } catch {
        // Ignore malformed URL-like text.
      }
    }
  }
  return [...hosts];
}

/** Splits one command segment into shell words, removing quotes and escapes. */
function shellWords(command: string): string[] {
  const words: string[] = [];
  let current = '';
  let inWord = false;
  let quote: "'" | '"' | undefined;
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
      if (inWord) words.push(current);
      current = '';
      inWord = false;
      continue;
    }
    current += char;
    inWord = true;
  }
  if (inWord) words.push(current);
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
  const host = match[1];
  if (host.length < 2) return undefined;
  return IPV6.test(host) ? host.slice(1, -1).toLowerCase() : host.toLowerCase();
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
  nc: { valueOptions: optionSet('-p', '-s', '-w', '-i', '-X', '-x', '-T', '-I', '-O', '-V'), positional: 'bare-first' },
  ncat: { valueOptions: optionSet('-p', '-s', '-w', '-i', '-e', '-c', '-x', '--proxy', '--proxy-type'), positional: 'bare-first' },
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
};

/** git subcommands that contact a remote, with the remote name/url as first positional. */
const GIT_NETWORK_SUBCOMMANDS = new Set(['push', 'pull', 'fetch', 'clone', 'ls-remote', 'remote', 'submodule']);
const GIT_GLOBAL_VALUE_OPTIONS = optionSet('-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path');
const GIT_VALUE_OPTIONS = optionSet(
  '-o', '--push-option', '--receive-pack', '--upload-pack', '--repo', '-b', '--branch', '--origin',
  '--depth', '--shallow-since', '--shallow-exclude', '--reference', '--separate-git-dir', '-j', '--jobs',
  '--filter', '--template', '--config', '--recurse-submodules',
);

export interface NormalizeOptions {
  /**
   * Resolves a named git remote (e.g. `origin`) to its URL for the given cwd.
   * Without it, only URL/scp-style git remotes yield hosts.
   */
  resolveGitRemote?: (remote: string, cwd: string) => string | undefined;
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
  let firstPositionalSeen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      for (const rest of args.slice(i + 1)) {
        const host = spec.positional === 'remote-spec' ? hostFromRemoteSpec(rest) : hostFromBare(rest);
        if (host) hosts.push(host);
        if (spec.positional === 'bare-first') break;
      }
      break;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const eq = arg.indexOf('=');
      const name = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
      const inlineValue = arg.startsWith('--') && eq > 0 ? arg.slice(eq + 1) : undefined;
      if (spec.hostOptions?.has(name)) {
        const value = inlineValue ?? args[++i];
        for (const part of (value ?? '').split(',')) {
          const host = hostFromBare(part);
          if (host) hosts.push(host);
        }
      } else if (spec.valueOptions.has(name) && inlineValue === undefined) {
        i++;
      } else if (!arg.startsWith('--') && arg.length > 2) {
        // Attached short option value (`-J host`, `-p22`): check host options.
        const short = arg.slice(0, 2);
        if (spec.hostOptions?.has(short)) {
          const host = hostFromBare(arg.slice(2));
          if (host) hosts.push(host);
        }
      }
      continue;
    }
    if (spec.positional === 'bare-first' && firstPositionalSeen) continue;
    firstPositionalSeen = true;
    const host = spec.positional === 'remote-spec' ? hostFromRemoteSpec(arg) : hostFromBare(arg);
    if (host) hosts.push(host);
  }
  return hosts;
}

function gitHosts(args: string[], cwd: string, options: NormalizeOptions): string[] {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    if (GIT_GLOBAL_VALUE_OPTIONS.has(args[i])) i++;
    i++;
  }
  const subcommand = args[i];
  if (!subcommand || !GIT_NETWORK_SUBCOMMANDS.has(subcommand)) return [];
  let rest = args.slice(i + 1);
  if (subcommand === 'remote') {
    // Only `git remote add <name> <url>` / `set-url <name> <url>` name a host directly.
    if (rest[0] !== 'add' && rest[0] !== 'set-url') return [];
    const positionals = rest.slice(1).filter((arg) => !arg.startsWith('-'));
    const host = positionals[1] ? hostFromRemoteSpec(positionals[1]) ?? hostFromBare(positionals[1]) : undefined;
    return host ? [host] : [];
  }
  if (subcommand === 'submodule') {
    if (rest[0] !== 'add') return [];
    rest = rest.slice(1);
  }
  let remote: string | undefined;
  for (let j = 0; j < rest.length; j++) {
    const arg = rest[j];
    if (arg === '--') {
      remote = rest[j + 1];
      break;
    }
    if (arg.startsWith('-')) {
      if (GIT_VALUE_OPTIONS.has(arg)) j++;
      continue;
    }
    remote = arg;
    break;
  }
  if (!remote) {
    if (subcommand === 'clone') return [];
    // Without an explicit remote, git usually contacts the upstream; approximate with origin.
    remote = 'origin';
  }
  const direct = hostFromRemoteSpec(remote) ?? hostFromUrl(remote);
  if (direct) return [direct];
  if (/^[\w.-]+$/.test(remote) && options.resolveGitRemote) {
    const url = options.resolveGitRemote(remote, cwd);
    const host = url ? hostFromRemoteSpec(url) ?? hostFromUrl(url) : undefined;
    return host ? [host] : [];
  }
  return [];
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
