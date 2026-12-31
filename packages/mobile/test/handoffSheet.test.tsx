import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { DEFAULT_MODEL_TITLE } from '@tillr/shared';
import { HandoffSheet, type HandoffContextMode } from '../src/components/HandoffSheet';

const models = {
  models: [
    { value: 'chat-model', label: 'Chat Model' },
    { value: 'other-model', label: 'Other Model' },
  ],
  defaultModel: { description: 'Currently Opus' },
};

function renderSheet(mode: HandoffContextMode = 'summary', currentModel?: string) {
  render(
    <HandoffSheet
      open
      onClose={vi.fn()}
      initial={{ agent: 'claude', mode }}
      summaryAvailable
      quickAvailable
      onConfirm={vi.fn()}
      onListModels={vi.fn().mockResolvedValue(models)}
      currentAgent="claude"
      currentModel={currentModel}
    />,
  );
}

const control = (label: string) => screen.findByRole('button', { name: `Model: ${label}` });

describe('HandoffSheet model label', () => {
  it('names the chat model for a summary note with the current agent', async () => {
    renderSheet('summary', 'chat-model');
    expect(await control('Current chat model (Chat Model)')).toBeInTheDocument();
  });

  it('omits the name when the chat model is unknown', async () => {
    renderSheet('summary');
    expect(await control('Current chat model')).toBeInTheDocument();
  });

  it('falls back to the raw value for a model that is not listed', async () => {
    renderSheet('summary', 'legacy');
    expect(await control('Current chat model (legacy)')).toBeInTheDocument();
  });

  it('follows the context mode and the agent', async () => {
    renderSheet('summary', 'chat-model');
    await control('Current chat model (Chat Model)');
    fireEvent.click(screen.getByRole('radio', { name: 'Quick carry-over' }));
    expect(await control(DEFAULT_MODEL_TITLE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Summary note' }));
    expect(await control('Current chat model (Chat Model)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: /^Codex/ }));
    expect(await control(DEFAULT_MODEL_TITLE)).toBeInTheDocument();
  });

  it('labels the default row by what picking it does, even with a model selected', async () => {
    renderSheet('summary', 'chat-model');
    fireEvent.click(await control('Current chat model (Chat Model)'));
    fireEvent.click(await screen.findByRole('radio', { name: /Other Model/ }));
    fireEvent.click(await control('Other Model'));
    const row = screen.getByRole('radio', { name: 'Current chat model (Chat Model)' });
    expect(row).not.toBeChecked();
    expect(screen.queryByText('Currently Opus')).not.toBeInTheDocument();
    fireEvent.click(row);
    expect(await control('Current chat model (Chat Model)')).toBeInTheDocument();
  });

  it('keeps the launch default row for quick carry-over', async () => {
    renderSheet('quick', 'chat-model');
    fireEvent.click(await control(DEFAULT_MODEL_TITLE));
    expect(await screen.findByText('Currently Opus')).toBeInTheDocument();
    expect(screen.queryByText(/Current chat model/)).not.toBeInTheDocument();
  });

  const withTwin = {
    models: models.models,
    defaultModel: { description: 'Currently Chat Model', equivalentValue: 'chat-model' },
  };

  it('lists the launch default model only while the default row keeps the chat model', async () => {
    const onConfirm = vi.fn();
    render(
      <HandoffSheet
        open
        onClose={vi.fn()}
        initial={{ agent: 'claude', mode: 'summary' }}
        summaryAvailable
        quickAvailable
        onConfirm={onConfirm}
        onListModels={vi.fn().mockResolvedValue(withTwin)}
        currentAgent="claude"
        currentModel="other-model"
      />,
    );
    const open = async (label: string) => fireEvent.click(await control(label));
    const twin = () => screen.queryByRole('radio', { name: /^Chat Model/ });

    fireEvent.click(screen.getByRole('radio', { name: 'Quick carry-over' }));
    await open(DEFAULT_MODEL_TITLE);
    await screen.findByRole('radio', { name: /Other Model/ });
    expect(twin()).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    fireEvent.click(screen.getByRole('radio', { name: 'Summary note' }));
    await open('Current chat model (Other Model)');
    fireEvent.click(await screen.findByRole('radio', { name: /^Chat Model/ }));

    fireEvent.click(screen.getByRole('radio', { name: 'Quick carry-over' }));
    await open('Chat Model');
    expect(twin()).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onConfirm).toHaveBeenCalledWith('claude', 'quick', '', 'chat-model');
  });
});
