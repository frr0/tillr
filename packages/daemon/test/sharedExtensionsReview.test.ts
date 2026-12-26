import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDisabledRules,
  buildOpencodeRules,
  buildPolicyRules,
  effectivePolicy,
  prepareOpencodeSession,
  type PrepareSessionInput,
} from '../src/adapters/opencodePermissions.js';
import { listSharedExtensionItems } from '../src/sharedExtensions.js';
import type { ManagedMcpConfig } from '../src/managedMcp.js';

type Rule = ReturnType<typeof buildOpencodeRules>[number];

const tmp: string[] = [];
function makeDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-review-')));
  tmp.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Last matching rule wins; no match leaves the agent default, which a session deny is stricter than. */
function effect(rules: Rule[], action: string): number {
  let out = 0;
  for (const r of rules) {
    const re = new RegExp(`^${r.action.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
    if (re.test(action) && r.resource === '*') out = { allow: 1, ask: 2, deny: 3 }[r.effect as 'allow'];
  }
  return out;
}

describe('opencode disable rules never widen', () => {
  const names = ['foo', 'foo_bar', 'foo_bar_baz'];
  const policy = (permissionMode?: string, rules: unknown[] = []) =>
    buildPolicyRules(effectivePolicy({ preset: 'standard', rules } as never, permissionMode), { workspace: '/w', home: '/h' });
  const cases: Array<[string, Rule[]]> = [
    ['nothing else', []],
    ['excluded per chat', buildOpencodeRules({ enabledMcps: ['foo'], serverNames: names })],
    ['denied by policy', policy(undefined, [{ effect: 'deny', tool: 'mcp__foo_bar__*' }])],
    ['one tool denied', [{ action: '*', resource: '*', effect: 'allow' }, { action: 'foo_bar_write', resource: '*', effect: 'deny' }]],
    ['ask', [{ action: '*', resource: '*', effect: 'allow' }, { action: 'foo_bar_*', resource: '*', effect: 'ask' }]],
    ['partial ask', [{ action: '*', resource: '*', effect: 'allow' }, { action: '*_write', resource: '*', effect: 'ask' }]],
    ['plan mode', policy('plan', [{ effect: 'allow', tool: 'mcp__foo__*' }])],
  ];
  const tools = ['foo_write', 'foo_bar_write', 'foo_bar_read', 'foo_bar_baz_write'];

  it.each(cases)('%s', (_label, base) => {
    for (const disabledMcps of [['foo'], ['foo', 'foo_bar_baz']]) {
      const next = [...base, ...buildDisabledRules({ disabledMcps }, names, base)];
      for (const tool of tools) expect(effect(next, tool), tool).toBeGreaterThanOrEqual(effect(base, tool));
      expect(effect(next, 'foo_write')).toBe(3);
      if (disabledMcps.length === 2) expect(effect(next, 'foo_bar_baz_write')).toBe(3);
    }
  });

  it('gives an overlapping server exactly the rules it already had', () => {
    const base: Rule[] = [{ action: '*', resource: '*', effect: 'allow' }];
    const next = [...base, ...buildDisabledRules({ disabledMcps: ['foo'] }, names, base)];
    expect(effect(next, 'foo_bar_read')).toBe(1);
  });
});

describe('opencode resume, disable, re-enable', () => {
  it.skipIf(process.platform === 'win32')('removes its deny rules again and keeps the user ones', async () => {
    const dir = makeDir();
    const file = path.join(dir, 'session.json');
    const user = { action: 'skill', resource: 'one', effect: 'deny' };
    const other = { action: 'edit', resource: '*', effect: 'ask' };
    fs.writeFileSync(file, JSON.stringify({ id: 'ses_1', permissions: [user, other] }));
    const bin = path.join(dir, 'opencode');
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
const fs = require('fs');
const [, , , method, p] = process.argv;
const file = ${JSON.stringify(file)};
const session = JSON.parse(fs.readFileSync(file, 'utf8'));
if (method === 'PATCH') {
  const body = JSON.parse(process.argv[process.argv.indexOf('-d') + 1]);
  fs.writeFileSync(file, JSON.stringify({ ...session, ...body }));
}
console.log(JSON.stringify({ data: p.startsWith('/api/mcp') ? [] : session }));
`,
      { mode: 0o755 },
    );
    const run = (extra: Partial<PrepareSessionInput>) =>
      prepareOpencodeSession({ binary: bin, cwd: dir, sessionId: 'ses_1', ...extra });
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));

    await run({ disabledSkills: ['one', 'two'] });
    expect(read().permissions).toContainEqual({ action: 'skill', resource: 'two', effect: 'deny' });
    await run({});
    expect(read().permissions).toEqual([user, other]);
  });
});

describe('shared list', () => {
  let home: string;
  const skill = (name: string) => {
    const dir = path.join(home, '.agents', 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\n---\n`);
  };
  beforeEach(() => {
    home = makeDir();
  });

  it('explains an engine override that disagrees with the common switch', () => {
    const on = { type: 'stdio' as const, command: 'x' };
    const off = { ...on, enabled: false };
    const config: ManagedMcpConfig = {
      common: { a: on, b: off },
      engines: { codex: { a: off, b: on }, kimi: { a: off } },
    };
    fs.mkdirSync(path.join(home, '.kimi-code'));
    fs.writeFileSync(path.join(home, '.kimi-code', 'mcp.json'), '{"mcpServers":{"a":{}}}');
    const [a, b] = listSharedExtensionItems(config, [], home);
    for (const state of [a!.engines.codex, a!.engines.kimi, b!.engines.codex]) {
      expect(state.reason).toContain('engine override');
    }
  });

  it('reads each skill folder once per request', () => {
    skill('one');
    skill('two');
    const spy = vi.spyOn(fs, 'readdirSync');
    listSharedExtensionItems(undefined, [], home);
    const reads = (dir: string) => spy.mock.calls.filter(([p]) => p === path.join(home, dir)).length;
    expect(reads('.agents/skills')).toBe(1);
    expect(reads('.codex/skills')).toBe(1);
    expect(reads('.claude/skills')).toBeLessThanOrEqual(3);
  });
});
