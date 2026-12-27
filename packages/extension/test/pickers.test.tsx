import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { TillrClient } from '@tillr/shared/client';
import type { ModelsResponse } from '@tillr/shared';
import { Pickers } from '../src/components/Pickers';

function renderPickers(response: ModelsResponse, model?: string) {
  const client = {
    health: vi.fn().mockResolvedValue({ generalDir: '/general' }),
    listProjects: vi.fn().mockResolvedValue([]),
    listModels: vi.fn().mockResolvedValue(response),
  } as unknown as TillrClient;
  render(<Pickers client={client} online choice={{ agent: 'claude', cwd: '/general', model }} onChange={() => {}} />);
}

const models: ModelsResponse = {
  agent: 'claude',
  models: [
    { value: 'default', label: 'Recommended', group: 'g' },
    { value: 'opus', label: 'Opus 5.6', group: 'g' },
  ],
  defaultModel: { description: 'Currently Opus 5.6', equivalentValue: 'default' },
};

afterEach(cleanup);

describe('model picker', () => {
  it('describes Default and hides the equivalent entry', async () => {
    renderPickers(models);
    expect(await screen.findByRole('option', { name: 'Default — Currently Opus 5.6' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Recommended' })).toBeNull();
  });

  it('keeps the equivalent entry while selected', async () => {
    renderPickers(models, 'default');
    expect(await screen.findByRole('option', { name: 'Recommended' })).toBeTruthy();
  });

  it('falls back when the daemon sends no defaultModel', async () => {
    renderPickers({ agent: 'claude', models: models.models });
    expect(await screen.findByRole('option', { name: 'Recommended' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Default — Chosen by the agent' })).toBeTruthy();
  });
});
