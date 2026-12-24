import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  ObsidianFileNotFoundError,
  ObsidianValidationError,
  ObsidianVaultNotFoundError,
  normalizeMarkdownPath,
  openInObsidian,
  resolveObsidianVault,
} from '../src/obsidian.js';
import type { DaemonConfig } from '../src/config.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import { SystemMonitor } from '../src/systemMonitor.js';
import { buildServer } from '../src/server.js';
import type { AgentAdapter } from '../src/adapters/types.js';

const dummyAdapter: AgentAdapter = {
  agent: 'claude',
  buildArgs: () => [],
  spawn: () => ({
    sendUserMessage: () => {},
    cancel: () => {},
    kill: () => {},
    onEvent: () => {},
    onExit: () => {},
  }),
};

describe('obsidian path normalization & vault resolution', () => {
  let tmpDir: string;
  let fakeHome: string;
  let projectsRoot: string;
  let vaultDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-obs-'));
    fakeHome = path.join(tmpDir, 'home');
    projectsRoot = path.join(fakeHome, 'Progetti');
    vaultDir = path.join(fakeHome, 'MyVault');
    await fs.mkdir(projectsRoot, { recursive: true });
    await fs.mkdir(vaultDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('normalizes file:// URLs, strips fragments, and only percent-decodes file:// URIs', () => {
    expect(normalizeMarkdownPath('file:///home/user/My%20Notes/plan.md#L10-L20')).toBe(
      '/home/user/My Notes/plan.md',
    );
    expect(normalizeMarkdownPath('file://localhost/tmp/test%20file.markdown#heading')).toBe(
      '/tmp/test file.markdown',
    );
    expect(normalizeMarkdownPath('/home/user/doc.md#L5')).toBe('/home/user/doc.md');
    expect(normalizeMarkdownPath('/home/user/100% plan.md#L2')).toBe('/home/user/100% plan.md');
  });

  it('resolves explicit vault path and name from config', async () => {
    const resolved = await resolveObsidianVault({
      obsidianVaultPath: vaultDir,
      obsidianVaultName: 'CustomName',
    });
    expect(resolved.vaultPath).toBe(path.resolve(vaultDir));
    expect(resolved.vaultName).toBe('CustomName');
  });

  it('discovers vault from obsidian.json preferring open: true over higher ts', async () => {
    const openVault = path.join(fakeHome, 'OpenVault');
    const recentVault = path.join(fakeHome, 'RecentVault');
    await fs.mkdir(openVault, { recursive: true });
    await fs.mkdir(recentVault, { recursive: true });

    const obsConfigDir = path.join(fakeHome, '.config', 'obsidian');
    await fs.mkdir(obsConfigDir, { recursive: true });
    await fs.writeFile(
      path.join(obsConfigDir, 'obsidian.json'),
      JSON.stringify({
        vaults: {
          a: { path: recentVault, ts: 9999, open: false },
          b: { path: openVault, ts: 1000, open: true },
        },
      }),
    );

    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    vi.stubEnv('APPDATA', path.join(fakeHome, '.config'));
    const resolved = await resolveObsidianVault({});
    expect(resolved.vaultPath).toBe(path.resolve(openVault));
    expect(resolved.vaultName).toBe('OpenVault');
  });

  it('falls back to highest ts when no vault is open', async () => {
    const olderVault = path.join(fakeHome, 'OlderVault');
    const newerVault = path.join(fakeHome, 'NewerVault');
    await fs.mkdir(olderVault, { recursive: true });
    await fs.mkdir(newerVault, { recursive: true });

    const obsConfigDir = path.join(fakeHome, '.config', 'obsidian');
    await fs.mkdir(obsConfigDir, { recursive: true });
    await fs.writeFile(
      path.join(obsConfigDir, 'obsidian.json'),
      JSON.stringify({
        vaults: {
          a: { path: olderVault, ts: 100 },
          b: { path: newerVault, ts: 500 },
        },
      }),
    );

    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    vi.stubEnv('APPDATA', path.join(fakeHome, '.config'));
    const resolved = await resolveObsidianVault({});
    expect(resolved.vaultPath).toBe(path.resolve(newerVault));
  });

  it('falls back to ~/Documenti/Obsidian Vault when obsidian.json is absent', async () => {
    const fallbackVault = path.join(fakeHome, 'Documenti', 'Obsidian Vault');
    await fs.mkdir(fallbackVault, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);

    const resolved = await resolveObsidianVault({});
    expect(resolved.vaultPath).toBe(path.resolve(fallbackVault));
    expect(resolved.vaultName).toBe('Obsidian Vault');
  });

  it('throws ObsidianVaultNotFoundError when no vault exists', async () => {
    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    await expect(resolveObsidianVault({})).rejects.toBeInstanceOf(ObsidianVaultNotFoundError);
  });

  it('returns imported: false for files already inside the vault without copying', async () => {
    const notePath = path.join(vaultDir, 'Notes', 'My Note.md');
    await fs.mkdir(path.dirname(notePath), { recursive: true });
    await fs.writeFile(notePath, '# Hello');

    const config: DaemonConfig = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'tok',
      projectsRoot,
      obsidianVaultPath: vaultDir,
      obsidianVaultName: 'My Vault',
    };

    const res = await openInObsidian(
      { path: `file://${encodeURI(notePath)}#L10-L12` },
      config,
    );

    expect(res.imported).toBe(false);
    expect(res.vault).toBe('My Vault');
    expect(res.vaultFile).toBe('Notes/My Note.md');
    expect(res.uri).toBe(
      `obsidian://open?vault=${encodeURIComponent('My Vault')}&file=${encodeURIComponent('Notes/My Note.md')}`,
    );
  });

  it('imports external markdown files preserving project-relative subpaths and derives folder from projectsRoot', async () => {
    const projectFile = path.join(projectsRoot, 'other', 'docs', 'design plan.md');
    await fs.mkdir(path.dirname(projectFile), { recursive: true });
    await fs.writeFile(projectFile, '# Design');

    const config: DaemonConfig = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'tok',
      projectsRoot,
      obsidianVaultPath: vaultDir,
    };

    const res = await openInObsidian({ path: projectFile, project: 'shellgui' }, config);

    expect(res.imported).toBe(true);
    expect(res.vault).toBe('MyVault');
    expect(res.vaultFile).toBe('Progetti/other/docs/design plan.md');
    expect(res.uri).toBe(
      `obsidian://open?vault=MyVault&file=${encodeURIComponent('Progetti/other/docs/design plan.md')}`,
    );

    const copied = await fs.readFile(path.join(vaultDir, res.vaultFile), 'utf8');
    expect(copied).toBe('# Design');
  });

  it('disambiguates files outside projectsRoot using their path relative to homedir', async () => {
    const fileA = path.join(fakeHome, 'dir-a', 'plan.md');
    const fileB = path.join(fakeHome, 'dir-b', 'plan.md');
    await fs.mkdir(path.dirname(fileA), { recursive: true });
    await fs.mkdir(path.dirname(fileB), { recursive: true });
    await fs.writeFile(fileA, '# Plan A');
    await fs.writeFile(fileB, '# Plan B');

    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);

    const config: DaemonConfig = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'tok',
      projectsRoot,
      obsidianVaultPath: vaultDir,
    };

    const resA = await openInObsidian({ path: fileA, project: 'shellgui' }, config);
    const resB = await openInObsidian({ path: fileB, project: 'shellgui' }, config);

    expect(resA.imported).toBe(true);
    expect(resA.vaultFile).toBe('Progetti/Import/dir-a/plan.md');
    expect(resB.imported).toBe(true);
    expect(resB.vaultFile).toBe('Progetti/Import/dir-b/plan.md');
    expect(await fs.readFile(path.join(vaultDir, resA.vaultFile), 'utf8')).toBe('# Plan A');
    expect(await fs.readFile(path.join(vaultDir, resB.vaultFile), 'utf8')).toBe('# Plan B');
  });

  it('preserves project-relative subpaths so README.md and docs/README.md do not collide', async () => {
    const rootReadme = path.join(projectsRoot, 'demo-app', 'README.md');
    const docsReadme = path.join(projectsRoot, 'demo-app', 'docs', 'README.md');
    await fs.mkdir(path.dirname(docsReadme), { recursive: true });
    await fs.writeFile(rootReadme, '# Root README');
    await fs.writeFile(docsReadme, '# Docs README');

    const config: DaemonConfig = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'tok',
      projectsRoot,
      obsidianVaultPath: vaultDir,
    };

    const resRoot = await openInObsidian({ path: rootReadme }, config);
    const resDocs = await openInObsidian({ path: docsReadme }, config);

    expect(resRoot.imported).toBe(true);
    expect(resRoot.vaultFile).toBe('Progetti/demo-app/README.md');
    expect(resDocs.imported).toBe(true);
    expect(resDocs.vaultFile).toBe('Progetti/demo-app/docs/README.md');
    expect(await fs.readFile(path.join(vaultDir, resRoot.vaultFile), 'utf8')).toBe('# Root README');
    expect(await fs.readFile(path.join(vaultDir, resDocs.vaultFile), 'utf8')).toBe('# Docs README');
  });

  it('does not overwrite an existing vault file on re-click (preserves user edits)', async () => {
    const sourceFile = path.join(projectsRoot, 'demo-app', 'notes.md');
    await fs.mkdir(path.dirname(sourceFile), { recursive: true });
    await fs.writeFile(sourceFile, '# Original');

    const config: DaemonConfig = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'tok',
      projectsRoot,
      obsidianVaultPath: vaultDir,
    };

    const first = await openInObsidian({ path: sourceFile }, config);
    expect(first.imported).toBe(true);

    const destPath = path.join(vaultDir, first.vaultFile);
    await fs.writeFile(destPath, '# Edited in Obsidian');
    await fs.writeFile(sourceFile, '# Updated on disk');

    const second = await openInObsidian({ path: sourceFile }, config);
    expect(second.imported).toBe(false);
    expect(second.vaultFile).toBe(first.vaultFile);
    expect(second.uri).toBe(first.uri);
    expect(await fs.readFile(destPath, 'utf8')).toBe('# Edited in Obsidian');
  });

  it('supports plain filesystem paths containing % without percent-decoding errors', async () => {
    const percentFile = path.join(projectsRoot, 'demo-app', '100% plan.md');
    await fs.mkdir(path.dirname(percentFile), { recursive: true });
    await fs.writeFile(percentFile, '# 100%');

    const config: DaemonConfig = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'tok',
      projectsRoot,
      obsidianVaultPath: vaultDir,
    };

    const res = await openInObsidian({ path: percentFile }, config);
    expect(res.imported).toBe(true);
    expect(res.vaultFile).toBe('Progetti/demo-app/100% plan.md');
  });

  it('rejects a .md symlink whose resolved target is not a markdown file', async () => {
    const secretFile = path.join(projectsRoot, 'demo-app', 'secret.env');
    const symlinkFile = path.join(projectsRoot, 'demo-app', 'notes.md');
    await fs.mkdir(path.dirname(secretFile), { recursive: true });
    await fs.writeFile(secretFile, 'SECRET=123');
    await fs.symlink(secretFile, symlinkFile);

    const config: DaemonConfig = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'tok',
      projectsRoot,
      obsidianVaultPath: vaultDir,
    };

    await expect(openInObsidian({ path: symlinkFile }, config)).rejects.toBeInstanceOf(
      ObsidianValidationError,
    );
  });

  it('rejects non-markdown files, relative paths, missing files, and paths outside allowed dirs', async () => {
    const config: DaemonConfig = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'tok',
      projectsRoot,
      obsidianVaultPath: vaultDir,
    };

    await expect(openInObsidian({ path: 'relative/note.md' }, config)).rejects.toBeInstanceOf(
      ObsidianValidationError,
    );
    await expect(openInObsidian({ path: '/etc/passwd' }, config)).rejects.toBeInstanceOf(
      ObsidianValidationError,
    );
    await expect(
      openInObsidian({ path: path.join(projectsRoot, 'missing.md') }, config),
    ).rejects.toBeInstanceOf(ObsidianFileNotFoundError);

    // Markdown file outside homedir, vault, and projectsRoot
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-outside-'));
    try {
      const outsideMd = path.join(outsideDir, 'secret.md');
      await fs.writeFile(outsideMd, '# Outside');
      vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
      await expect(openInObsidian({ path: outsideMd }, config)).rejects.toBeInstanceOf(
        ObsidianValidationError,
      );
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('POST /api/obsidian/open route', () => {
  let tmpDir: string;
  let vaultDir: string;
  let app: FastifyInstance;
  const token = 'obsidian-test-token';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-obs-srv-'));
    vaultDir = path.join(tmpDir, 'vault');
    await fs.mkdir(vaultDir, { recursive: true });
    const sessionManager = new SessionManager({ claude: dummyAdapter, agy: dummyAdapter });
    app = buildServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        authToken: token,
        projectsRoot: tmpDir,
        obsidianVaultPath: vaultDir,
      },
      sessionManager,
      systemMonitor: new SystemMonitor({ statePath: path.join(tmpDir, 'energy.json') }),
    });
  });

  afterEach(async () => {
    await app.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('returns 200 with OpenObsidianResponse for a valid markdown file', async () => {
    const file = path.join(tmpDir, 'alpha', 'notes.md');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '# Notes');

    const res = await app.inject({
      method: 'POST',
      url: '/api/obsidian/open',
      headers: { authorization: `Bearer ${token}` },
      payload: { path: `file://${file}#L1`, project: 'alpha' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.imported).toBe(true);
    expect(body.vault).toBe('vault');
    expect(body.vaultFile).toBe('Progetti/alpha/notes.md');
    expect(body.uri).toContain('obsidian://open?vault=vault&file=');
  });

  it('returns 400 for missing path and non-markdown path, 404 for missing file', async () => {
    const missingBody = await app.inject({
      method: 'POST',
      url: '/api/obsidian/open',
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    expect(missingBody.statusCode).toBe(400);

    const nonMd = await app.inject({
      method: 'POST',
      url: '/api/obsidian/open',
      headers: { authorization: `Bearer ${token}` },
      payload: { path: '/etc/passwd' },
    });
    expect(nonMd.statusCode).toBe(400);

    const notFound = await app.inject({
      method: 'POST',
      url: '/api/obsidian/open',
      headers: { authorization: `Bearer ${token}` },
      payload: { path: path.join(tmpDir, 'does-not-exist.md') },
    });
    expect(notFound.statusCode).toBe(404);
  });
});
