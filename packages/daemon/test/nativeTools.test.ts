import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PermissionPolicy, StreamEventPayload } from '@tillr/shared';
import { TillrMcpHost } from '../src/tillrMcp/host.js';
import { MAX_READ_BYTES, runFsTool } from '../src/native/fsTools.js';
import { compositeToolExecutor, fsShellToolExecutor } from '../src/native/permissionGate.js';
import { MAX_BASH_OUTPUT_CHARS, runBash } from '../src/native/shellTool.js';

const sig = () => new AbortController().signal;
let dir: string;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'native-tools-')));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('fs tools', () => {
  it('Read resolves relative paths, numbers lines, honours offset/limit', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'one\ntwo\nthree\nfour');
    const r = await runFsTool(dir, 'Read', { file_path: 'a.txt', offset: 2, limit: 2 }, sig());
    expect(r.isError).toBe(false);
    expect(r.output).toContain('2\ttwo\n3\tthree');
    expect(r.output).toContain('offset=4');
    expect(r.output).not.toContain('one');
  });

  it('Read caps size and rejects binary and missing files', async () => {
    const lines = Array.from({ length: 20000 }, (_, i) => `line-${i + 1} ${'y'.repeat(40)}`);
    await fs.writeFile(path.join(dir, 'big.txt'), lines.join('\n'));
    const big = await runFsTool(dir, 'Read', { file_path: 'big.txt' }, sig());
    expect(big.output.length).toBeLessThan(MAX_READ_BYTES + 1000);
    expect(big.output).toContain('more lines follow');
    const deep = await runFsTool(dir, 'Read', { file_path: 'big.txt', offset: 19990, limit: 3 }, sig());
    expect(deep.output).toBe(
      ['19990', '19991', '19992'].map((n) => `${n}\tline-${n} ${'y'.repeat(40)}`).join('\n') + '\n[more lines follow; continue with offset=19993]',
    );
    const last = await runFsTool(dir, 'Read', { file_path: 'big.txt', offset: 20000 }, sig());
    expect(last.output).toBe(`20000\tline-20000 ${'y'.repeat(40)}`);
    await fs.writeFile(path.join(dir, 'b.bin'), Buffer.from([1, 0, 2]));
    expect((await runFsTool(dir, 'Read', { file_path: 'b.bin' }, sig())).isError).toBe(true);
    expect((await runFsTool(dir, 'Read', { file_path: 'nope' }, sig())).isError).toBe(true);
  });

  it('Write creates parents; Edit needs a unique match unless replace_all', async () => {
    const w = await runFsTool(dir, 'Write', { file_path: 'sub/d/f.txt', content: 'foo bar foo' }, sig());
    expect(w.isError).toBe(false);
    const f = path.join(dir, 'sub/d/f.txt');
    const amb = await runFsTool(dir, 'Edit', { file_path: f, old_string: 'foo', new_string: 'x' }, sig());
    expect(amb.isError).toBe(true);
    expect(amb.output).toContain('2 times');
    expect((await runFsTool(dir, 'Edit', { file_path: f, old_string: 'zzz', new_string: 'x' }, sig())).isError).toBe(true);
    expect((await runFsTool(dir, 'Edit', { file_path: f, old_string: 'bar', new_string: 'baz' }, sig())).isError).toBe(false);
    expect(await fs.readFile(f, 'utf8')).toBe('foo baz foo');
    await runFsTool(dir, 'Edit', { file_path: f, old_string: 'foo', new_string: '$&', replace_all: true }, sig());
    expect(await fs.readFile(f, 'utf8')).toBe('$& baz $&');
  });

  it('Glob and Grep skip node_modules/.git and respect filters', async () => {
    await fs.mkdir(path.join(dir, 'src'));
    await fs.mkdir(path.join(dir, 'node_modules'));
    await fs.writeFile(path.join(dir, 'src/a.ts'), 'const Hello = 1;\n');
    await fs.writeFile(path.join(dir, 'src/b.md'), 'hello\n');
    await fs.writeFile(path.join(dir, 'node_modules/c.ts'), 'hello\n');
    const g = await runFsTool(dir, 'Glob', { pattern: 'src/**/*.ts' }, sig());
    expect(g.output).toBe(path.join(dir, 'src/a.ts'));
    const g2 = await runFsTool(dir, 'Glob', { pattern: '*.ts' }, sig());
    expect(g2.output).toBe(path.join(dir, 'src/a.ts'));
    const gr = await runFsTool(dir, 'Grep', { pattern: 'hello', '-i': true }, sig());
    expect(gr.output.split('\n')).toHaveLength(2);
    const gf = await runFsTool(dir, 'Grep', { pattern: 'hello', '-i': true, glob: '*.md' }, sig());
    expect(gf.output).toBe(`${path.join(dir, 'src/b.md')}:1:hello`);
    expect((await runFsTool(dir, 'Grep', { pattern: '(' }, sig())).isError).toBe(true);
    expect((await runFsTool(dir, 'Grep', { pattern: 'nomatch' }, sig())).output).toBe('No matches.');
  });
});

