import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ModelsResponse } from '@tillr/shared';
import type { TillrClient } from '../src/api/client';
import { ChatSettingsBar } from '../src/components/ChatSettingsBar';

const models: ModelsResponse = {
  agent: 'claude',
  models: [
    { value: 'default', label: 'Recommended', group: 'Current models' },
    { value: 'opus', label: 'Opus 5.6', group: 'Current models' },
  ],
  defaultModel: { description: 'Currently Opus 5.6', equivalentValue: 'default' },
};

async function openPicker(response: ModelsResponse, initialModel?: string) {
  const client = {
    listModels: vi.fn().mockResolvedValue(response),
    getExtensions: vi.fn().mockResolvedValue({ agent: 'claude', mcps: [], plugins: [], skills: [] }),
  } as unknown as TillrClient;
  render(
    <ChatSettingsBar
      client={client}
      sessionId="s1"
      agent="claude"
      initialModel={initialModel}
      initialChrome={false}
      disabled={false}
      onError={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /^model:/i }));
  await screen.findByRole('button', { name: /^opus 5\.6/i });
}

describe('default model option', () => {
  it('shows the description and hides the equivalent entry', async () => {
    await openPicker(models);
    expect(screen.getByRole('button', { name: /^default/i })).toHaveTextContent('Currently Opus 5.6');
    expect(screen.queryByText('Recommended')).not.toBeInTheDocument();
  });

  it('lists the equivalent entry while it is selected', async () => {
    await openPicker(models, 'default');
    expect(screen.getByRole('button', { name: /^recommended/i })).toBeInTheDocument();
  });

  it('falls back when the daemon sends no defaultModel', async () => {
    await openPicker({ agent: 'claude', models: models.models });
    expect(screen.getByRole('button', { name: /^default/i })).toHaveTextContent('Chosen by the agent');
    expect(screen.getByText('Recommended')).toBeInTheDocument();
  });
});
