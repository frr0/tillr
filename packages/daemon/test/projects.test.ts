import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProject, ensureGeneralDir, listProjects, validateProjectCwd, InvalidCwdError } from '../src/projects.js';

// Nonexistent home: disables the home allowance so tests don't depend on where TMPDIR lives.
const NO_HOME = '/nonexistent-shellgui-home';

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

  it('accepts the General folder outside projectsRoot without listing it', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-data-'));
    try {
      const general = await ensureGeneralDir(path.join(dataDir, 'shellgui', 'General'));
      expect(await validateProjectCwd(general, tmpDir, general)).toBe(general);
      await expect(validateProjectCwd(general, tmpDir, undefined, undefined, NO_HOME)).rejects.toThrow(InvalidCwdError);
      await expect(validateProjectCwd(dataDir, tmpDir, general, undefined, NO_HOME)).rejects.toThrow(InvalidCwdError);
      await fs.mkdir(`${general}-sibling`);
      await expect(validateProjectCwd(`${general}-sibling`, tmpDir, general, undefined, NO_HOME)).rejects.toThrow(
        InvalidCwdError,
      );
      expect((await listProjects(tmpDir)).map((p) => p.path)).not.toContain(general);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('confines cwd within projectsRoot and blocks symlink escapes', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-outside-'));
    try {
      await expect(validateProjectCwd(outsideDir, tmpDir, undefined, undefined, NO_HOME)).rejects.toThrow(InvalidCwdError);
      await expect(validateProjectCwd(path.dirname(tmpDir), tmpDir, undefined, undefined, NO_HOME)).rejects.toThrow(InvalidCwdError);

      const linkPath = path.join(tmpDir, 'escape-link');
      await fs.symlink(outsideDir, linkPath);
      await expect(validateProjectCwd(linkPath, tmpDir, undefined, undefined, NO_HOME)).rejects.toThrow(InvalidCwdError);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('accepts any directory under home, even outside projectsRoot', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-home-'));
    try {
      const sub = path.join(home, 'work', 'thing');
      await fs.mkdir(sub, { recursive: true });
      const real = await fs.realpath(sub);
      expect(await validateProjectCwd(sub, tmpDir, undefined, undefined, home)).toBe(real);
      expect(await validateProjectCwd(home, tmpDir, undefined, undefined, home)).toBe(await fs.realpath(home));
      expect(await validateProjectCwd(sub, path.join(tmpDir, 'missing-root'), undefined, undefined, home)).toBe(real);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('rejects paths outside home and roots, escaping symlinks, and missing dirs', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-home-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-outside-'));
    try {
      await expect(validateProjectCwd(outside, tmpDir, undefined, undefined, home)).rejects.toThrow(
        /home directory/,
      );
      const link = path.join(home, 'link');
      await fs.symlink(outside, link);
      await expect(validateProjectCwd(link, tmpDir, undefined, undefined, home)).rejects.toThrow(InvalidCwdError);
      await expect(
        validateProjectCwd(path.join(home, 'nope'), tmpDir, undefined, undefined, home),
      ).rejects.toThrow(InvalidCwdError);
      // A home resolving to the filesystem root must not open up every directory.
      await expect(validateProjectCwd(outside, tmpDir, undefined, undefined, '/')).rejects.toThrow(
        InvalidCwdError,
      );
    } finally {
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});
