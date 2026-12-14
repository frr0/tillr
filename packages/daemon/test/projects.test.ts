import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listProjects, validateProjectCwd, InvalidCwdError } from '../src/projects.js';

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
});
