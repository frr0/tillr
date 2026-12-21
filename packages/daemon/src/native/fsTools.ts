import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolSpec } from './modelProvider.js';

export interface ToolResult {
  output: string;
  isError: boolean;
}

export const MAX_READ_BYTES = 256 * 1024;
export const DEFAULT_READ_LINES = 2000;
export const MAX_LINE_CHARS = 2000;
export const MAX_RESULTS = 200;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

const ok = (output: string): ToolResult => ({ output, isError: false });
const fail = (output: string): ToolResult => ({ output, isError: true });

export function resolveToolPath(workspace: string, p: string): string {
  return path.resolve(workspace, p);
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' ? v : undefined;
}

function num(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export const FS_TOOL_SPECS: ToolSpec[] = [
  {
    name: 'Read',
    description: 'Read a text file. Returns numbered lines. Use offset (1-based line) and limit for large files.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'Write',
    description: 'Create or overwrite a file with the given content. Parent directories are created.',
    parameters: {
      type: 'object',
      properties: { file_path: { type: 'string' }, content: { type: 'string' } },
      required: ['file_path', 'content'],
    },
  },
  {
    name: 'Edit',
    description:
      'Replace an exact string in a file. old_string must match exactly once unless replace_all is true.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
        replace_all: { type: 'boolean' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'Glob',
    description: 'Find files by glob pattern (e.g. "src/**/*.ts"), relative to path (default: workspace).',
    parameters: {
      type: 'object',
      properties: { pattern: { type: 'string' }, path: { type: 'string' } },
      required: ['pattern'],
    },
  },
  {
    name: 'Grep',
    description:
      'Search file contents with a JavaScript regular expression. Optional path, glob filter and case-insensitive flag "-i".',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
        glob: { type: 'string' },
        '-i': { type: 'boolean' },
      },
      required: ['pattern'],
    },
  },
];

