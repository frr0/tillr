import { describe, expect, it } from 'vitest';
import type { PermissionPolicy, PermissionRule } from '@shellgui/shared';
import {
  evaluate,
  normalizeClaudeCall,
  presetFor,
  SessionGrants,
} from '../src/permissions/index.js';

const cwd = '/workspace/project';
const home = '/home/tester';
const ctx = { workspace: cwd, home };

function call(tool: string, input: unknown) {
  return normalizeClaudeCall(tool, input, cwd, home);
}

function evaluateCall(
  policy: PermissionPolicy,
  tool: string,
  input: unknown,
  grants = new SessionGrants(),
) {
  return evaluate(policy, call(tool, input), ctx, grants);
}

describe('permission presets', () => {
  it.each([
    ['standard', 'read', 'allow'],
    ['standard', 'write-inside', 'allow'],
    ['standard', 'write-outside', 'ask'],
    ['standard', 'exec', 'ask'],
    ['standard', 'network', 'ask'],
    ['standard', 'mcp', 'ask'],
    ['standard', 'other', 'ask'],
    ['strict', 'read', 'allow'],
    ['strict', 'write-inside', 'ask'],
    ['strict', 'write-outside', 'ask'],
    ['strict', 'exec', 'ask'],
    ['strict', 'network', 'ask'],
    ['strict', 'mcp', 'ask'],
    ['strict', 'other', 'ask'],
    ['bypass', 'read', 'allow'],
    ['bypass', 'write-inside', 'allow'],
    ['bypass', 'write-outside', 'allow'],
    ['bypass', 'exec', 'allow'],
    ['bypass', 'network', 'allow'],
    ['bypass', 'mcp', 'allow'],
    ['bypass', 'other', 'allow'],
  ] as const)('%s preset gives %s calls %s', (preset, kind, expected) => {
    const inputs: Record<string, [string, unknown]> = {
      read: ['Read', { file_path: `${cwd}/src/index.ts` }],
      'write-inside': ['Write', { file_path: `${cwd}/src/index.ts`, content: 'x' }],
      'write-outside': ['Write', { file_path: '/tmp/outside.txt', content: 'x' }],
      exec: ['Bash', { command: 'echo hello' }],
      network: ['WebFetch', { url: 'https://example.com' }],
      mcp: ['mcp__other__search', { query: 'x' }],
      other: ['UnknownTool', {}],
    };
    const [tool, input] = inputs[kind];
    expect(evaluateCall({ preset }, tool, input).effect).toBe(expected);
  });

  it.each(['standard', 'strict', 'bypass'] as const)(
    '%s denies secret paths even for reads',
    (preset) => {
      for (const secret of [
        `${cwd}/.env.local`,
        `${home}/.ssh/id_ed25519`,
        `${home}/.aws/credentials`,
        `${home}/.gnupg/private-keys-v1.d/key`,
        `${cwd}/cert.pem`,
        `${home}/.ssh/id_test`,
      ]) {
        expect(evaluateCall({ preset }, 'Read', { file_path: secret }).effect).toBe('deny');
      }
    },
  );

  it('uses the standard preset by default and exposes preset definitions', () => {
    expect(presetFor('standard').defaultEffect).toBe('ask');
    expect(presetFor('strict').defaultEffect).toBe('ask');
    expect(presetFor('bypass').defaultEffect).toBe('allow');
    expect(presetFor('standard').rules.length).toBeGreaterThan(0);
  });
});

describe('Claude call normalization', () => {
  it('splits shell operators while preserving quoted operators', () => {
    const normalized = call('Bash', { command: `ls && rm -rf /; echo 'a|b'\nprintf "x; y"` });
    expect(normalized.kind).toBe('exec');
    expect(normalized.commands).toEqual(['ls', 'rm -rf /', "echo 'a|b'", 'printf "x; y"']);
  });

  it('extracts command URLs and web tool hosts', () => {
    expect(call('Bash', { command: 'curl https://api.example.com/v1 && curl https://host.example/path' }).hosts)
      .toEqual(['api.example.com', 'host.example']);
    expect(call('WebFetch', { url: 'https://docs.example.com/page' }).hosts).toEqual([
      'docs.example.com',
    ]);
    expect(call('WebSearch', { query: 'docs' }).hosts).toEqual(['*']);
  });

  it('resolves relative and home paths without filesystem access', () => {
    expect(call('Read', { file_path: '../shared/file.ts' }).paths).toEqual([
      '/workspace/shared/file.ts',
    ]);
    expect(call('Read', { file_path: '~/notes.txt' }).paths).toEqual([
      '/home/tester/notes.txt',
    ]);
    expect(call('MultiEdit', { edits: [{ file_path: 'a.ts' }, { file_path: '~/b.ts' }] }).paths)
      .toEqual(['/workspace/project/a.ts', '/home/tester/b.ts']);
  });
});

