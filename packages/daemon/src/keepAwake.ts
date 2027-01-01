import { spawn, type ChildProcess } from 'node:child_process';
import type { KeepAwakeStatus } from '@tillr/shared';

const MAX_STDERR_CHARS = 500;
const DEFAULT_STARTUP_GRACE_MS = 150;
const DEFAULT_KILL_TIMEOUT_MS = 2000;

export interface KeepAwakeCommand {
  backend: string;
  command: string;
  args: string[];
}

export type KeepAwakeSpawnFn = (
  command: string,
  args: string[],
  options: { stdio: ['pipe', 'ignore', 'pipe'] },
) => ChildProcess;

export interface KeepAwakeControllerOptions {
  platform?: NodeJS.Platform;
  spawnFn?: KeepAwakeSpawnFn;
  startupGraceMs?: number;
  killTimeoutMs?: number;
}

export function resolveKeepAwakeCommand(platform: NodeJS.Platform): KeepAwakeCommand | null {
  switch (platform) {
    case 'linux':
      return {
        backend: 'systemd-inhibit',
        command: 'systemd-inhibit',
        args: [
          '--what=sleep:idle',
          '--who=tillr',
          '--why=Keep awake enabled in tillr',
          '--mode=block',
          'cat',
        ],
      };
    case 'darwin':
      return {
        backend: 'caffeinate',
        command: 'caffeinate',
        args: ['-i', '-s', '-w', String(process.pid)],
      };
    case 'win32':
      return {
        backend: 'powershell',
        command: 'powershell',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Add-Type -Name Win32 -Namespace Native -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'; [Native.Win32]::SetThreadExecutionState(2147483649) | Out-Null; while ($true) { Start-Sleep -Seconds 60 }`,
        ],
      };
    default:
      return null;
  }
}

export class KeepAwakeController {
  private readonly spec: KeepAwakeCommand | null;
  private readonly spawnFn: KeepAwakeSpawnFn;
  private readonly startupGraceMs: number;
  private readonly killTimeoutMs: number;

  private child: ChildProcess | null = null;
  private stoppingChild: ChildProcess | null = null;
  private enabled = false;
  private active = false;
  private error: string | undefined;
  private disposed = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: KeepAwakeControllerOptions = {}) {
    const platform = options.platform ?? process.platform;
    this.spec = resolveKeepAwakeCommand(platform);
    this.spawnFn =
      options.spawnFn ??
      ((command, args, spawnOptions) => spawn(command, args, spawnOptions));
    this.startupGraceMs = options.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS;
    this.killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
  }

  getStatus(): KeepAwakeStatus {
    const status: KeepAwakeStatus = {
      enabled: this.enabled,
      active: this.active,
      supported: this.spec !== null,
    };
    if (this.spec) {
      status.backend = this.spec.backend;
    }
    if (this.error !== undefined) {
      status.error = this.error;
    }
    return status;
  }

  setEnabled(enabled: boolean): Promise<KeepAwakeStatus> {
    return this.enqueue(() => (enabled ? this.enable() : this.disable()));
  }

  dispose(): Promise<void> {
    return this.enqueue(async () => {
      this.disposed = true;
      await this.stopChild();
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async enable(): Promise<KeepAwakeStatus> {
    if (!this.spec) {
      this.enabled = false;
      this.active = false;
      this.error = 'Keep awake is not supported on this platform';
      return this.getStatus();
    }
    if (this.disposed) {
      return this.getStatus();
    }
    if (this.enabled && this.active && this.child) {
      return this.getStatus();
    }

    // Ensure no stale child reference remains before spawning a new one.
    if (this.child) {
      await this.stopChild();
    }

    let child: ChildProcess;
    try {
      child = this.spawnFn(this.spec.command, this.spec.args, {
        stdio: ['pipe', 'ignore', 'pipe'],
      });
    } catch (err) {
      this.enabled = false;
      this.active = false;
      this.error = (err as Error).message || `Failed to spawn ${this.spec.command}`;
      return this.getStatus();
    }

    this.child = child;
    let stderrBuf = '';
    const appendStderr = (chunk: Buffer | string) => {
      if (stderrBuf.length >= MAX_STDERR_CHARS) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrBuf += text.slice(0, MAX_STDERR_CHARS - stderrBuf.length);
    };
    child.stderr?.on('data', appendStderr);

    const startupFailure = await new Promise<string | null>((resolve) => {
      let settled = false;
      const finish = (failure: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off('error', onStartupError);
        child.off('close', onStartupClose);
        resolve(failure);
      };

      const onStartupError = (err: Error) => {
        finish(err.message || `Failed to start ${this.spec!.command}`);
      };

      const onStartupClose = (code: number | null, signal: NodeJS.Signals | null) => {
        const detail = stderrBuf.trim();
        if (detail) {
          finish(detail);
        } else if (signal) {
          finish(`${this.spec!.command} exited with signal ${signal}`);
        } else {
          finish(`${this.spec!.command} exited with code ${code ?? 'unknown'}`);
        }
      };

      const timer = setTimeout(() => {
        finish(null);
      }, this.startupGraceMs);
      timer.unref?.();

      child.once('error', onStartupError);
      child.once('close', onStartupClose);
    });

    if (startupFailure !== null) {
      if (this.child === child) {
        this.child = null;
      }
      this.enabled = false;
      this.active = false;
      this.error = startupFailure;
      return this.getStatus();
    }

    this.enabled = true;
    this.active = true;
    this.error = undefined;

    const onUnexpectedExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.stoppingChild === child || this.child !== child) {
        return;
      }
      this.child = null;
      this.enabled = false;
      this.active = false;
      const detail = stderrBuf.trim();
      if (detail) {
        this.error = detail;
      } else if (signal) {
        this.error = `${this.spec!.command} exited unexpectedly with signal ${signal}`;
      } else {
        this.error = `${this.spec!.command} exited unexpectedly with code ${code ?? 'unknown'}`;
      }
    };

    const onUnexpectedError = (err: Error) => {
      if (this.stoppingChild === child || this.child !== child) {
        return;
      }
      this.child = null;
      this.enabled = false;
      this.active = false;
      this.error = err.message || `${this.spec!.command} failed`;
    };

    child.once('close', onUnexpectedExit);
    child.once('error', onUnexpectedError);

    return this.getStatus();
  }

  private async disable(): Promise<KeepAwakeStatus> {
    await this.stopChild();
    return this.getStatus();
  }

  private async stopChild(): Promise<void> {
    const child = this.child;
    if (!child) {
      this.enabled = false;
      this.active = false;
      this.error = undefined;
      return;
    }

    this.stoppingChild = child;
    this.child = null;

    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    if (!alreadyExited) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(killTimer);
          child.off('exit', finish);
          child.off('close', finish);
          resolve();
        };

        child.once('exit', finish);
        child.once('close', finish);

        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Child already exited.
          }
          finish();
        }, this.killTimeoutMs);
        killTimer.unref?.();

        try {
          child.stdin?.end();
        } catch {
          // Stdin may already be closed.
        }
        try {
          child.kill('SIGTERM');
        } catch {
          finish();
        }
      });
    }

    if (this.stoppingChild === child) {
      this.stoppingChild = null;
    }
    this.enabled = false;
    this.active = false;
    this.error = undefined;
  }
}
