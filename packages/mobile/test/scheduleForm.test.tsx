import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ScheduleGithubReposResponse, ScheduleJob } from '@tillr/shared';
import { ScheduleFormSheet, type ScheduleFormSheetProps } from '../src/components/ScheduleFormSheet';
import { dismissTopLayer } from '../src/components/schedules/layers';

const projects = [
  { name: 'one', path: '/one' },
  { name: 'two', path: '/two' },
];

const workerJob = (repo?: string): ScheduleJob => ({
  id: 'job-1',
  name: 'Worker',
  trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude', enabled: true, priority: 1 }] },
  action: {
    kind: 'new_session',
    cwd: '/one',
    agent: 'claude',
    prompt: '',
    safeMode: false,
    issueWorker: {
      enabled: true,
      ...(repo ? { repo } : {}),
      assignee: 'alice',
      milestone: 'v2',
      promptTemplate: 'Fix #{{number}}',
      issues: true,
      pullRequests: { others: true },
      futureOption: 1,
    } as never,
  },
  missedPolicy: 'skip',
  status: 'scheduled',
  createdAt: '2026-12-31T08:00:00Z',
  updatedAt: '2026-12-31T08:00:00Z',
  runCount: 0,
});

function renderForm(over: Partial<ScheduleFormSheetProps> = {}) {
  const props: ScheduleFormSheetProps = {
    open: true,
    onClose: vi.fn(),
    projects,
    onCreate: vi.fn(async () => workerJob()),
    onUpdate: vi.fn(async () => workerJob()),
    ...over,
  };
  render(<ScheduleFormSheet {...props} />);
  return props;
}

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => screen.getByRole('button', { name: /Save changes|Create schedule/ });
const repos = (...list: string[]) => vi.fn(async (cwd: string) => ({ cwd, repos: list }));
const httpError = (status: number) => Object.assign(new Error('nope'), { status });
const REPO_INPUT = 'Repository (optional, owner/name)';

