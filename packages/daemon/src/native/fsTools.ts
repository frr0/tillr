import { constants as fsc } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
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

/**
 * Canonical path: symlinks resolved on the target, or on the longest existing ancestor for paths that
 * do not exist yet. Authorize and operate on this value so a link cannot smuggle a call past the policy.
 */
export async function realToolPath(workspace: string, p: string): Promise<string> {
  const abs = resolveToolPath(workspace, p);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return path.join(await fs.realpath(cur), ...rest.reverse());
    } catch (err) {
      const parent = path.dirname(cur);
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === cur) throw err;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

const O_NOFOLLOW = fsc.O_NOFOLLOW ?? 0;
const MAX_SCAN_BYTES = 64 * 1024 * 1024;

/** Returns true when policy denies the entry (non-interactive; never prompts). */
export type DenyFilter = (absPath: string, isDir: boolean) => boolean;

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
  const offset = Math.max(1, Math.floor(num(args, 'offset') ?? 1));
  const limit = Math.max(1, Math.floor(num(args, 'limit') ?? DEFAULT_READ_LINES));
  const end = offset + limit; // exclusive line number
  const fh = await fs.open(abs, fsc.O_RDONLY | O_NOFOLLOW);
  const out: string[] = [];
  let outBytes = 0;
  let more = false;
  let nextLine = offset;
  try {
    const st = await fh.stat();
    if (st.isDirectory()) return fail(`${abs} is a directory`);
    const dec = new StringDecoder('utf8');
    const buf = Buffer.alloc(64 * 1024);
    let lineNo = 1;
    let cur = '';
    let scanned = 0;
    let first = true;
    // Lines are streamed; only lines in [offset, offset+limit) are kept, and returned bytes are capped.
    const takeLine = (text: string): boolean => {
      if (lineNo >= offset) {
        if (lineNo >= end || outBytes >= MAX_READ_BYTES) {
          more = true;
          return false;
        }
        const shown = text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text;
        out.push(`${lineNo}\t${shown}`);
        outBytes += shown.length + 8;
        nextLine = lineNo + 1;
      }
      lineNo++;
      return true;
    };
    let stop = false;
    while (!stop && scanned < MAX_SCAN_BYTES) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      scanned += bytesRead;
      if (first) {
        first = false;
        if (buf.subarray(0, bytesRead).includes(0)) return fail(`${abs} looks like a binary file`);
      }
      const parts = (cur + dec.write(buf.subarray(0, bytesRead))).split('\n');
      cur = parts.pop()!;
      for (const line of parts) {
        if (!takeLine(line)) {
          stop = true;
          break;
        }
      }
      if (!stop && cur.length > MAX_LINE_CHARS) cur = cur.slice(0, MAX_LINE_CHARS + 1); // bound memory on huge lines
    }
    if (!stop) {
      cur += dec.end();
      if (cur !== '' && !takeLine(cur)) stop = true;
      if (scanned >= MAX_SCAN_BYTES && !stop) more = true;
    }
  } finally {
    await fh.close();
  }
  const note = more ? `\n[more lines follow; continue with offset=${nextLine}]` : '';
  return ok(out.join('\n') + note);
}

async function writeNoFollow(abs: string, content: string): Promise<void> {
  const fh = await fs.open(abs, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_TRUNC | O_NOFOLLOW, 0o644);
  try {
    await fh.writeFile(content, 'utf8');
  } finally {
    await fh.close();
  }
}

async function readNoFollow(abs: string): Promise<string> {
  const fh = await fs.open(abs, fsc.O_RDONLY | O_NOFOLLOW);
  try {
    return await fh.readFile('utf8');
  } finally {
    await fh.close();
  }
}

async function writeTool(workspace: string, args: Record<string, unknown>): Promise<ToolResult> {
  const fp = str(args, 'file_path');
  const content = str(args, 'content');
  if (!fp || content === undefined) return fail('file_path and content are required');
  const abs = resolveToolPath(workspace, fp);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await writeNoFollow(abs, content);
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
  const text = await readNoFollow(abs);
  const count = text.split(oldS).length - 1;
  if (count === 0) return fail('old_string not found in file');
  const all = args.replace_all === true;
  if (count > 1 && !all) {
    return fail(`old_string matches ${count} times; add context to make it unique or set replace_all`);
  }
  const next = all ? text.split(oldS).join(newS) : text.replace(oldS, () => newS);
  await writeNoFollow(abs, next);
  return ok(`Edited ${abs} (${all ? count : 1} replacement${all && count > 1 ? 's' : ''})`);
}

interface WalkStats {
  skipped: number;
}

async function* walk(
  root: string,
  signal: AbortSignal,
  isDenied: DenyFilter | undefined,
  stats: WalkStats,
): AsyncGenerator<string> {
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
        if (SKIP_DIRS.has(e.name)) continue;
        if (isDenied?.(full, true)) stats.skipped++;
        else dirs.push(full);
      } else if (e.isFile()) {
        if (isDenied?.(full, false)) stats.skipped++;
        else yield full;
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

async function globTool(
  workspace: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  isDenied?: DenyFilter,
): Promise<ToolResult> {
  const pattern = str(args, 'pattern');
  if (!pattern) return fail('pattern is required');
  const root = resolveToolPath(workspace, str(args, 'path') ?? '.');
  const rst = await fs.stat(root);
  if (!rst.isDirectory()) return fail(`${root} is not a directory`);
  const stats: WalkStats = { skipped: 0 };
  const found: string[] = [];
  for await (const f of walk(root, signal, isDenied, stats)) {
    if (matchesGlob(path.relative(root, f), pattern)) {
      found.push(f);
      if (found.length >= MAX_RESULTS) break;
    }
  }
  const skipNote = stats.skipped > 0 ? `\n[${stats.skipped} entries skipped by permission policy]` : '';
  if (found.length === 0) return ok(`No files matched.${skipNote}`);
  return ok(found.join('\n') + (found.length >= MAX_RESULTS ? `\n[truncated at ${MAX_RESULTS} results]` : '') + skipNote);
}

async function grepTool(
  workspace: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  isDenied?: DenyFilter,
): Promise<ToolResult> {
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
  const stats: WalkStats = { skipped: 0 };
  const files = st.isDirectory() ? walk(root, signal, isDenied, stats) : (async function* () { yield root; })();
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
  const skipNote = stats.skipped > 0 ? `\n[${stats.skipped} entries skipped by permission policy]` : '';
  if (hits.length === 0) return ok(`No matches.${skipNote}`);
  return ok(hits.join('\n') + (hits.length >= MAX_RESULTS ? `\n[truncated at ${MAX_RESULTS} matches]` : '') + skipNote);
}

export const FS_TOOL_NAMES = new Set(FS_TOOL_SPECS.map((s) => s.name));

/** Runs one file tool against `workspace`. Never throws; I/O errors become tool errors. */
export async function runFsTool(
  workspace: string,
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  isDenied?: DenyFilter,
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
        return await globTool(workspace, args, signal, isDenied);
      case 'Grep':
        return await grepTool(workspace, args, signal, isDenied);
      default:
        return fail(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return fail((err as Error).message);
  }
}
