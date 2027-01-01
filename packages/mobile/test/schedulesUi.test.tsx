import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ScheduleJob } from '@tillr/shared';
import { ScheduleFormSheet } from '../src/components/ScheduleFormSheet';
import { SchedulesScreen } from '../src/screens/SchedulesScreen';

const projects = [{ name: 'shellgui', path: '/home/u/shellgui' }];
const job: ScheduleJob = {
  id: 'job-1',
  name: 'Nightly',
  trigger: { kind: 'interval', everyMs: 3_600_000 },
  action: { kind: 'shell', cwd: '/home/u/shellgui', command: 'ls' },
  missedPolicy: 'skip',
  status: 'scheduled',
  createdAt: '2026-12-27T08:00:00Z',
  updatedAt: '2026-12-27T08:00:00Z',
  runCount: 0,
};

const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));
const openPage = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const back = () => fireEvent.click(screen.getByRole('button', { name: 'Back to schedule' }));
const escape = () => fireEvent.keyDown(window, { key: 'Escape' });
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

function renderForm() {
  const onClose = vi.fn();
  const onCreate = vi.fn(async () => job);
  render(
    <ScheduleFormSheet open onClose={onClose} projects={projects} onCreate={onCreate} onUpdate={vi.fn()} />,
  );
  return { onClose, onCreate };
}

function expectInvalid(label: string, message: string) {
  const field = screen.getByLabelText(label);
  expect(field).toHaveAttribute('aria-invalid', 'true');
  expect(field).toHaveAccessibleDescription(message);
  expect(screen.getByRole('alert')).toHaveTextContent(message);
}

describe('schedule form pages', () => {
  it('marks the name on the root page', () => {
    renderForm();
    openPage(/^Options/);
    submit();
    expectInvalid('Name', 'Schedule name is required.');
  });

  it('creates a plain prompt job on quota reset without opening Options', () => {
    const { onCreate } = renderForm();
    type('Name', 'Plain');
    openPage(/^Action/);
    type('Prompt', 'Go');
    submit();
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('keeps values across pages and summarises them on the cards', () => {
    renderForm();
    openPage(/^Trigger/);
    openPage(/^Quota paced$/);
    openPage(/^Preset: Day\/Night$/);
    back();
    expect(screen.getByRole('button', { name: /^Trigger/ })).toHaveTextContent(
      'Quota paced · 2 buckets · Day/Night',
    );
    expect(screen.getByRole('button', { name: /^Action/ })).toHaveTextContent('New session · shellgui');
    expect(screen.getByRole('button', { name: /^Options/ })).toHaveTextContent(
      'Auto · worktree · skip missed',
    );
  });

  it('leaves no trailing space on the trigger card for a blank cron expression', () => {
    renderForm();
    openPage(/^Trigger/);
    openPage(/^Recurring$/);
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'cron' } });
    type('Cron expression (5 fields)', '  ');
    back();
    expect(screen.getByRole('button', { name: /^Trigger/ }).textContent).toMatch(/Recurring · Cron$/);
  });

  it('jumps to the page holding an invalid field and shows the message there', () => {
    const { onCreate } = renderForm();
    type('Name', 'x');
    submit();
    expectInvalid('Prompt', 'Enter a prompt for the scheduled session.');
    expect(screen.getByRole('button', { name: 'Back to schedule' })).toBeInTheDocument();
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('expands the collapsed Limits section and time window holding the error', () => {
    renderForm();
    type('Name', 'x');
    openPage(/^Trigger/);
    openPage(/^Quota paced$/);
    expect(screen.queryByLabelText('Max concurrent')).not.toBeInTheDocument();
    openPage(/^Limits/);
    type('Max concurrent', '99');
    back();
    submit();
    expectInvalid('Max concurrent', 'Max concurrent must be an integer between 1 and 10.');

    type('Max concurrent', '1');
    openPage(/^Add window$/);
    type('Window 1 min 5h %', '500');
    openPage(/^Window ?09:00/);
    expect(screen.queryByLabelText('Window 1 min 5h %')).not.toBeInTheDocument();
    submit();
    expectInvalid('Window 1 min 5h %', 'Window: min 5h quota must be between 0 and 100%.');
  });

  it('hides session options for actions they do not apply to', () => {
    renderForm();
    openPage(/^Action/);
    openPage(/^Shell$/);
    expect(screen.getByRole('button', { name: 'shellgui' })).toBeInTheDocument();
    back();
    openPage(/^Options/);
    expect(screen.getByLabelText('Missed-run policy')).toBeInTheDocument();
    expect(screen.queryByLabelText('Permission mode')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('goes back one level on Escape', () => {
    const { onClose } = renderForm();
    openPage(/^Trigger/);
    escape();
    expect(screen.getByLabelText('Name')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    escape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('schedule list menu', () => {
  const renderScreen = (status: ScheduleJob['status']) => {
    const onDelete = vi.fn(async () => {});
    render(
      <SchedulesScreen
        jobs={[{ ...job, status }]}
        runsByJob={{}}
        loading={false}
        projects={projects}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={onDelete}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onOpenSession={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: /All/ }));
    return { onDelete };
  };
  const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Actions for Nightly' }));
  const items = () =>
    within(screen.getByRole('menu'))
      .getAllByRole('menuitem')
      .map((el) => el.textContent);

  it('offers only the allowed actions and closes on outside tap and Escape', () => {
    renderScreen('completed');
    expect(screen.queryByRole('button', { name: /Pause|Run/ })).not.toBeInTheDocument();
    openMenu();
    expect(items()).toEqual(['Run now', 'Delete']);
    fireEvent.click(screen.getByTestId('menu-backdrop'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    openMenu();
    escape();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('asks before deleting and edits from the Settings tab', async () => {
    const { onDelete } = renderScreen('scheduled');
    openMenu();
    expect(items()).toEqual(['Run now', 'Pause', 'Delete']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Confirm delete' }));
    expect(onDelete).toHaveBeenCalledWith('job-1');
    openMenu();
    escape();
    fireEvent.click(screen.getByText('Nightly'));
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Nightly');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument();
  });
});