describe('repository lookup', () => {
  it('shows a single repository as text', async () => {
    const onListGithubRepos = repos('o/r');
    renderForm({ onListGithubRepos });
    press('Issues and PRs');
    expect(screen.getByText('Checking the repository of this folder…')).toBeInTheDocument();
    expect(await screen.findByText('o/r · from the folder')).toBeInTheDocument();
    expect(screen.queryByLabelText(REPO_INPUT)).not.toBeInTheDocument();
    expect(onListGithubRepos).toHaveBeenCalledWith('/one');
  });

  it('does not look up for other kinds of work', async () => {
    const onListGithubRepos = repos('o/r');
    renderForm({ onListGithubRepos });
    await act(() => new Promise((r) => setTimeout(r, 400)));
    expect(onListGithubRepos).not.toHaveBeenCalled();
  });

  it('offers a choice between several and sends it', async () => {
    const onUpdate = vi.fn(async () => workerJob());
    renderForm({ editingJob: workerJob(), onUpdate, onListGithubRepos: repos('o/a', 'o/b') });
    const select = await screen.findByRole('combobox', { name: 'Repository' });
    fireEvent.change(select, { target: { value: 'o/b' } });
    fireEvent.click(save());
    expect(onUpdate.mock.calls[0]).toMatchObject(['job-1', { action: { issueWorker: { repo: 'o/b' } } }]);
  });

  it('blocks Save on a mismatch until the right repository is used', async () => {
    const onUpdate = vi.fn(async () => workerJob());
    renderForm({ editingJob: workerJob('o/old'), onUpdate, onListGithubRepos: repos('o/new') });
    expect(await screen.findByRole('alert')).toHaveTextContent('o/old is not a GitHub remote');
    expect(save()).toBeDisabled();
    press('Use o/new');
    expect(save()).toBeEnabled();
    fireEvent.click(save());
    expect(onUpdate.mock.calls[0]).toMatchObject(['job-1', { action: { issueWorker: { repo: 'o/new' } } }]);
  });

  it('retries after a failure', async () => {
    const onListGithubRepos = vi
      .fn<(cwd: string) => Promise<ScheduleGithubReposResponse>>()
      .mockRejectedValueOnce(httpError(500))
      .mockResolvedValue({ cwd: '/one', repos: ['o/r'] });
    renderForm({ onListGithubRepos });
    press('Issues and PRs');
    await screen.findByText('Could not look up the repository of this folder.');
    expect(screen.getByLabelText(REPO_INPUT)).toBeInTheDocument();
    press('Retry');
    expect(await screen.findByText('o/r · from the folder')).toBeInTheDocument();
  });

  it('keeps the optional field with a daemon that has no such route', async () => {
    const onListGithubRepos = vi.fn(async () => Promise.reject(httpError(404)));
    renderForm({ onListGithubRepos });
    press('Issues and PRs');
    await act(() => new Promise((r) => setTimeout(r, 400)));
    expect(screen.getByLabelText(REPO_INPUT)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('ignores a late reply for the previous folder', async () => {
    const replies: Record<string, (r: ScheduleGithubReposResponse) => void> = {};
    const onListGithubRepos = vi.fn(
      (cwd: string) => new Promise<ScheduleGithubReposResponse>((resolve) => (replies[cwd] = resolve)),
    );
    renderForm({ onListGithubRepos });
    press('Issues and PRs');
    await vi.waitFor(() => expect(replies['/one']).toBeDefined());
    press('two');
    await vi.waitFor(() => expect(replies['/two']).toBeDefined());
    await act(async () => replies['/two']({ cwd: '/two', repos: ['o/two'] }));
    await act(async () => replies['/one']({ cwd: '/one', repos: ['o/one'] }));
    expect(screen.getByText('o/two · from the folder')).toBeInTheDocument();
  });
});

describe('daemon rejections', () => {
  const reject = async (message: string, prepare: () => void) => {
    renderForm({ onCreate: vi.fn(async () => Promise.reject(new Error(message))) });
    type('Name', 'x');
    prepare();
    await act(async () => fireEvent.click(save()));
  };

  it.each([
    ['action.prompt must be a non-empty string', 'Prompt'],
    ['Directory does not exist: /one', 'Project folder'],
    ['name must not exceed 120 characters', 'Name'],
    ['trigger.minFiveHourPct must be a number between 0 and 100', 'Minimum 5h quota remaining (%)'],
  ])('puts "%s" next to its field', async (message, label) => {
    await reject(message, () => type('Prompt', 'Go'));
    expect(screen.getByLabelText(label)).toHaveAccessibleDescription(message);
  });

  it('opens Advanced for a limit rejected by the daemon', async () => {
    const message = 'trigger.gracePeriodMs must be between 10000 and 1800000 ms';
    await reject(message, () => {
      type('Prompt', 'Go');
      press(/^Quota paced$/);
    });
    expect(screen.getByLabelText('Grace period (min)')).toHaveAccessibleDescription(message);
  });

  it('resolves the bucket index of a message', async () => {
    const message = 'trigger.buckets[1].model must be a non-empty string';
    await reject(message, () => {
      type('Prompt', 'Go');
      press(/^Quota paced$/);
    });
    expect(screen.getByLabelText('agy:gemini model')).toHaveAccessibleDescription(message);
  });

  it.each(['something else went wrong', 'action.command must be a non-empty string'])(
    'shows "%s" in the footer when no field can hold it',
    async (message) => {
      await reject(message, () => type('Prompt', 'Go'));
      expect(screen.getByRole('alert')).toHaveTextContent(message);
    },
  );
});

describe('values the form does not edit', () => {
  it('sends nothing when saved unmodified', async () => {
    const onUpdate = vi.fn(async () => workerJob());
    const { onClose } = renderForm({ editingJob: workerJob('o/r'), onUpdate, onListGithubRepos: repos('o/r') });
    await act(() => new Promise((r) => setTimeout(r, 400)));
    await act(async () => fireEvent.click(save()));
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('round-trips issue worker keys through an edit', async () => {
    const onUpdate = vi.fn(async () => workerJob());
    renderForm({ editingJob: workerJob('o/r'), onUpdate });
    type('Extra instructions (optional)', 'Be brief');
    await act(async () => fireEvent.click(save()));
    const saved = workerJob('o/r').action as { issueWorker: object };
    expect(onUpdate.mock.calls[0]).toMatchObject([
      'job-1',
      {
        action: {
          safeMode: false,
          issueWorker: { ...saved.issueWorker, order: 'oldest', skipWithOpenPr: true },
        },
      },
    ]);
  });

  it('keeps pull request sources and unknown keys of a prefill', async () => {
    const onCreate = vi.fn(async () => workerJob());
    const { trigger, action } = workerJob('o/r');
    renderForm({ initial: { name: 'Copy', trigger, action }, onCreate });
    await act(async () => fireEvent.click(save()));
    expect(onCreate.mock.calls[0]).toMatchObject([
      { action: { issueWorker: (action as { issueWorker: object }).issueWorker } },
    ]);
  });
});

describe('closing the create form', () => {
  const confirm = () => screen.queryByRole('alertdialog', { name: 'Discard changes?' });
  const escape = () => fireEvent.keyDown(window, { key: 'Escape' });

  it.each([
    ['Close', () => press('Close')],
    ['Cancel', () => press('Cancel')],
    ['Escape', escape],
    ['Android back', () => act(() => void dismissTopLayer())],
  ])('asks before %s discards typed values', (_name, leave) => {
    const { onClose } = renderForm();
    type('Name', 'x');
    leave();
    expect(onClose).not.toHaveBeenCalled();
    expect(confirm()).toBeInTheDocument();
    press('Keep editing');
    expect(screen.getByLabelText('Name')).toHaveValue('x');
    leave();
    press('Discard');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(confirm()).not.toBeInTheDocument();
  });

  it('closes an untouched prefilled form at once', () => {
    const { trigger, action } = workerJob('o/r');
    const { onClose } = renderForm({ initial: { name: 'Copy', trigger, action } });
    press('Cancel');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(confirm()).not.toBeInTheDocument();
  });

  it('is not dirty after the worktree is toggled on and off', () => {
    const { onClose } = renderForm();
    press(/^5 Advanced/);
    const worktree = screen.getByRole('switch', { name: 'Use isolated git worktree' });
    fireEvent.click(worktree);
    fireEvent.click(worktree);
    press('Cancel');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