describe('permission evaluation', () => {
  it('uses the most restrictive matching rule and matches all set fields', () => {
    const rules: PermissionRule[] = [
      { effect: 'allow', tool: 'Bash' },
      { effect: 'ask', tool: 'Bash', command: 'git push*' },
      { effect: 'deny', tool: 'Bash', command: 'git push --force*' },
    ];
    expect(evaluateCall({ preset: 'bypass', rules }, 'Bash', { command: 'git push origin main' }).effect)
      .toBe('ask');
    expect(evaluateCall({ preset: 'bypass', rules }, 'Bash', { command: 'git push --force origin main' }).effect)
      .toBe('deny');
    expect(evaluateCall({ preset: 'bypass', rules }, 'Bash', { command: 'echo ok' }).effect)
      .toBe('allow');
  });

  it('takes the most restrictive result across multiple paths and commands', () => {
    const pathRule: PermissionPolicy = {
      preset: 'bypass',
      rules: [{ effect: 'deny', path: '${workspace}/private/**' }],
    };
    expect(
      evaluateCall(pathRule, 'MultiEdit', {
        edits: [{ file_path: `${cwd}/src/a.ts` }, { file_path: `${cwd}/private/key.ts` }],
      }).effect,
    ).toBe('deny');
    const commandPolicy: PermissionPolicy = {
      preset: 'bypass',
      rules: [{ effect: 'deny', command: 'rm -rf*' }],
    };
    expect(evaluateCall(commandPolicy, 'Bash', { command: 'ls && rm -rf /' }).effect).toBe('deny');
  });

  it('asks for standard shell command substitution and matches network host globs', () => {
    expect(evaluateCall({ preset: 'standard' }, 'Bash', { command: 'echo $(whoami)' }).effect).toBe('ask');
    const networkPolicy: PermissionPolicy = {
      preset: 'bypass',
      rules: [{ effect: 'deny', network: '*.example.com' }],
    };
    expect(
      evaluateCall(networkPolicy, 'WebFetch', { url: 'https://api.example.com/data' }).effect,
    ).toBe('deny');
  });

  it('asks for writes to sibling directories outside the workspace', () => {
    expect(
      evaluateCall(
        { preset: 'standard' },
        'Write',
        { file_path: '/workspace/project-other/file.txt', content: 'x' },
      ).effect,
    ).toBe('ask');
  });

  it('returns a stable key for allow_session and allows after a session grant', () => {
    const grants = new SessionGrants();
    const policy: PermissionPolicy = {
      preset: 'standard',
      rules: [{ effect: 'allow_session', tool: 'Bash', command: 'npm test*' }],
    };
    const normalized = call('Bash', { command: 'npm test -- --run' });
    const decision = evaluate(policy, normalized, { ...ctx, sessionId: 'session-1' }, grants);
    expect(decision).toEqual({
      effect: 'ask',
      reason: expect.any(String),
      sessionGrantKey: 'Bash:npm test -- --run',
    });
    grants.add('session-1', decision.sessionGrantKey!);
    expect(evaluate(policy, normalized, { ...ctx, sessionId: 'session-1' }, grants).effect).toBe('allow');
    expect(grants.has('session-1', decision.sessionGrantKey!)).toBe(true);
    grants.clear('session-1');
    expect(grants.has('session-1', decision.sessionGrantKey!)).toBe(false);
  });

  it('always allows helm MCP tools and lets user rules override preset defaults', () => {
    expect(evaluateCall({ preset: 'strict' }, 'mcp__helm__approve', {}).effect).toBe('allow');
    expect(
      evaluateCall(
        { preset: 'strict', rules: [{ effect: 'allow', tool: 'Bash' }] },
        'Bash',
        { command: 'echo ok' },
      ).effect,
    ).toBe('allow');
  });
});
