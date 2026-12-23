import { describe, it, expect } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { WebSocket } from 'ws';
import { vi } from 'vitest';
import { isLoopbackHost, listenExtra, listenExtraWithRetry, selectBindHosts } from '../src/bind.js';

describe('selectBindHosts', () => {
  it('serves loopback plus the configured host', () => {
    expect(selectBindHosts('100.88.1.5', false)).toEqual({ primary: '127.0.0.1', extra: '100.88.1.5' });
  });
  it('local-only ignores the configured host', () => {
    expect(selectBindHosts('100.88.1.5', true)).toEqual({ primary: '127.0.0.1' });
  });
  it('also binds ::1 when configured', () => {
    expect(selectBindHosts('::1', false)).toEqual({ primary: '127.0.0.1', extra: '::1' });
  });
  it('does not duplicate loopback hosts', () => {
    expect(selectBindHosts('127.0.0.1', false)).toEqual({ primary: '127.0.0.1' });
    expect(selectBindHosts('localhost', false)).toEqual({ primary: '127.0.0.1' });
  });
  it('binds wildcard hosts alone', () => {
    expect(selectBindHosts('0.0.0.0', false)).toEqual({ primary: '0.0.0.0' });
  });
  it('detects loopback', () => {
    expect(isLoopbackHost('127.1.2.3')).toBe(true);
    expect(isLoopbackHost('100.1.1.1')).toBe(false);
  });
});

// macOS only routes 127.0.0.1; other 127.x aliases are not configured, so use ::1 there.
const EXTRA_LOOPBACK = process.platform === 'darwin' ? '::1' : '127.0.0.2';
const EXTRA_URL_HOST = EXTRA_LOOPBACK.includes(':') ? `[${EXTRA_LOOPBACK}]` : EXTRA_LOOPBACK;

describe('listenExtra', () => {
  it('forwards http requests and websocket upgrades to the primary server', async () => {
    const app = Fastify();
    await app.register(websocket);
    app.get('/ping', async () => ({ ok: true }));
    app.get('/ws', { websocket: true }, (socket) => {
      socket.on('message', (m) => socket.send(`echo:${m}`));
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    // Same machine: use another loopback address as the "extra" host.
    const extra = await listenExtra(app.server, EXTRA_LOOPBACK, 0);
    expect(extra).not.toBeNull();
    const port = (extra!.address() as AddressInfo).port;

    const body = await new Promise<string>((resolve, reject) => {
      http.get({ host: EXTRA_LOOPBACK, port, path: '/ping' }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => resolve(d));
      }).on('error', reject);
    });
    expect(JSON.parse(body)).toEqual({ ok: true });

    const reply = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://${EXTRA_URL_HOST}:${port}/ws`);
      ws.on('open', () => ws.send('hi'));
      ws.on('message', (m) => {
        resolve(String(m));
        ws.close();
      });
      ws.on('error', reject);
    });
    expect(reply).toBe('echo:hi');

    await new Promise<void>((r) => extra!.close(() => r()));
    await app.close();
  });

  it('warns and resolves null when the host cannot be bound', async () => {
    const warnings: string[] = [];
    const extra = await listenExtra(http.createServer(), '203.0.113.9', 0, (m) => warnings.push(m));
    expect(extra).toBeNull();
    expect(warnings[0]).toMatch(/loopback only/);
  });
});

describe('extra bind behaviour', () => {
  it('applies onRequest auth to HTTP and WS upgrades and copies timeouts', async () => {
    const app = Fastify();
    await app.register(websocket);
    app.addHook('onRequest', async (_req, reply) => {
      reply.code(401).send({ error: 'unauthorized' });
    });
    app.get('/ws', { websocket: true }, () => {});
    await app.listen({ host: '127.0.0.1', port: 0 });
    const extra = (await listenExtra(app.server, EXTRA_LOOPBACK, 0))!;
    expect(extra.requestTimeout).toBe(app.server.requestTimeout);
    expect(extra.keepAliveTimeout).toBe(app.server.keepAliveTimeout);
    const port = (extra.address() as AddressInfo).port;

    const status = await new Promise<number>((resolve, reject) => {
      http.get({ host: EXTRA_LOOPBACK, port, path: '/x' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on('error', reject);
    });
    expect(status).toBe(401);

    const wsStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://${EXTRA_URL_HOST}:${port}/ws`);
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => {});
    });
    expect(wsStatus).toBe(401);
    extra.close();
    extra.closeAllConnections();
    await app.close();
  });

  it('retries in the background with backoff until the bind succeeds, then stops on close', async () => {
    vi.useFakeTimers();
    try {
      const fake = http.createServer();
      const listen = vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(fake);
      const warn = vi.fn();
      const log = vi.fn();
      const handle = listenExtraWithRetry(http.createServer(), '100.1.1.1', 7890, { listen, warn, log });
      await vi.advanceTimersByTimeAsync(0);
      expect(listen).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(listen).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(listen).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(listen).toHaveBeenCalledTimes(3);
      expect(handle.server).toBe(fake);
      expect(log).toHaveBeenCalledOnce();
      await handle.close();
      expect(handle.server).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops retrying after close', async () => {
    vi.useFakeTimers();
    try {
      const listen = vi.fn().mockResolvedValue(null);
      const handle = listenExtraWithRetry(http.createServer(), '100.1.1.1', 7890, { listen, warn: () => {}, log: () => {} });
      await vi.advanceTimersByTimeAsync(0);
      await handle.close();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(listen).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
