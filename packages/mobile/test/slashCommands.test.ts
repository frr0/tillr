import { describe, it, expect } from 'vitest';
import registry from '../../shared/src/commands.json';
import {
  QUICK_COMMANDS,
  TILLR_ACTIONS,
  TILLR_COMMANDS,
  filterSlashCommands,
  slashQuery,
  type TillrAction,
} from '../src/slashCommands';

const ALL: TillrAction[] = TILLR_COMMANDS.map((c) => c.name);

describe('slashQuery', () => {
  it('returns the text after / only for a bare slash token', () => {
    expect(slashQuery('/')).toBe('');
    expect(slashQuery('/mod')).toBe('mod');
    expect(slashQuery('/model gpt')).toBeNull();
    expect(slashQuery('hello /model')).toBeNull();
    expect(slashQuery('')).toBeNull();
  });
});

describe('filterSlashCommands', () => {
  const labels = (agent: Parameters<typeof filterSlashCommands>[0], q: string, av = ALL) =>
    filterSlashCommands(agent, q, av).map((e) => e.label);

  it('lists tillr commands first (no /quit) then agent commands', () => {
    const out = labels('claude', '');
    expect(out.slice(0, ALL.length)).toEqual(ALL.map((a) => `/${a}`));
    expect(out).not.toContain('/quit');
    expect(out).toContain('/cost');
  });

  it('filters by prefix before substring before subsequence', () => {
    expect(labels('claude', 'new')).toEqual(['/new', '/new-in']);
    expect(labels('claude', 'MOD')).toEqual(['/model']);
    expect(labels('claude', 'zzz')).toEqual([]);
  });

  it('only offers the tillr actions available on the current screen', () => {
    expect(labels('agy', 'c', ['copy', 'chats'])).toContain('/copy');
    expect(labels('agy', 'model', ['copy'])).not.toContain('/model');
  });

  it('keeps per-agent lists with send vs insert semantics and drops tillr duplicates', () => {
    const claude = filterSlashCommands('claude', 'cost', ALL);
    expect(claude[0]).toMatchObject({ kind: 'agent', command: '/cost', mode: 'send' });
    expect(labels('agy', 'cost')).toEqual([]);
    expect(filterSlashCommands('agy', 'boost', ALL)[0]).toMatchObject({ mode: 'insert', command: '/boost ' });
    // /compact clashes with nothing, /model is tillr-only
    expect(QUICK_COMMANDS.claude.some((c) => c.id === 'model')).toBe(false);
  });

  it('has no agent commands for opencode, codex or native', () => {
    for (const agent of ['opencode', 'codex', 'native'] as const) {
      expect(filterSlashCommands(agent, '', ALL).every((e) => e.kind === 'helm')).toBe(true);
    }
  });
});

describe('shared command registry parity', () => {
  it('mobile handles exactly the registry commands exposed to mobile', () => {
    const names = registry.filter((c) => c.clients.includes('mobile')).map((c) => c.name);
    expect([...TILLR_ACTIONS].sort()).toEqual([...names].sort());
    expect(ALL).toEqual(names);
  });
});

describe('/help', () => {
  it('is offered when available and listed in the registry', () => {
    expect(filterSlashCommands('claude', 'help', ALL).map((e) => e.label)).toEqual(['/help']);
    expect(filterSlashCommands('claude', 'help', ['new'])).toEqual([]);
  });
});
