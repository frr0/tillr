import type { ProjectInfo } from '@tillr/shared';
import { tabClass } from '../shapes';
import {
  Field,
  FieldError,
  HINT_CLASS,
  INPUT_CLASS,
  invalidProps,
  LABEL_CLASS,
  ProjectFolderField,
  Section,
} from './fields';
import type { ScheduleForm } from './useScheduleForm';

const FOLDER_FIELDS = {
  issues: { id: 'schedule-cwd', label: 'Project folder' },
  prompt: { id: 'schedule-cwd', label: 'Project folder' },
  shell: { id: 'schedule-shell-cwd', label: 'Working directory' },
  orch: { id: 'schedule-orch-cwd', label: 'Repository *' },
} as const;

export function ProjectSection({ form, projects }: { form: ScheduleForm; projects: ProjectInfo[] }) {
  const { work } = form;
  return (
    <Section title="1 Project">
      {work === 'follow_up' ? (
        <p className={HINT_CLASS}>A follow-up runs in the folder of its session.</p>
      ) : (
        <ProjectFolderField
          {...FOLDER_FIELDS[work]}
          required={work === 'orch'}
          value={form.action.cwd}
          projects={projects}
          error={form.errorFor('cwd')}
          onChange={(value) => form.patchAction({ cwd: value })}
        />
      )}
      {work === 'issues' && <RepositoryField form={form} />}
    </Section>
  );
}

function RepositoryText({ text }: { text: string }) {
  return (
    <div className="space-y-1">
      <p className={LABEL_CLASS}>Repository</p>
      <p className="text-sm text-body break-all">{text}</p>
    </div>
  );
}

/** The repository the issue worker reads, derived from the folder when the daemon can tell. */
function RepositoryField({ form }: { form: ScheduleForm }) {
  const { lookup, repoMismatch } = form;
  const saved = form.action.iwRepo.trim();
  const error = form.errorFor('iwRepo');
  const choose = (iwRepo: string) => form.patchAction({ iwRepo });
  const input = (
    <Field id="iw-repo" label="Repository (optional, owner/name)" error={error}>
      <input
        id="iw-repo"
        type="text"
        value={form.action.iwRepo}
        onChange={(e) => choose(e.target.value)}
        placeholder="owner/name"
        className={INPUT_CLASS}
        {...invalidProps('iw-repo', error)}
      />
    </Field>
  );

  if (lookup.status === 'loading') {
    return (
      <>
        {saved && <RepositoryText text={saved} />}
        <p role="status" className={HINT_CLASS}>
          Checking the repository of this folder…
        </p>
        <FieldError id="iw-repo" error={error} />
      </>
    );
  }
  if (lookup.status === 'failed') {
    return (
      <>
        <p className={HINT_CLASS}>Could not look up the repository of this folder.</p>
        {input}
        <button type="button" onClick={form.retryRepos} className={tabClass(false)}>
          Retry
        </button>
      </>
    );
  }
  if (lookup.status !== 'known') return input;
  const { repos } = lookup;
  if (repos.length === 0) {
    return (
      <>
        <p className={HINT_CLASS}>No GitHub remote found in this folder.</p>
        {input}
      </>
    );
  }
  const known = repos.find((r) => r.toLowerCase() === saved.toLowerCase());
  return (
    <>
      {repos.length === 1 ? (
        <>
          <RepositoryText text={saved || `${repos[0]} · from the folder`} />
          <FieldError id="iw-repo" error={error} />
        </>
      ) : (
        <Field id="iw-repo" label="Repository" error={error}>
          <select
            id="iw-repo"
            value={known ?? saved}
            onChange={(e) => choose(e.target.value)}
            className={INPUT_CLASS}
            {...invalidProps('iw-repo', error)}
          >
            <option value="">Chosen by gh</option>
            {saved && !known && <option value={saved}>{saved}</option>}
            {repos.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </Field>
      )}
      {repoMismatch && (
        <div className="space-y-2">
          <p role="alert" className="text-xs text-danger break-words">
            {repoMismatch}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {repos.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => choose(r)}
                className={`${tabClass(false)} max-w-full truncate`}
              >
                Use {r}
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
