import { afterEach, describe, expect, it, vi } from 'vitest';
import { TillrClient } from '../src/client.js';
import type { ScheduleStreamEvent } from '../src/protocol.js';

class MockSocket {
  readyState = 1;
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(readonly url: string) {}
  close() {}
}

describe('schedules client', () => {
  afterEach(() => vi.useRealTimers());

  function makeClient() {
    const sockets: MockSocket[] = [];
    const requests: Array<{ url: string; method?: string; body?: string }> = [];
    const client = new TillrClient({ host: '127.0.0.1', port: 4200, token: 'tok' }, {
      reconnectDelayMs: 10,
      wsFactory: (url) => {
        const s = new MockSocket(url);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
      fetchImpl: (async (url: string, init?: RequestInit) => {
        requests.push({ url, method: init?.method, body: init?.body as string | undefined });
        if (url.endsWith('/api/auth/ticket')) {
          return new Response(JSON.stringify({ ticket: 'sched-ticket', expiresInMs: 60_000 }), { status: 201 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    return { client, sockets, requests };
  }

  it('calls all schedule REST endpoints with expected methods and paths', async () => {
    const { client, requests } = makeClient();
    await client.listSchedules();
    await client.getSchedule('a/b');
    await client.createSchedule({
      name: 'Build',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: '/tmp', command: 'echo ok' },
    });
    await client.updateSchedule('a/b', { name: 'Build v2' });
    await client.pauseSchedule('a/b');
    await client.resumeSchedule('a/b');
    await client.runScheduleNow('a/b');
    await client.getScheduleRuns('a/b');
    await client.getScheduleHeldIssues('a/b');
    await client.releaseScheduleHeldIssue('a/b', 42);
    await client.releaseScheduleHeldIssue('a/b', 42, { confirmUnpublished: true });
    await client.deleteSchedule('a/b');

    expect(requests.map((r) => [r.method ?? 'GET', new URL(r.url).pathname])).toEqual([
      ['GET', '/api/schedules'],
      ['GET', '/api/schedules/a%2Fb'],
      ['POST', '/api/schedules'],
      ['PATCH', '/api/schedules/a%2Fb'],
      ['POST', '/api/schedules/a%2Fb/pause'],
      ['POST', '/api/schedules/a%2Fb/resume'],
      ['POST', '/api/schedules/a%2Fb/run'],
      ['GET', '/api/schedules/a%2Fb/runs'],
      ['GET', '/api/schedules/a%2Fb/held-issues'],
      ['POST', '/api/schedules/a%2Fb/held-issues/42/release'],
      ['POST', '/api/schedules/a%2Fb/held-issues/42/release'],
      ['DELETE', '/api/schedules/a%2Fb'],
    ]);
    expect(requests[9].body).toBe('{}');
    expect(requests[10].body).toBe('{"confirmUnpublished":true}');
  });

  it('looks up the GitHub repos of a folder', async () => {
    const { client, requests } = makeClient();
    await client.listScheduleGithubRepos('/home/me/a project&x');
    expect(requests[0].method ?? 'GET').toBe('GET');
    expect(requests[0].url).toContain('/api/schedules/github-repos?cwd=%2Fhome%2Fme%2Fa%20project%26x');
  });

  it('exposes structured error code on release conflict responses', async () => {
    const client = new TillrClient(
      { host: '127.0.0.1', port: 4200, token: 'tok' },
      {
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              error: 'Worktree has uncommitted or unpushed work; confirmation required to release',
              code: 'unpublished_work_confirmation_required',
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } },
          )) as unknown as typeof fetch,
      },
    );
    await expect(client.releaseScheduleHeldIssue('a', 7)).rejects.toMatchObject({
      status: 409,
      code: 'unpublished_work_confirmation_required',
    });
  });

  it('exposes structured error code and detail from non-2xx responses', async () => {
    const client = new TillrClient(
      { host: '127.0.0.1', port: 4200, token: 'tok' },
      {
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              error: 'No eligible open issues (checked 6, skipped 6)',
              code: 'no_eligible_issues',
              detail: '6 with an open PR',
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } },
          )) as unknown as typeof fetch,
      },
    );
    await expect(client.runScheduleNow('a')).rejects.toMatchObject({
      message: 'No eligible open issues (checked 6, skipped 6)',
      status: 409,
      code: 'no_eligible_issues',
      detail: '6 with an open PR',
    });
  });

  it('streams events and does not emit duplicate reconnecting status on retry', async () => {
    vi.useFakeTimers();
    const { client, sockets, requests } = makeClient();
    const events: ScheduleStreamEvent[] = [];
    const statuses: string[] = [];

    const stream = client.connectSchedulesStream({
      onEvent: (ev) => events.push(ev),
      onStatus: (s) => statuses.push(s),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(requests[0].body).toBe('{"purpose":"schedules"}');
    expect(sockets[0].url).toContain('/api/schedules/stream?ticket=sched-ticket');

    sockets[0].onopen?.();
    sockets[0].onmessage?.({ data: JSON.stringify({ type: 'snapshot', jobs: [] }) });
    expect(events).toEqual([{ type: 'snapshot', jobs: [] }]);

    // Drop connection -> single 'reconnecting' emitted when retrying
    sockets[0].onclose?.();
    await vi.advanceTimersByTimeAsync(20);
    expect(sockets).toHaveLength(2);
    expect(statuses).toEqual(['connecting', 'connected', 'reconnecting']);

    sockets[1].onopen?.();
    expect(statuses).toEqual(['connecting', 'connected', 'reconnecting', 'connected']);

    stream.close();
    expect(statuses.at(-1)).toBe('closed');
  });
});
