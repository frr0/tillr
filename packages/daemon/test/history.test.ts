import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  listAgyConversations,
  readAgyConversation,
  listClaudeConversations,
  readClaudeConversation,
  listAllConversations,
} from '../src/history/index.js';
import { findClaudeResumeMessageId } from '../src/history/claudeHistory.js';

describe('conversation history readers', () => {
  let tmpDir: string;
  let brainDir: string;
  let claudeDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-hist-'));
    brainDir = path.join(tmpDir, 'brain');
    claudeDir = path.join(tmpDir, 'claude-projects');

    // Create agy fixture
    const agyLogs = path.join(brainDir, 'agy-conv-1', '.system_generated', 'logs');
    await fs.mkdir(agyLogs, { recursive: true });
    await fs.writeFile(
      path.join(agyLogs, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-14T09:00:00Z',
          content:
            '<USER_REQUEST>\nFix the login bug in auth.ts\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-14T09:00:00+01:00.\n</ADDITIONAL_METADATA>',
        }),
        '{not valid json at all',
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-14T09:00:05Z',
          thinking: 'Let me inspect auth.ts',
          tool_calls: [
            { name: 'read_file', args: { Path: '/home/user/projects/shellgui/auth.ts' } },
            { name: 'read_file', args: { Path: '/home/user/projects/shellgui/user.ts' } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          created_at: '2026-12-14T09:00:06Z',
          content: 'export const ok = true;',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          created_at: '2026-12-14T09:00:07Z',
          content: 'export const user = true;',
        }),
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-14T09:00:10Z',
          content: 'I fixed the login bug.',
        }),
      ].join('\n') + '\n',
    );

    // Create claude fixture
    const claudeProj = path.join(claudeDir, '-home-user-projects-demo');
    await fs.mkdir(claudeProj, { recursive: true });
    await fs.writeFile(
      path.join(claudeProj, 'claude-conv-1.jsonl'),
      [
        JSON.stringify({ type: 'mode', mode: 'auto', sessionId: 'claude-conv-1' }),
        JSON.stringify({
          type: 'user',
          isMeta: true,
          cwd: '/home/user/projects/demo',
          timestamp: '2026-12-14T09:59:59Z',
          message: { role: 'user', content: 'INTERNAL META CAVEAT' },
        }),
        'truncated json {',
        JSON.stringify({
          type: 'user',
          cwd: '/home/user/projects/demo',
          timestamp: '2026-12-14T10:00:00Z',
          message: { role: 'user', content: 'Add unit tests for parser' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-14T10:00:04Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Checking parser.ts now.' },
              { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'parser.ts' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-14T10:00:05Z',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu1', content: 'function parse() {}' },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-14T10:00:10Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Tests added!' }],
          },
        }),
      ].join('\n') + '\n',
    );

    // Create a utility /usage claude session that must be hidden from the list
    await fs.writeFile(
      path.join(claudeProj, 'claude-usage-noise.jsonl'),
      JSON.stringify({
        type: 'user',
        cwd: '/home/user/projects/shellgui/packages/daemon',
        timestamp: '2026-12-14T11:00:00Z',
        message: {
          role: 'user',
          content: '<command-name>/usage</command-name> <command-message>usage</command-message>',
        },
      }) + '\n',
    );
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('lists and reads agy conversations while skipping malformed JSON lines', async () => {
    const list = await listAgyConversations(brainDir, new Set(), '/home/user/projects');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'agy-conv-1',
      agent: 'agy',
      title: 'Fix the login bug in auth.ts',
      cwd: '/home/user/projects/shellgui',
    });

    const msgs = await readAgyConversation('agy-conv-1', brainDir);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(msgs[0].text).toBe('Fix the login bug in auth.ts');
    expect(msgs[1].text).toBe('I fixed the login bug.');
    expect(msgs[1].thinking).toContain('Let me inspect auth.ts');
    expect(msgs[1].toolCalls?.[0]).toMatchObject({
      name: 'read_file',
      input: { Path: '/home/user/projects/shellgui/auth.ts' },
      output: 'export const ok = true;',
      status: 'done',
    });
    expect(msgs[1].toolCalls?.[1]).toMatchObject({
      name: 'read_file',
      input: { Path: '/home/user/projects/shellgui/user.ts' },
      output: 'export const user = true;',
      status: 'done',
    });
    expect(msgs[1].parts).toEqual([
      { type: 'tool', toolId: 'tc-1-0' },
      { type: 'tool', toolId: 'tc-1-1' },
      { type: 'text', text: 'I fixed the login bug.' },
    ]);
  });

  it('rejects path traversal in conversation IDs', async () => {
    expect(await readAgyConversation('../escape', brainDir)).toEqual([]);
    expect(await readClaudeConversation('../../etc/passwd', claudeDir)).toEqual([]);
  });

  it('hides background task notifications from claude history', async () => {
    const file = path.join(claudeDir, '-home-user-projects-demo', 'claude-bg.jsonl');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const user = (content: string, origin?: object) =>
      JSON.stringify({ type: 'user', origin, message: { role: 'user', content } });
    await fs.writeFile(
      file,
      [
        user('real question'),
        user('<task-notification>done</task-notification>', { kind: 'task-notification' }),
      ].join('\n'),
    );
    const msgs = await readClaudeConversation('claude-bg', claudeDir);
    expect(msgs.map((m) => m.text)).toEqual(['real question']);
  });

  it('lists and reads claude conversations while skipping metadata and malformed lines', async () => {
    const list = await listClaudeConversations(claudeDir);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'claude-conv-1',
      agent: 'claude',
      title: 'Add unit tests for parser',
      cwd: '/home/user/projects/demo',
    });

    const msgs = await readClaudeConversation('claude-conv-1', claudeDir);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant']);
    expect(msgs[0].text).toBe('Add unit tests for parser');
    expect(msgs[1].toolCalls?.[0]).toMatchObject({
      id: 'tu1',
      name: 'Read',
      output: 'function parse() {}',
      status: 'done',
    });
    expect(msgs[1].parts).toEqual([
      { type: 'text', text: 'Checking parser.ts now.' },
      { type: 'tool', toolId: 'tu1' },
    ]);
    expect(msgs[2].text).toBe('Tests added!');
  });

  it('merges and filters all conversations by agent', async () => {
    const opencodeDbPath = path.join(os.tmpdir(), 'no-such-opencode.db');
    const all = await listAllConversations({ brainDir, claudeProjectsDir: claudeDir, opencodeDbPath });
    expect(all).toHaveLength(2);

    const onlyClaude = await listAllConversations({
      agent: 'claude',
      brainDir,
      claudeProjectsDir: claudeDir,
    });
    expect(onlyClaude).toHaveLength(1);
    expect(onlyClaude[0].agent).toBe('claude');
  });

  it('uses mtime/size cache while refreshing running state and invalidating on file updates', async () => {
    const first = await listAllConversations({
      brainDir,
      claudeProjectsDir: claudeDir,
      projectsRoot: '/home/user/projects',
      activeIds: new Set(['agy-conv-1']),
    });
    expect(first.find((c) => c.id === 'agy-conv-1')?.running).toBe(true);
    expect(first.find((c) => c.id === 'claude-conv-1')?.running).toBe(false);

    // Second call with different activeIds must reflect updated running state on cache hit
    const second = await listAllConversations({
      brainDir,
      claudeProjectsDir: claudeDir,
      projectsRoot: '/home/user/projects',
      activeIds: new Set(['claude-conv-1']),
    });
    expect(second.find((c) => c.id === 'agy-conv-1')?.running).toBe(false);
    expect(second.find((c) => c.id === 'claude-conv-1')?.running).toBe(true);

    // Appending a new line invalidates the cache and updates updatedAt
    const agyFile = path.join(brainDir, 'agy-conv-1', '.system_generated', 'logs', 'transcript.jsonl');
    await fs.appendFile(
      agyFile,
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-14T12:00:00Z',
        content: 'Follow-up reply.',
      }) + '\n',
    );
    const third = await listAgyConversations(brainDir, new Set(), '/home/user/projects');
    expect(third[0].updatedAt).toBe('2026-12-14T12:00:00Z');
  });

  it('finds Claude rewind messages by real prompt text and entry UUID, excluding tool results and compact summaries', async () => {
    const project = path.join(claudeDir, 'project');
    await fs.mkdir(project, { recursive: true });
    const entry = (type: string, uuid: string, content: unknown, extra: object = {}) => ({
      type,
      uuid,
      ...extra,
      message: { id: `message-id-${uuid}`, content },
    });
    const transcript = [
      entry('user', 'user-1', 'repeat prompt'),
      entry('assistant', 'assistant-1', 'answer'),
      entry('user', 'tool-only', [{ type: 'tool_result', content: 'repeat prompt' }]),
      entry('user', 'compact', 'repeat prompt', { isCompactSummary: true }),
      entry('assistant', 'assistant-2', 'answer'),
      entry('user', 'user-2', [{ type: 'tool_result', content: 'ignored' }, { type: 'text', text: 'repeat prompt' }]),
      entry('assistant', 'assistant-3', 'answer'),
      entry('user', 'user-3', 'repeat prompt'),
    ];
    await fs.writeFile(path.join(project, 'conv-rewind.jsonl'), transcript.map((line) => JSON.stringify(line)).join('\n'));

    expect(await findClaudeResumeMessageId('conv-rewind', ['repeat prompt', 'repeat prompt'], 1, claudeDir)).toEqual({
      messageId: 'assistant-2',
      firstPrompt: false,
    });
    expect(await findClaudeResumeMessageId('conv-rewind', ['repeat prompt', 'repeat prompt', 'repeat prompt'], 2, claudeDir)).toEqual({
      messageId: 'assistant-3',
      firstPrompt: false,
    });
    expect(await findClaudeResumeMessageId('conv-rewind', ['missing'], 0, claudeDir)).toBeNull();
  });

  it('propagates parent_tool_use_id onto ToolCallBlock entries in claude history', async () => {
    const file = path.join(claudeDir, '-home-user-projects-demo', 'claude-parent-tool.jsonl');
    const lines = [
      { type: 'user', message: { content: 'go' }, timestamp: '2026-01-01T00:00:00Z' },
      {
        type: 'assistant',
        timestamp: '2026-01-01T00:00:01Z',
        message: { content: [{ type: 'tool_use', id: 'main-1', name: 'Agent', input: { prompt: 'scan' } }] },
      },
      {
        type: 'assistant',
        parent_tool_use_id: 'main-1',
        timestamp: '2026-01-01T00:00:02Z',
        message: { content: [{ type: 'tool_use', id: 'child-1', name: 'Read', input: { file_path: 'a.ts' } }] },
      },
      {
        type: 'user',
        parent_tool_use_id: 'main-1',
        timestamp: '2026-01-01T00:00:03Z',
        message: { content: [{ type: 'tool_result', tool_use_id: 'child-1', content: 'ok' }] },
      },
    ];
    await fs.writeFile(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const msgs = await readClaudeConversation('claude-parent-tool', claudeDir);
    const mainTool = msgs[1].toolCalls?.[0];
    const childTool = msgs[2].toolCalls?.[0];
    expect(mainTool).not.toHaveProperty('parentToolUseId');
    expect(childTool).toMatchObject({ id: 'child-1', parentToolUseId: 'main-1', output: 'ok', status: 'done' });
  });

  it('infers the General folder for agy chats that mention it more than any project', async () => {
    const general = path.join(tmpDir, 'General');
    const logs = path.join(brainDir, 'agy-general', '.system_generated', 'logs');
    await fs.mkdir(logs, { recursive: true });
    await fs.writeFile(
      path.join(logs, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', content: `List the files in ${general}` }) + '\n',
    );
    const root = '/home/user/projects';
    const list = await listAgyConversations(brainDir, new Set(), root, general);
    expect(list.find((c) => c.id === 'agy-general')?.cwd).toBe(general);
    expect(list.find((c) => c.id === 'agy-conv-1')?.cwd).toBe(`${root}/shellgui`);
  });

  it('matches JSON-escaped Windows backslashes when inferring project and General folders', async () => {
    const winRoot = 'C:\\Users\\demo\\projects';
    const winGeneral = 'C:\\Users\\demo\\AppData\\Local\\tillr\\General';
    const generalLogs = path.join(brainDir, 'agy-general-win', '.system_generated', 'logs');
    await fs.mkdir(generalLogs, { recursive: true });
    await fs.writeFile(
      path.join(generalLogs, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', content: `List the files in ${winGeneral}` }) + '\n',
    );
    const projLogs = path.join(brainDir, 'agy-proj-win', '.system_generated', 'logs');
    await fs.mkdir(projLogs, { recursive: true });
    await fs.writeFile(
      path.join(projLogs, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: `Check ${winRoot}\\my-app\\src\\index.ts and ${winRoot}\\my-app\\README.md` }),
        JSON.stringify({ type: 'USER_INPUT', content: `Also mention ${winGeneral}` }),
      ].join('\n') + '\n',
    );
    const list = await listAgyConversations(brainDir, new Set(), winRoot, winGeneral);
    expect(list.find((c) => c.id === 'agy-general-win')?.cwd).toBe(winGeneral);
    expect(list.find((c) => c.id === 'agy-proj-win')?.cwd).toBe('C:\\Users\\demo\\projects\\my-app');
  });
});
