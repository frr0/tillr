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
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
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

describe('schedule form', () => {
  it('shows the numbered sections in order, with Advanced collapsed', () => {
    renderForm();
    const titles = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(titles).toEqual(['1 Project', '2 Work', '3 When', '4 Safety', '5 Advanceddefaults']);
    expect(screen.queryByLabelText('Missed-run policy')).not.toBeInTheDocument();
  });

  it('marks the name and scrolls to it, again on a repeated submit', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    renderForm();
    submit();
    expectInvalid('Name', 'Schedule name is required.');
    expect(scroll).toHaveBeenCalled();
    scroll.mockClear();
    submit();
    expect(scroll).toHaveBeenCalled();
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it('creates a plain prompt job on quota reset without opening Advanced', () => {
    const { onCreate } = renderForm();
    type('Name', 'Plain');
    type('Prompt', 'Go');
    submit();
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('summarises non-default values on the collapsed Advanced section', () => {
    renderForm();
    press(/^Quota paced$/);
    press(/^5 Advanced/);
    type('Max duration (min)', '90');
    type('Missed-run policy', 'run_now');
    fireEvent.click(screen.getByRole('switch', { name: 'Safe mode' }));
    press(/^5 Advanced/);
    expect(screen.getByRole('button', { name: /^5 Advanced/ })).toHaveTextContent(
      'run on startup · worktree · safe mode · max 90m',
    );
  });

  it('keeps what was typed for each kind of work', () => {
    renderForm();
    type('Prompt', 'Go');
    press('Shell');
    type('Command', 'npm test');
    press('Follow-up');
    type('Target session ID', 's-1');
    press('Orch');
    press('Increase max issues');
    press('Prompt');
    expect(screen.getByLabelText('Prompt')).toHaveValue('Go');
    press('Shell');
    expect(screen.getByLabelText('Command')).toHaveValue('npm test');
    press('Follow-up');
    expect(screen.getByLabelText('Target session ID')).toHaveValue('s-1');
    press('Orch');
    expect(screen.getByLabelText('Max issues value')).toHaveTextContent('2');
  });

  it('selects quota pacing for issues and returns to the previous trigger when it cannot run', () => {
    renderForm();
    press('One-shot');
    press('Issues and PRs');
    expect(screen.getByRole('button', { name: 'Quota paced' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: 'One-shot' })).not.toBeInTheDocument();
    press('Shell');
    expect(screen.getByRole('button', { name: 'One-shot' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Quota paced' })).toBeDisabled();
  });

  it('offers merging only for Dependabot or own PRs and requires a source', () => {
    const { onCreate } = renderForm();
    type('Name', 'x');
    press('Issues and PRs');
    const toggle = (name: string) => fireEvent.click(screen.getByRole('switch', { name }));
    const merge = () => screen.queryByRole('switch', { name: 'Merge when checks pass' });
    expect(merge()).not.toBeInTheDocument();
    toggle("Others' PRs");
    expect(merge()).not.toBeInTheDocument();
    toggle('Dependabot PRs');
    expect(merge()).toBeInTheDocument();
    toggle('Merge when checks pass');
    toggle('Issues');
    toggle("Others' PRs");
    toggle('Dependabot PRs');
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('Pick at least one source');
    expect(onCreate).not.toHaveBeenCalled();

    toggle('My PRs');
    submit();
    expect(onCreate.mock.calls[0]).toMatchObject([
      {
        action: {
          issueWorker: {
            enabled: true,
            issues: false,
            pullRequests: { own: true, autoMerge: true },
          },
        },
      },
    ]);
  });

  it('opens Advanced and marks the field holding an error, also a collapsed window', () => {
    renderForm();
    type('Name', 'x');
    type('Prompt', 'Go');
    press(/^Quota paced$/);
    press(/^5 Advanced/);
    type('Max concurrent', '99');
    press(/^5 Advanced/);
    submit();
    expectInvalid('Max concurrent', 'Max concurrent must be an integer between 1 and 10.');

    type('Max concurrent', '1');
    press(/^Add window$/);
    type('Window 1 min 5h %', '500');
    press(/^Window ?09:00/);
    expect(screen.queryByLabelText('Window 1 min 5h %')).not.toBeInTheDocument();
    submit();
    expectInvalid('Window 1 min 5h %', 'Window: min 5h quota must be between 0 and 100%.');
  });

  it('hides session options for actions they do not apply to', () => {
    renderForm();
    press('Shell');
    expect(screen.getByRole('button', { name: 'shellgui' })).toBeInTheDocument();
    press(/^5 Advanced/);
    expect(screen.getByLabelText('Missed-run policy')).toBeInTheDocument();
    expect(screen.queryByLabelText('Permission mode')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: /worktree|Safe mode|Browser tools|others'/ })).not.toBeInTheDocument();
  });

  it('offers billing to native agents only', () => {
    const { onCreate } = renderForm();
    type('Name', 'x');
    type('Prompt', 'Go');
    press(/^5 Advanced/);
    expect(screen.queryByLabelText('Billing')).not.toBeInTheDocument();
    type('Agent', 'native');
    type('Billing', 'api-key');
    fireEvent.click(screen.getByRole('switch', { name: 'Browser tools' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Disable skills' }));
    submit();
    expect(onCreate.mock.calls[0]).toMatchObject([
      { action: { billingMode: 'api-key', browserTools: true, disableSkills: true } },
    ]);
  });

  it('closes on Escape', () => {
    const { onClose } = renderForm();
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
