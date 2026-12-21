import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { ProjectVerifySettings, VerifyCheck, VerifySuggestion } from '@shellgui/shared';

export function defaultVerifyStorePath(): string {
  return path.join(os.homedir(), '.config', 'shellgui', 'verify.json');
}

interface PersistedVerifySettings {
  checks: VerifyCheck[];
  defaultEnabled: boolean;
}

const SUGGESTED_SCRIPTS = ['test', 'lint', 'typecheck', 'build'] as const;

export class VerifyStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string = defaultVerifyStorePath()) {}

  private async read(): Promise<Record<string, PersistedVerifySettings>> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return parsed as Record<string, PersistedVerifySettings>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw err;
    }
  }

  private async suggestions(projectPath: string): Promise<VerifySuggestion[]> {
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(projectPath, 'package.json'), 'utf8')) as {
        scripts?: Record<string, unknown>;
      };
      return SUGGESTED_SCRIPTS.filter((name) => typeof pkg.scripts?.[name] === 'string').map((name) => ({
        command: name === 'test' ? 'npm test' : `npm run ${name}`,
        enabled: true,
        suggested: true,
      }));
    } catch {
      return [];
    }
  }

  async get(projectPath: string): Promise<ProjectVerifySettings> {
    const resolved = path.resolve(projectPath);
    const persisted = (await this.read())[resolved];
    return {
      path: resolved,
      checks: Array.isArray(persisted?.checks)
        ? persisted.checks.filter((check) => check && typeof check.command === 'string' && typeof check.enabled === 'boolean')
        : [],
      defaultEnabled: typeof persisted?.defaultEnabled === 'boolean' ? persisted.defaultEnabled : false,
      suggestions: await this.suggestions(resolved),
    };
  }

  set(projectPath: string, value: Pick<ProjectVerifySettings, 'checks' | 'defaultEnabled'>): Promise<ProjectVerifySettings> {
    const resolved = path.resolve(projectPath);
    const run = this.queue.then(async () => {
      const current = await this.read();
      current[resolved] = {
        checks: value.checks.map(({ command, enabled }) => ({ command, enabled })),
        defaultEnabled: value.defaultEnabled,
      };
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const temporaryPath = `${this.filePath}.tmp`;
      await fs.writeFile(temporaryPath, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
      return this.get(resolved);
    });
    this.queue = run.catch(() => {});
    return run;
  }
}
