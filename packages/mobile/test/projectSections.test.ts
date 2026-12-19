import { describe, expect, it } from 'vitest';
import { groupProjects, MAX_RECENT_PROJECTS } from '../src/projectSections';

const project = (name: string, pinned?: boolean) => ({ name, path: `/p/${name}`, pinned });
const names = (list: { name: string }[]) => list.map((p) => p.name);

describe('groupProjects', () => {
  it('orders recents by last use, counts nested folders and never repeats a project', () => {
    const projects = [project('app'), project('app2'), project('idle'), project('star', true)];
    const groups = groupProjects(projects, [
      { cwd: '/p/app', updatedAt: '2026-12-01T10:00:00Z' },
      { cwd: '/p/app2/packages/x', updatedAt: '2026-12-03T10:00:00Z' },
      { cwd: '/p/app2', updatedAt: '2026-12-02T10:00:00Z' },
      { cwd: '/p/star', updatedAt: '2026-12-04T10:00:00Z' },
      { cwd: '', updatedAt: '2026-12-05T10:00:00Z' },
    ]);
    expect(names(groups.pinned)).toEqual(['star']);
    expect(names(groups.recent)).toEqual(['app2', 'app']);
    expect(names(groups.others)).toEqual(['idle']);
  });

  it('caps recents and leaves the remainder in others', () => {
    const projects = Array.from({ length: MAX_RECENT_PROJECTS + 1 }, (_, i) => project(`p${i}`));
    const groups = groupProjects(
      projects,
      projects.map((p, i) => ({ cwd: p.path, updatedAt: `2026-12-1${i}T00:00:00Z` })),
    );
    expect(groups.recent).toHaveLength(MAX_RECENT_PROJECTS);
    expect(names(groups.others)).toEqual(['p0']);
  });
});
