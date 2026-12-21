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

export function normalizeClaudeCall(
  toolName: string,
  input: unknown,
  cwd: string,
  home: string,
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
  const segments = commands.map((command) => ({ command, hosts: extractHosts([command]) }));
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
