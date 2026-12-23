import { describe, it, expect } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { WebSocket } from 'ws';
import { isLoopbackHost, listenExtra, selectBindHosts } from '../src/bind.js';

describe('selectBindHosts', () => {
  it('serves loopback plus the configured host', () => {
    expect(selectBindHosts('100.88.1.5', false)).toEqual({ primary: '127.0.0.1', extra: '100.88.1.5' });
  });
  it('local-only ignores the configured host', () => {
    expect(selectBindHosts('100.88.1.5', true)).toEqual({ primary: '127.0.0.1' });
  });
  it('does not duplicate loopback hosts', () => {
    expect(selectBindHosts('127.0.0.1', false)).toEqual({ primary: '127.0.0.1' });
    expect(selectBindHosts('localhost', false)).toEqual({ primary: '127.0.0.1' });
    expect(selectBindHosts('::1', false)).toEqual({ primary: '127.0.0.1' });
  });
  it('binds wildcard hosts alone', () => {
    expect(selectBindHosts('0.0.0.0', false)).toEqual({ primary: '0.0.0.0' });
  });
  it('detects loopback', () => {
    expect(isLoopbackHost('127.1.2.3')).toBe(true);
    expect(isLoopbackHost('100.1.1.1')).toBe(false);
  });
});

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
    const extra = await listenExtra(app.server, '127.0.0.2', 0);
    expect(extra).not.toBeNull();
    const port = (extra!.address() as AddressInfo).port;

    const body = await new Promise<string>((resolve, reject) => {
      http.get({ host: '127.0.0.2', port, path: '/ping' }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => resolve(d));
      }).on('error', reject);
    });
    expect(JSON.parse(body)).toEqual({ ok: true });

    const reply = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.2:${port}/ws`);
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
