import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  KeepAwakeController,
  type KeepAwakeSpawnFn,
} from '../src/keepAwake.js';

class FakeChild extends EventEmitter {
  stdin = { end: vi.fn() };
  stderr = new EventEmitter();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killSignals: Array<NodeJS.Signals | number | undefined> = [];
  autoExitOnKill = true;

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal);
    if (this.autoExitOnKill && this.exitCode === null && this.signalCode === null) {
      this.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
      queueMicrotask(() => {
        this.emit('exit', null, this.signalCode);
        this.emit('close', null, this.signalCode);
      });
    }
    return true;
  }

  triggerExit(code: number | null, signal: NodeJS.Signals | null = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

function makeSpawnMock() {
  const spawned: Array<{
    command: string;
    args: string[];
    options: { stdio: ['pipe', 'ignore', 'pipe'] };
    child: FakeChild;
  }> = [];
  const spawnFn: KeepAwakeSpawnFn = (command, args, options) => {
    const child = new FakeChild();
    spawned.push({ command, args, options, child });
    return child as unknown as ChildProcess;
  };
  return { spawned, spawnFn };
}

describe('KeepAwakeController', () => {
  it('starts and stops on linux with systemd-inhibit', async () => {
    const { spawned, spawnFn } = makeSpawnMock();
    const controller = new KeepAwakeController({
      platform: 'linux',
      spawnFn,
      startupGraceMs: 15,
      killTimeoutMs: 50,
    });

    expect(controller.getStatus()).toEqual({
      enabled: false,
      active: false,
      supported: true,
      backend: 'systemd-inhibit',
    });

    const on = await controller.setEnabled(true);
    expect(on).toEqual({
      enabled: true,
      active: true,
      supported: true,
      backend: 'systemd-inhibit',
    });
    expect(spawned).toHaveLength(1);
    expect(spawned[0].command).toBe('systemd-inhibit');
    expect(spawned[0].options).toEqual({ stdio: ['pipe', 'ignore', 'pipe'] });
    expect(spawned[0].args).toEqual([
      '--what=sleep:idle',
      '--who=tillr',
      '--why=Keep awake enabled in tillr',
      '--mode=block',
      'cat',
    ]);

    // Calling setEnabled(true) again while active does not spawn a second process.
    const stillOn = await controller.setEnabled(true);
    expect(stillOn.active).toBe(true);
    expect(spawned).toHaveLength(1);

    const off = await controller.setEnabled(false);
    expect(off).toEqual({
      enabled: false,
      active: false,
      supported: true,
      backend: 'systemd-inhibit',
    });
    expect(spawned[0].child.stdin.end).toHaveBeenCalledTimes(1);
    expect(spawned[0].child.killSignals).toEqual(['SIGTERM']);
  });

  it('starts and stops on darwin with caffeinate', async () => {
    const { spawned, spawnFn } = makeSpawnMock();
    const controller = new KeepAwakeController({
      platform: 'darwin',
      spawnFn,
      startupGraceMs: 15,
      killTimeoutMs: 50,
    });

    const status = await controller.setEnabled(true);
    expect(status).toEqual({
      enabled: true,
      active: true,
      supported: true,
      backend: 'caffeinate',
    });
    expect(spawned[0].command).toBe('caffeinate');
    expect(spawned[0].args).toEqual(['-i', '-s', '-w', String(process.pid)]);

    await controller.dispose();
    expect(spawned[0].child.killSignals).toEqual(['SIGTERM']);
  });

  it('starts and stops on win32 with powershell', async () => {
    const { spawned, spawnFn } = makeSpawnMock();
    const controller = new KeepAwakeController({
      platform: 'win32',
      spawnFn,
      startupGraceMs: 15,
      killTimeoutMs: 50,
    });

    const status = await controller.setEnabled(true);
    expect(status).toEqual({
      enabled: true,
      active: true,
      supported: true,
      backend: 'powershell',
    });
    expect(spawned[0].command).toBe('powershell');
    expect(spawned[0].args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(spawned[0].args[3]).toContain(`'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'`);
    expect(spawned[0].args[3]).toContain('SetThreadExecutionState(2147483649)');

    await controller.dispose();
    expect(spawned[0].child.killSignals).toEqual(['SIGTERM']);
  });

  it('returns unsupported status on unknown platforms without spawning', async () => {
    const { spawned, spawnFn } = makeSpawnMock();
    const controller = new KeepAwakeController({
      platform: 'freebsd',
      spawnFn,
      startupGraceMs: 15,
    });

    expect(controller.getStatus()).toEqual({
      enabled: false,
      active: false,
      supported: false,
    });

    const status = await controller.setEnabled(true);
    expect(status).toEqual({
      enabled: false,
      active: false,
      supported: false,
      error: 'Keep awake is not supported on this platform',
    });
    expect(spawned).toHaveLength(0);
  });

  it('handles spawn error (ENOENT) during startup', async () => {
    const spawnFn: KeepAwakeSpawnFn = () => {
      const child = new FakeChild();
      queueMicrotask(() => {
        const err = Object.assign(new Error('spawn systemd-inhibit ENOENT'), { code: 'ENOENT' });
        child.emit('error', err);
      });
      return child as unknown as ChildProcess;
    };

    const controller = new KeepAwakeController({
      platform: 'linux',
      spawnFn,
      startupGraceMs: 100,
    });

    const status = await controller.setEnabled(true);
    expect(status.enabled).toBe(false);
    expect(status.active).toBe(false);
    expect(status.error).toContain('ENOENT');
  });

  it('handles early non-zero close after stderr is flushed during startup', async () => {
    const spawnFn: KeepAwakeSpawnFn = () => {
      const child = new FakeChild();
      queueMicrotask(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
        // Simulate stderr arriving between exit and close.
        child.stderr.emit('data', Buffer.from('Failed to inhibit: Access denied\n'));
        child.emit('close', 1, null);
      });
      return child as unknown as ChildProcess;
    };

    const controller = new KeepAwakeController({
      platform: 'linux',
      spawnFn,
      startupGraceMs: 100,
    });

    const status = await controller.setEnabled(true);
    expect(status.enabled).toBe(false);
    expect(status.active).toBe(false);
    expect(status.error).toBe('Failed to inhibit: Access denied');
  });

  it('handles unexpected runtime exit after startup', async () => {
    const { spawned, spawnFn } = makeSpawnMock();
    const controller = new KeepAwakeController({
      platform: 'linux',
      spawnFn,
      startupGraceMs: 15,
    });

    const on = await controller.setEnabled(true);
    expect(on.active).toBe(true);

    spawned[0].child.stderr.emit('data', Buffer.from('inhibitor dropped'));
    spawned[0].child.triggerExit(2);

    expect(controller.getStatus()).toEqual({
      enabled: false,
      active: false,
      supported: true,
      backend: 'systemd-inhibit',
      error: 'inhibitor dropped',
    });
  });

  it('serializes rapid toggles without leaking child processes', async () => {
    const { spawned, spawnFn } = makeSpawnMock();
    const controller = new KeepAwakeController({
      platform: 'linux',
      spawnFn,
      startupGraceMs: 15,
      killTimeoutMs: 50,
    });

    const results = await Promise.all([
      controller.setEnabled(true),
      controller.setEnabled(false),
      controller.setEnabled(true),
      controller.setEnabled(false),
    ]);

    expect(results[results.length - 1].enabled).toBe(false);
    expect(results[results.length - 1].active).toBe(false);
    for (const { child } of spawned) {
      expect(child.killSignals).toContain('SIGTERM');
    }
  });

  it('falls back to SIGKILL if child ignores SIGTERM and dispose is idempotent', async () => {
    const { spawned, spawnFn } = makeSpawnMock();
    const spySpawn: KeepAwakeSpawnFn = (command, args, opts) => {
      const child = spawnFn(command, args, opts);
      spawned[spawned.length - 1].child.autoExitOnKill = false;
      return child;
    };
    const controller = new KeepAwakeController({
      platform: 'linux',
      spawnFn: spySpawn,
      startupGraceMs: 15,
      killTimeoutMs: 25,
    });

    await controller.setEnabled(true);
    const killSpy = vi.spyOn(spawned[0].child, 'kill');

    await controller.dispose();
    expect(killSpy).toHaveBeenCalledWith('SIGTERM');
    expect(killSpy).toHaveBeenCalledWith('SIGKILL');
    expect(controller.getStatus()).toEqual({
      enabled: false,
      active: false,
      supported: true,
      backend: 'systemd-inhibit',
    });

    // Idempotent second dispose
    await controller.dispose();
    expect(killSpy).toHaveBeenCalledTimes(2);
  });
});
