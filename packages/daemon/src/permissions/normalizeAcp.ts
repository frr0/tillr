import type { NormalizedCall } from './normalize.js';
import { normalizeClaudeCall } from './normalize.js';

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Translate ACP's generic permission request into the equivalent policy-engine tool call. */
export function normalizeAcpCall(toolCall: unknown, cwd: string, home: string): NormalizedCall {
  const data = asRecord(toolCall);
  const rawInput = asRecord(data.rawInput);
  const kind = stringValue(data.kind);
  const locations = Array.isArray(data.locations) ? data.locations : [];
  const paths = locations
    .map((location) => stringValue(asRecord(location).path))
    .filter((value): value is string => value !== undefined);

  if (kind === 'execute') {
    return normalizeClaudeCall('Bash', { command: rawInput.command }, cwd, home);
  }
  if (kind === 'fetch') {
    return normalizeClaudeCall('WebFetch', { url: rawInput.url }, cwd, home);
  }

  const toolName = kind === 'read' ? 'Read'
    : kind === 'search' ? 'Grep'
      : ['edit', 'delete', 'move'].includes(kind ?? '') ? 'Write'
        : `ACP:${kind ?? 'unknown'}`;
  const rawPath = stringValue(rawInput.file_path) ?? stringValue(rawInput.path);
  if (rawPath) paths.push(rawPath);
  if (toolName.startsWith('ACP:')) {
    // Unknown kinds keep their own tool name but still expose paths so path denies can match.
    const base = normalizeClaudeCall(toolName, {}, cwd, home);
    const resolved = paths.flatMap((filePath) =>
      normalizeClaudeCall('Read', { file_path: filePath }, cwd, home).paths);
    return { ...base, paths: [...new Set(resolved)] };
  }
  const normalized = paths.map((filePath) => normalizeClaudeCall(
    toolName,
    { file_path: filePath },
    cwd,
    home,
  ));
  if (normalized.length === 0) return normalizeClaudeCall(toolName, {}, cwd, home);

  return {
    ...normalized[0],
    paths: [...new Set(normalized.flatMap((call) => call.paths))],
  };
}
