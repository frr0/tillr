import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProject, listProjects, validateProjectCwd, InvalidCwdError } from '../src/projects.js';

describe('projects', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-proj-'));
    await fs.mkdir(path.join(tmpDir, 'zeta'));
    await fs.mkdir(path.join(tmpDir, 'alpha'));
    await fs.mkdir(path.join(tmpDir, '.hidden'));
    await fs.writeFile(path.join(tmpDir, 'notes.txt'), 'hi');
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('lists only non-hidden directories sorted alphabetically', async () => {
    const projects = await listProjects(tmpDir);
    expect(projects).toEqual([
      { name: 'alpha', path: path.join(tmpDir, 'alpha') },
      { name: 'zeta', path: path.join(tmpDir, 'zeta') },
    ]);
  });

  it('returns empty array when root does not exist', async () => {
    expect(await listProjects(path.join(tmpDir, 'missing'))).toEqual([]);
  });

  it('validates existing directory and rejects files or missing paths', async () => {
    const valid = await validateProjectCwd(path.join(tmpDir, 'alpha'));
    expect(valid).toBe(path.join(tmpDir, 'alpha'));

    await expect(validateProjectCwd(path.join(tmpDir, 'notes.txt'))).rejects.toThrow(InvalidCwdError);
    await expect(validateProjectCwd(path.join(tmpDir, 'nope', '..', 'missing'))).rejects.toThrow(InvalidCwdError);
  });

  it('creates a new project folder and rejects unsafe names', async () => {
    const created = await createProject(tmpDir, 'my-new-app');
    expect(created).toEqual({ name: 'my-new-app', path: path.join(tmpDir, 'my-new-app') });
    expect(await validateProjectCwd(created.path, tmpDir)).toBe(created.path);

    await expect(createProject(tmpDir, '../escape')).rejects.toThrow(InvalidCwdError);
    await expect(createProject(tmpDir, '.secret')).rejects.toThrow(InvalidCwdError);
  });

  it('confines cwd within projectsRoot and blocks symlink escapes', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-outside-'));
    try {
      await expect(validateProjectCwd(outsideDir, tmpDir)).rejects.toThrow(InvalidCwdError);
      await expect(validateProjectCwd(path.dirname(tmpDir), tmpDir)).rejects.toThrow(InvalidCwdError);

      const linkPath = path.join(tmpDir, 'escape-link');
      await fs.symlink(outsideDir, linkPath);
      await expect(validateProjectCwd(linkPath, tmpDir)).rejects.toThrow(InvalidCwdError);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });
});