describe('Bash tool', () => {
  // POSIX-only by nature: bash tool, process groups, O_NOFOLLOW symlinks
  it.skipIf(process.platform === 'win32')('runs in the workspace and reports exit code and streams', async () => {
    const r = await runBash(dir, { command: 'pwd; echo err >&2; exit 3' }, sig());
    expect(r.isError).toBe(true);
    expect(r.output).toContain('exit code: 3');
    expect(r.output).toContain(dir);
    expect(r.output).toContain('stderr:\nerr');
    expect((await runBash(dir, { command: 'echo ok' }, sig())).isError).toBe(false);
  });

  it('keeps the real tail of long output and reports the dropped count', async () => {
    const r = await runBash(dir, { command: 'seq 1 100000; echo THE-END' }, sig());
    expect(r.output).toContain('THE-END');
    expect(r.output).toMatch(/\[\.\.\. \d+ characters truncated \.\.\.\]/);
    expect(r.output).toContain('1\n2\n');
  });

  it('truncates long output', async () => {
    const r = await runBash(dir, { command: 'head -c 100000 /dev/zero | tr "\\0" a' }, sig());
    expect(r.output).toContain('truncated');
    expect(r.output.length).toBeLessThan(MAX_BASH_OUTPUT_CHARS + 500);
  });

  // POSIX-only by nature: bash tool, process groups, O_NOFOLLOW symlinks
  it.skipIf(process.platform === 'win32')('kills on timeout and on abort (whole process group)', async () => {
    const t = await runBash(dir, { command: 'sleep 30', timeout: 200 }, sig());
    expect(t.isError).toBe(true);
    expect(t.output).toContain('Timed out');
    const ac = new AbortController();
    const p = runBash(dir, { command: 'sleep 30 & sleep 30' }, ac.signal);
    setTimeout(() => ac.abort(), 100);
    const a = await p;
    expect(a.output).toContain('Cancelled');
  });
});

describe('fs tool edge cases', () => {
  // POSIX-only by nature: bash tool, process groups, O_NOFOLLOW symlinks
  it.skipIf(process.platform === 'win32')('Glob errors on a missing root; Edit/Read refuse a final symlink (O_NOFOLLOW)', async () => {
    expect((await runFsTool(dir, 'Glob', { pattern: '*', path: 'nope' }, sig())).isError).toBe(true);
    await fs.writeFile(path.join(dir, 't.txt'), 'x');
    await fs.symlink(path.join(dir, 't.txt'), path.join(dir, 'l.txt'));
    expect((await runFsTool(dir, 'Read', { file_path: 'l.txt' }, sig())).isError).toBe(true);
    expect((await runFsTool(dir, 'Write', { file_path: 'l.txt', content: 'y' }, sig())).isError).toBe(true);
  });
});

