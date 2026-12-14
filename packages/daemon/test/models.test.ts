import { describe, it, expect, vi } from 'vitest';
import { ModelService, ModelsUnavailableError, parseAgyModels, parseClaudeModels } from '../src/models.js';

describe('model list parsing', () => {
  it('parses agy models and skips progress output', () => {
    const out =
      'Fetching available models...\ngemini-4-carbon-low\tGemini 4 Carbon (Low)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n';
    expect(parseAgyModels(out)).toEqual([
      { value: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)', group: 'Gemini' },
      { value: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)', group: 'Claude' },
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
      models: [
        { value: 'haiku', label: 'Haiku 5.5', description: 'Fastest', group: 'Current models' },
        { value: 'claude-opus-5', label: 'Opus 5', group: 'Older models' },
      ],
    });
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
