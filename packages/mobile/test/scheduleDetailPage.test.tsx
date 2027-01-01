import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ScheduleJob, ScheduleSkippedIssue } from '@tillr/shared';
import { dismissTopLayer } from '../src/components/schedules/layers';
import { SchedulesScreen, type SchedulesScreenProps } from '../src/screens/SchedulesScreen';

const makeJob = (over: Partial<ScheduleJob> = {}): ScheduleJob => ({
  id: 'job-1',
  name: 'Nightly',
  trigger: { kind: 'interval', everyMs: 3_600_000 },
  action: { kind: 'shell', cwd: '/home/u/shellgui', command: 'ls' },
  missedPolicy: 'skip',
  status: 'scheduled',
  createdAt: '2026-12-27T08:00:00Z',
  updatedAt: '2026-12-27T08:00:00Z',
  runCount: 2,
  ...over,
});

function setup(over: Partial<SchedulesScreenProps> = {}) {
  const props: SchedulesScreenProps = {
    jobs: [makeJob()],
    runsByJob: {},
    loading: false,
    projects: [{ name: 'shellgui', path: '/home/u/shellgui' }],
    onOpenDrawer: vi.fn(),
    onRefresh: vi.fn(),
    onCreate: vi.fn(),
    onUpdate: vi.fn(async () => makeJob()),
    onDelete: vi.fn(),
    onPause: vi.fn(),
    onResume: vi.fn(),
    onRunNow: vi.fn(),
    onLoadRuns: vi.fn(async () => []),
    onOpenSession: vi.fn(),
    ...over,
  };
  const view = render(<SchedulesScreen {...props} />);
  const update = (next: Partial<SchedulesScreenProps>) =>
    view.rerender(<SchedulesScreen {...props} {...next} />);
  return { props, update };
}

const open = (name = 'Nightly') => fireEvent.click(screen.getByText(name));
const tab = (name: string) =>
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('tab', { name }));
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const nameField = () => screen.getByLabelText('Name');
const rename = (value: string) => fireEvent.change(nameField(), { target: { value } });
const back = () =>
  act(() => {
    dismissTopLayer();
  });
const confirm = () => screen.queryByRole('alertdialog', { name: 'Discard changes?' });

