import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  claudeModelOverride,
  createDefaultModelFetchers,
  ModelService,
  ModelsUnavailableError,
  opencodeDefaultInfo,
  parseAgyModels,
  parseClaudeModels,
  parseOpencodeModels,
} from '../src/models.js';

describe('model list parsing', () => {
  it('merges agy effort variants into one model and skips progress output', () => {
    const out = [
      'Fetching available models...',
      'gemini-helium-high\tGemini Helium (High)',
      'gemini-helium-xhigh\tGemini Helium (XHigh)',
      'gemini-helium-low\tGemini Helium (Low)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'gemini-pro-orchestrator\tOrchestrator (Carbon)',
      'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
    ].join('\n');
    expect(parseAgyModels(out)).toEqual([
      {
        value: 'gemini-helium',
        label: 'Gemini Helium',
        group: 'Gemini',
        efforts: ['low', 'high', 'xhigh'],
      },
      { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', group: 'Gemini', efforts: [] },
      { value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', group: 'Gemini', efforts: [] },
      { value: 'claude-opus-5-5', label: 'Claude Opus 5.5', group: 'Claude', efforts: ['low'] },
    ]);
  });

  it('reads models and plan from the claude initialize response only', () => {
    expect(parseClaudeModels('not json')).toBeNull();
    expect(parseClaudeModels('{"type":"system","subtype":"init"}')).toBeNull();
    const line = JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        response: {
          models: [
            { value: 'haiku', displayName: 'Haiku 5.5', description: 'Fastest' },
            { value: 'claude-opus-5', displayName: 'Opus 5', overflow: true },
          ],
          account: { subscriptionType: 'Claude Pro' },
        },
      },
    });
    expect(parseClaudeModels(line)).toEqual({
      plan: 'Claude Pro',
      defaultModel: { description: 'Chosen by the Claude CLI settings' },
      models: [
        { value: 'haiku', label: 'Haiku 5.5', description: 'Fastest', group: 'Current models' },
        { value: 'claude-opus-5', label: 'Opus 5', group: 'Older models' },
      ],
    });
  });
});

describe('default model', () => {
  const claudeLine = JSON.stringify({
    type: 'control_response',
    response: {
      response: {
        models: [
          { value: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-opus-5-6' },
          { value: 'opus', displayName: 'Opus 5.6', resolvedModel: 'claude-opus-5-6' },
          { value: 'haiku', displayName: 'Haiku 5.5', resolvedModel: 'claude-haiku-5-5' },
        ],
      },
    },
  });

  it('describes the claude default entry and marks it as equivalent', () => {
    const parsed = parseClaudeModels(claudeLine)!;
    expect(parsed.defaultModel).toEqual({ description: 'Currently Opus 5.6', equivalentValue: 'default' });
    expect(parsed.models.map((m) => m.value)).toContain('default');
  });

  it('falls back to the raw claude id when no other entry resolves to it', () => {
    const line = JSON.stringify({
      type: 'control_response',
      response: { response: { models: [{ value: 'default', resolvedModel: 'claude-x' }] } },
    });
    expect(parseClaudeModels(line)!.defaultModel?.description).toBe('Currently claude-x');
  });

  it('follows the user override and drops the equivalence', () => {
    expect(parseClaudeModels(claudeLine, 'haiku')!.defaultModel).toEqual({ description: 'Currently Haiku 5.5' });
    expect(parseClaudeModels(claudeLine, 'claude-haiku-5-5')!.defaultModel).toEqual({
      description: 'Currently Haiku 5.5',
    });
    expect(parseClaudeModels(claudeLine, 'my-model')!.defaultModel).toEqual({ description: 'Currently my-model' });
  });

  it('reads the override from the environment and settings.json', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tillr-models-'));
    try {
      expect(claudeModelOverride({}, home)).toBeUndefined();
      expect(claudeModelOverride({ ANTHROPIC_MODEL: 'sonnet' }, home)).toBe('sonnet');
      mkdirSync(path.join(home, '.claude'));
      writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));
      expect(claudeModelOverride({}, home)).toBe('opus');
      expect(claudeModelOverride({ ANTHROPIC_MODEL: 'sonnet' }, home)).toBe('sonnet');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('labels the opencode default and Copilot Auto', () => {
    const models = parseOpencodeModels('opencode/big-pickle\ngithub-copilot/auto');
    expect(models[1].label).toBe('Auto (GitHub Copilot)');
    expect(opencodeDefaultInfo([models[0]]).description).toBe(`Currently ${models[0].label}`);
  });

  it('describes codex and the native configured model', async () => {
    const fetchers = createDefaultModelFetchers(undefined, async () => ['m'], () => 'qwen3');
    expect((await fetchers.codex()).defaultModel?.description).toBe('Chosen by the Codex CLI settings');
    expect((await fetchers.native()).defaultModel).toEqual({ description: 'Currently qwen3' });
    const unknown = createDefaultModelFetchers(undefined, async () => ['m']);
    expect((await unknown.native()).defaultModel).toBeUndefined();
  });
});

describe('ModelService', () => {
  it('caches lists per agent and retries after a failure', async () => {
    const claude = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ agent: 'claude', models: [{ value: 'haiku', label: 'Haiku', group: 'x' }] });
    const agy = vi.fn().mockResolvedValue({ agent: 'agy', models: [] });
    const service = new ModelService({ claude, agy });

    await expect(service.getModels('claude')).rejects.toThrow(ModelsUnavailableError);
    expect(await service.isAvailable('claude', 'haiku')).toBe(true);
    expect(await service.isAvailable('claude', 'gemini-4')).toBe(false);
    expect(claude).toHaveBeenCalledTimes(2);
    await expect(service.getModels('agy')).rejects.toThrow(/empty model list/);
  });
});