async function readTool(workspace: string, args: Record<string, unknown>): Promise<ToolResult> {
  const fp = str(args, 'file_path');
  if (!fp) return fail('file_path is required');
  const abs = resolveToolPath(workspace, fp);
  const st = await fs.stat(abs);
  if (st.isDirectory()) return fail(`${abs} is a directory`);
  const fh = await fs.open(abs, 'r');
  let buf: Buffer;
  let n: number;
  try {
    buf = Buffer.alloc(Math.min(st.size, MAX_READ_BYTES));
    ({ bytesRead: n } = await fh.read(buf, 0, buf.length, 0));
  } finally {
    await fh.close();
  }
  if (buf.subarray(0, n).includes(0)) return fail(`${abs} looks like a binary file`);
  const truncatedBytes = st.size > MAX_READ_BYTES;
  const lines = buf.subarray(0, n).toString('utf8').split('\n');
  const offset = Math.max(1, Math.floor(num(args, 'offset') ?? 1));
  const limit = Math.max(1, Math.floor(num(args, 'limit') ?? DEFAULT_READ_LINES));
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  const body = slice
    .map((l, i) => `${offset + i}\t${l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}…` : l}`)
    .join('\n');
  const notes: string[] = [];
  if (truncatedBytes) notes.push(`file truncated to the first ${MAX_READ_BYTES} bytes of ${st.size}`);
  if (offset - 1 + limit < lines.length) notes.push(`more lines follow; continue with offset=${offset + limit}`);
  return ok(notes.length ? `${body}\n[${notes.join('; ')}]` : body);
}

async function writeTool(workspace: string, args: Record<string, unknown>): Promise<ToolResult> {
  const fp = str(args, 'file_path');
  const content = str(args, 'content');
  if (!fp || content === undefined) return fail('file_path and content are required');
  const abs = resolveToolPath(workspace, fp);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
  return ok(`Wrote ${Buffer.byteLength(content)} bytes to ${abs}`);
}

async function editTool(workspace: string, args: Record<string, unknown>): Promise<ToolResult> {
  const fp = str(args, 'file_path');
  const oldS = str(args, 'old_string');
  const newS = str(args, 'new_string');
  if (!fp || oldS === undefined || newS === undefined) {
    return fail('file_path, old_string and new_string are required');
  }
  if (oldS === '') return fail('old_string must not be empty');
  if (oldS === newS) return fail('old_string and new_string are identical');
  const abs = resolveToolPath(workspace, fp);
  const text = await fs.readFile(abs, 'utf8');
  const count = text.split(oldS).length - 1;
  if (count === 0) return fail('old_string not found in file');
  const all = args.replace_all === true;
  if (count > 1 && !all) {
    return fail(`old_string matches ${count} times; add context to make it unique or set replace_all`);
  }
  const next = all ? text.split(oldS).join(newS) : text.replace(oldS, () => newS);
  await fs.writeFile(abs, next, 'utf8');
  return ok(`Edited ${abs} (${all ? count : 1} replacement${all && count > 1 ? 's' : ''})`);
}

async function* walk(root: string, signal: AbortSignal): AsyncGenerator<string> {
  const stack = [root];
  while (stack.length > 0) {
    if (signal.aborted) return;
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const dirs: string[] = [];
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) dirs.push(full);
      } else if (e.isFile()) {
        yield full;
      }
    }
    for (const d of dirs.reverse()) stack.push(d);
  }
}

function matchesGlob(rel: string, pattern: string): boolean {
  const posix = rel.split(path.sep).join('/');
  try {
    return path.posix.matchesGlob(posix, pattern) || (!pattern.includes('/') && path.posix.matchesGlob(path.posix.basename(posix), pattern));
  } catch {
    return false;
  }
}

async function globTool(workspace: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  const pattern = str(args, 'pattern');
  if (!pattern) return fail('pattern is required');
  const root = resolveToolPath(workspace, str(args, 'path') ?? '.');
  const found: string[] = [];
  for await (const f of walk(root, signal)) {
    if (matchesGlob(path.relative(root, f), pattern)) {
      found.push(f);
      if (found.length >= MAX_RESULTS) break;
    }
  }
  if (found.length === 0) return ok('No files matched.');
  return ok(found.join('\n') + (found.length >= MAX_RESULTS ? `\n[truncated at ${MAX_RESULTS} results]` : ''));
}

async function grepTool(workspace: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  const pattern = str(args, 'pattern');
  if (!pattern) return fail('pattern is required');
  let re: RegExp;
  try {
    re = new RegExp(pattern, args['-i'] === true ? 'i' : '');
  } catch (err) {
    return fail(`invalid regular expression: ${(err as Error).message}`);
  }
  const root = resolveToolPath(workspace, str(args, 'path') ?? '.');
  const fileGlob = str(args, 'glob');
  const st = await fs.stat(root);
  const files = st.isDirectory() ? walk(root, signal) : (async function* () { yield root; })();
  const hits: string[] = [];
  outer: for await (const f of files) {
    if (fileGlob && !matchesGlob(path.relative(st.isDirectory() ? root : path.dirname(root), f), fileGlob)) continue;
    let text: string;
    try {
      const s = await fs.stat(f);
      if (s.size > MAX_GREP_FILE_BYTES) continue;
      const b = await fs.readFile(f);
      if (b.includes(0)) continue;
      text = b.toString('utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i]!)) {
        const l = lines[i]!;
        hits.push(`${f}:${i + 1}:${l.length > 300 ? `${l.slice(0, 300)}…` : l}`);
        if (hits.length >= MAX_RESULTS) break outer;
      }
    }
  }
  if (hits.length === 0) return ok('No matches.');
  return ok(hits.join('\n') + (hits.length >= MAX_RESULTS ? `\n[truncated at ${MAX_RESULTS} matches]` : ''));
}

export const FS_TOOL_NAMES = new Set(FS_TOOL_SPECS.map((s) => s.name));

/** Runs one file tool against `workspace`. Never throws; I/O errors become tool errors. */
export async function runFsTool(
  workspace: string,
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolResult> {
  try {
    switch (name) {
      case 'Read':
        return await readTool(workspace, args);
      case 'Write':
        return await writeTool(workspace, args);
      case 'Edit':
        return await editTool(workspace, args);
      case 'Glob':
        return await globTool(workspace, args, signal);
      case 'Grep':
        return await grepTool(workspace, args, signal);
      default:
        return fail(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return fail((err as Error).message);
  }
}