describe('schedule detail page', () => {
  it('opens on Status and switches tabs with the ARIA tab pattern', () => {
    setup();
    open();
    const dialog = screen.getByRole('dialog', { name: 'Nightly' });
    const tabs = within(within(dialog).getByRole('tablist')).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Status', 'Settings', 'History']);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(within(dialog).getByRole('tabpanel', { name: 'Status' })).toHaveTextContent('Next run');

    fireEvent.keyDown(tabs[0], { key: 'End' });
    expect(tabs[2]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(tabs[2], { key: 'Home' });
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' });
    expect(tabs[1]).toHaveAttribute('aria-selected', 'true');
    expect(within(dialog).getByRole('tabpanel', { name: 'Settings' })).toContainElement(nameField());

    tab('History');
    expect(within(dialog).getByRole('tabpanel', { name: 'History' })).toHaveTextContent('2 runs');
  });

  it('lists skipped issues and pull requests with their reasons', () => {
    const skippedIssues = [
      { number: 3, title: 'Taken <b>bold</b>', reason: 'in_flight' },
      { number: 4, title: 'Closed', reason: 'open_pr', prNumber: 9 },
      { number: 5, title: 'A change', reason: 'draft', itemKind: 'pr' },
      { number: 6, title: 'Future', reason: 'something_new' },
    ] as ScheduleSkippedIssue[];
    setup({ jobs: [makeJob({ status: 'waiting_quota', quotaStatus: { skippedIssues } })] });
    open();
    const region = screen.getByRole('region', { name: 'Skipped items' });
    const rows = within(region)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(rows).toEqual([
      '#3 · Taken <b>bold</b>Already taken by another chat',
      '#4 · ClosedPR #9 already closes it',
      'PR #5 · A changeStill a draft',
      '#6 · FutureSkipped by the daemon',
    ]);
  });

  it('keeps unsaved edits across tabs and live updates', () => {
    const { update } = setup();
    open();
    tab('Settings');
    rename('Renamed');
    tab('History');
    tab('Settings');
    expect(nameField()).toHaveValue('Renamed');
    update({ jobs: [makeJob({ name: 'Changed elsewhere', status: 'running' })] });
    expect(nameField()).toHaveValue('Renamed');
  });

  it('follows live changes while the form is untouched', () => {
    const { update } = setup();
    open();
    tab('Settings');
    press(/^Trigger/);
    update({ jobs: [makeJob({ name: 'Changed elsewhere' })] });
    // Still on the same sub-page.
    press('Back to schedule');
    expect(nameField()).toHaveValue('Changed elsewhere');
  });

  it('saves only what changed and then leaves without asking', async () => {
    const onUpdate = vi.fn(async () => makeJob({ name: 'Renamed' }));
    setup({ onUpdate });
    open();
    tab('Settings');
    rename('Renamed');
    await act(async () => press('Save changes'));
    expect(onUpdate).toHaveBeenCalledWith('job-1', { name: 'Renamed' });
    expect(screen.getByRole('status')).toHaveTextContent('Schedule saved.');
    press('Back to schedules');
    expect(confirm()).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('asks before leaving with unsaved edits, by button and by Escape', () => {
    setup();
    open();
    tab('Settings');
    rename('Renamed');
    press('Back to schedules');
    expect(confirm()).toBeInTheDocument();
    press('Keep editing');
    expect(nameField()).toHaveValue('Renamed');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(confirm()).toBeInTheDocument();
    press('Discard');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('goes back through confirm, form sub-page, detail and list', () => {
    setup();
    open();
    tab('Settings');
    rename('Renamed');
    press(/^Trigger/);
    back();
    expect(nameField()).toHaveValue('Renamed');
    expect(confirm()).not.toBeInTheDocument();
    back();
    expect(confirm()).toBeInTheDocument();
    back();
    expect(confirm()).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Nightly' })).toBeInTheDocument();
    press('Discard changes');
    back();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(dismissTopLayer()).toBe(false);
  });

  it('asks before switching to another schedule', () => {
    const jobs = [makeJob(), makeJob({ id: 'job-2', name: 'Weekly' })];
    const { update } = setup({ jobs });
    open();
    tab('Settings');
    rename('Renamed');
    update({ jobs, initialSelectedJobId: 'job-2' });
    expect(confirm()).toBeInTheDocument();
    press('Keep editing');
    expect(nameField()).toHaveValue('Renamed');
    update({ jobs, initialSelectedJobId: null });
    update({ jobs, initialSelectedJobId: 'job-2' });
    press('Discard');
    expect(screen.getByRole('dialog', { name: 'Weekly' })).toBeInTheDocument();
  });

  it('switches at once when nothing was edited', () => {
    const jobs = [makeJob(), makeJob({ id: 'job-2', name: 'Weekly' })];
    const { update } = setup({ jobs });
    open();
    update({ jobs, initialSelectedJobId: 'job-2' });
    expect(screen.getByRole('dialog', { name: 'Weekly' })).toBeInTheDocument();
  });

  it('closes cleanly when the job is deleted', () => {
    const { update } = setup();
    open();
    tab('Settings');
    rename('Renamed');
    press('Back to schedules');
    update({ jobs: [] });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(confirm()).not.toBeInTheDocument();
    expect(dismissTopLayer()).toBe(false);
    // The same id coming back does not reopen the page.
    update({ jobs: [makeJob()] });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
  it('drops a queued schedule when the page closes another way', async () => {
    const jobs = [
      makeJob(),
      makeJob({ id: 'job-2', name: 'Weekly' }),
      makeJob({ id: 'job-3', name: 'Monthly' }),
    ];
    let deleted!: () => void;
    const onDelete = vi.fn(() => new Promise<void>((resolve) => (deleted = resolve)));
    const { update } = setup({ jobs, onDelete });
    open();
    tab('Settings');
    rename('Renamed');
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Actions for Nightly' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Confirm delete' }));
    update({ jobs, initialSelectedJobId: 'job-2' });
    expect(confirm()).toBeInTheDocument();
    await act(async () => deleted());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    open('Monthly');
    expect(screen.getByRole('dialog', { name: 'Monthly' })).toBeInTheDocument();
  });

  it('opens a requested schedule when the selected one has no page', () => {
    const { update } = setup({ initialSelectedJobId: 'missing' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    update({ initialSelectedJobId: 'job-1' });
    expect(screen.getByRole('dialog', { name: 'Nightly' })).toBeInTheDocument();
  });

  it('keeps the saved values over a stale job, and still follows later changes', async () => {
    const onUpdate = vi.fn(async () => makeJob({ name: 'Mine' }));
    const { update } = setup({ onUpdate });
    open();
    tab('Settings');
    rename('Mine');
    // A live change arrives during the edit; the prop is still that one when the save resolves.
    update({ onUpdate, jobs: [makeJob({ name: 'Theirs' })] });
    await act(async () => press('Save changes'));
    expect(nameField()).toHaveValue('Mine');

    update({ onUpdate, jobs: [makeJob({ name: 'Later' })] });
    expect(nameField()).toHaveValue('Later');
  });

});
