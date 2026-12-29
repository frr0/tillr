import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;

/** Whether a checkout has uncommitted changes, or commits that no remote branch contains. */
export async function hasUnpublishedWork(cwd: string): Promise<boolean> {
  const git = async (...args: string[]) => {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: 'C' },
    });
    return stdout.trim();
  };
  try {
    if (await git('--no-optional-locks', 'status', '--porcelain')) return true;
    return Boolean(await git('rev-list', '--max-count=1', 'HEAD', '--not', '--remotes'));
  } catch (err) {
    const { code, stderr } = err as { code?: unknown; stderr?: string };
    // Missing directory or not a git checkout: there is nothing to protect.
    if (code === 'ENOENT' || /not a git repository/i.test(stderr ?? '')) return false;
    // Timeout or oversized output: assume there is work rather than risk redoing it.
    return true;
  }
}