describe('permission gate', () => {
  let host: TillrMcpHost;
  let events: Array<{ sessionId: string; event: StreamEventPayload }>;

  const setup = (policy: PermissionPolicy) => {
    host.registerSession('s1', { policy, workspace: dir });
    return fsShellToolExecutor(host, 's1', dir);
  };
  const pendingApproval = async () => {
    for (let i = 0; i < 100; i++) {
      const ev = events.find((e) => e.event.type === 'approval_requested')?.event as
        | { requestId: string; sessionGrantable?: boolean }
        | undefined;
      if (ev) return ev;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('no approval requested');
  };

  beforeEach(async () => {
    events = [];
    host = new TillrMcpHost({
      emit: (sessionId, event) => events.push({ sessionId, event }),
      interactiveApprovals: true,
    });
    await host.start();
  });
  afterEach(async () => {
    await host.close();
  });

  it('allows reads and in-workspace writes under the standard preset', async () => {
    const ex = setup({ preset: 'standard' });
    expect((await ex.call('Write', { file_path: 'x.txt', content: 'hi' }, sig())).isError).toBe(false);
    const r = await ex.call('Read', { file_path: 'x.txt' }, sig());
    expect(r.output).toContain('hi');
  });

  it('never writes outside the workspace under strict unless the user approves (denied here)', async () => {
    const ex = setup({ preset: 'strict' });
    const outside = path.join(os.tmpdir(), `native-outside-${process.pid}.txt`);
    const run = ex.call('Write', { file_path: outside, content: 'x' }, sig());
    const req = await pendingApproval();
    host.registry.resolve('s1', req.requestId, { outcome: 'denied', reason: 'outside workspace' });
    const r = await run;
    expect(r.isError).toBe(true);
    expect(r.output).toContain('Permission denied');
    await expect(fs.stat(outside)).rejects.toThrow();
    expect(events.some((e) => e.event.type === 'permission_decided')).toBe(true);
  });

  it('denies sensitive files via policy rules', async () => {
    const ex = setup({ preset: 'standard', rules: [{ effect: 'deny', path: '${workspace}/secret/**', tool: 'Read' }] });
    await fs.mkdir(path.join(dir, 'secret'));
    await fs.writeFile(path.join(dir, 'secret/k'), 'k');
    const r = await ex.call('Read', { file_path: 'secret/k' }, sig());
    expect(r.isError).toBe(true);
    expect(r.output).toContain('Permission denied');
  });

  it('asks the user for an ask-rule: approve runs, deny blocks', async () => {
    const ex = setup({ preset: 'standard', rules: [{ effect: 'ask', tool: 'Bash' }] });
    const run = ex.call('Bash', { command: 'echo hello' }, sig());
    const req = await pendingApproval();
    expect(host.registry.resolve('s1', req.requestId, { outcome: 'approved' })).toBe('ok');
    const r = await run;
    expect(r.isError).toBe(false);
    expect(r.output).toContain('hello');

    events.length = 0;
    const run2 = ex.call('Bash', { command: 'echo nope' }, sig());
    const req2 = await pendingApproval();
    host.registry.resolve('s1', req2.requestId, { outcome: 'denied', reason: 'no thanks' });
    const r2 = await run2;
    expect(r2.isError).toBe(true);
    expect(r2.output).toContain('no thanks');
  });

  it('honours an allow-for-session grant on the next identical call', async () => {
    const ex = setup({ preset: 'standard', rules: [{ effect: 'allow_session', tool: 'Bash', command: 'echo *' }] });
    const run = ex.call('Bash', { command: 'echo one' }, sig());
    const req = await pendingApproval();
    expect(req.sessionGrantable).toBe(true);
    host.registry.resolve('s1', req.requestId, { outcome: 'approved', scope: 'session' });
    expect((await run).isError).toBe(false);
    events.length = 0;
    const again = await ex.call('Bash', { command: 'echo one' }, sig());
    expect(again.isError).toBe(false);
    expect(events.some((e) => e.event.type === 'approval_requested')).toBe(false);
  });

  it('Grep/Glob skip entries denied by policy and say so', async () => {
    const ex = setup({ preset: 'standard', rules: [{ effect: 'deny', path: '${workspace}/secret/**', tool: 'Read' }] });
    await fs.mkdir(path.join(dir, 'secret'));
    await fs.writeFile(path.join(dir, 'secret/k.txt'), 'TOPSECRET');
    await fs.writeFile(path.join(dir, '.env'), 'TOPSECRET');
    await fs.writeFile(path.join(dir, 'ok.txt'), 'TOPSECRET public');
    const g = await ex.call('Grep', { pattern: 'TOPSECRET' }, sig());
    expect(g.output).toContain('ok.txt');
    expect(g.output).not.toContain('secret/k.txt');
    expect(g.output).not.toContain('.env:');
    expect(g.output).toMatch(/\d+ entries skipped by permission policy/);
    const gl = await ex.call('Glob', { pattern: '**/*' }, sig());
    expect(gl.output).not.toContain('secret/k.txt');
    expect(gl.output).not.toContain('.env');
  });

  it('a symlink to a denied file outside the workspace cannot be read', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'native-out-'));
    try {
      await fs.mkdir(path.join(outside, 'keys'));
      await fs.writeFile(path.join(outside, 'keys/id_rsa'), 'PRIVATE');
      await fs.symlink(path.join(outside, 'keys/id_rsa'), path.join(dir, 'innocent.txt'));
      const ex = setup({ preset: 'standard' });
      const r = await ex.call('Read', { file_path: 'innocent.txt' }, sig());
      expect(r.isError).toBe(true);
      expect(r.output).not.toContain('PRIVATE');
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('writing through a symlink to outside the workspace requires approval', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'native-out-'));
    try {
      await fs.symlink(outside, path.join(dir, 'link'));
      const ex = setup({ preset: 'standard' });
      const run = ex.call('Write', { file_path: 'link/pwn.txt', content: 'x' }, sig());
      const req = await pendingApproval();
      host.registry.resolve('s1', req.requestId, { outcome: 'denied', reason: 'no' });
      const r = await run;
      expect(r.isError).toBe(true);
      await expect(fs.stat(path.join(outside, 'pwn.txt'))).rejects.toThrow();
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects empty file_path/path and reports validation errors', async () => {
    const ex = setup({ preset: 'standard' });
    expect((await ex.call('Read', { file_path: '' }, sig())).output).toContain('non-empty');
    expect((await ex.call('Grep', { pattern: 'x', path: '' }, sig())).output).toContain('non-empty');
  });

  it('composite executor routes by tool name and lists all specs', async () => {
    const ex = compositeToolExecutor(
      { specs: () => [{ name: 'helmy', description: '', parameters: {} }], call: async () => ({ output: 'helm', isError: false }) },
      setup({ preset: 'standard' }),
    );
    const names = ex.specs().map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(['helmy', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash']));
    expect((await ex.call('helmy', {}, sig())).output).toBe('helm');
    expect((await ex.call('Nope', {}, sig())).isError).toBe(true);
  });
});
