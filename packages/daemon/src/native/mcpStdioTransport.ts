import type { ChildProcess } from 'node:child_process';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { ManagedMcpStdio } from '@tillr/shared';
import { killProcessTree } from '../platform/shell.js';
import { spawnCommand } from '../platform/spawnCommand.js';

/** How long to wait for the pipes to close after the server exited (an orphan may keep them open). */
const PIPE_CLOSE_GRACE_MS = 1000;

/**
 * stdio MCP transport which, unlike the SDK one, resolves Windows shims and kills the whole process tree.
 * The child gets the SDK's safe default environment plus the configured one, never the daemon's.
 */
export class TreeStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private child: ChildProcess | null = null;
  private killed = false;
  private closeNotified = false;
  private readonly buffer = new ReadBuffer();

  constructor(private readonly server: ManagedMcpStdio, private readonly cwd: string) {}

  async start(): Promise<void> {
    if (this.killed) throw new Error('Transport closed');
    const child = spawnCommand(this.server.command, this.server.args ?? [], {
      cwd: this.cwd,
      env: { ...getDefaultEnvironment(), ...this.server.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32', // own process group, so the tree can be killed
    });
    this.child = child;
    child.stderr?.resume(); // drained and discarded: it may contain secrets and must never block the child
    child.stderr?.on('error', () => {});
    child.stdin?.on('error', (err) => this.onerror?.(err));
    child.stdout?.on('error', (err) => this.onerror?.(err));
    child.stdout?.on('data', (chunk: Buffer) => this.receive(chunk));
    child.on('exit', () => {
      this.kill(); // take down grandchildren left behind
      setTimeout(() => this.notifyClose(), PIPE_CLOSE_GRACE_MS).unref();
    });
    child.on('close', () => this.notifyClose());
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.on('error', (err) => {
        reject(err);
        this.onerror?.(err);
      });
    });
  }

  send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.child?.stdin;
    if (this.killed || !stdin?.writable) return Promise.reject(new Error('Not connected'));
    return new Promise((resolve, reject) => {
      stdin.write(serializeMessage(message), (err) => (err ? reject(err) : resolve()));
    });
  }

  /** Synchronous on POSIX; on Windows `taskkill` runs in the background. */
  kill(): void {
    if (this.killed) return;
    this.killed = true;
    if (this.child) void Promise.resolve(killProcessTree(this.child)).catch(() => {});
  }

  async close(): Promise<void> {
    this.kill();
    if (!this.child?.pid) this.notifyClose();
  }

  private notifyClose(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.buffer.clear();
    this.onclose?.();
  }

  private receive(chunk: Buffer): void {
    try {
      this.buffer.append(chunk);
    } catch (err) {
      this.onerror?.(err as Error);
      this.kill(); // oversized message: the stream cannot be resynchronized
      return;
    }
    for (;;) {
      try {
        const message = this.buffer.readMessage();
        if (message === null) return;
        this.onmessage?.(message);
      } catch (err) {
        this.onerror?.(err as Error); // a non-JSON-RPC line is skipped
      }
    }
  }
}
