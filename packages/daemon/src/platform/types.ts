export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (cmd: string, args: string[]) => Promise<CommandResult>;

export interface InstallOptions {
  /** Full command line (binary and arguments) the service should run. */
  execStart: string[];
  /** PATH to bake into the unit so agent CLIs stay resolvable. */
  pathEnv: string;
  /** Start the service right away (default true). False only enables it for the next start. */
  start?: boolean;
}

/** Starts a fully detached process (own session, no stdio) that outlives this one. */
export type DetachedSpawner = (cmd: string, args: string[]) => void;

export interface ServiceManager {
  /** Path of the unit file / plist this manager reads and writes. */
  unitPath(): string;
  /** Service identifier (systemd unit name or launchd label). */
  serviceName(): string;
  /** True when the unit text was written by tillr (so it is safe to replace or remove). */
  isManaged(content: string): boolean;
  /** Live state of the installed service. */
  queryState(): Promise<{ active: boolean; enabled: boolean }>;
  /** True when this process is the process the service manager supervises. */
  isCurrentProcessService(): Promise<boolean>;
  /** Detached: starts the (not running) service after `delaySec`. */
  scheduleStart(delaySec: number): Promise<void>;
  /** Detached: restarts the service after `delaySec`; survives this process being killed. */
  scheduleRestart(delaySec: number): Promise<void>;
  /** Detached: stops and unregisters the service, then removes its unit file, after `delaySec`. */
  scheduleUninstall(delaySec: number): Promise<void>;
  install(opts: InstallOptions): Promise<string[]>;
  uninstall(): Promise<string[]>;
  status(): Promise<string[]>;
}

export class UnsupportedPlatformError extends Error {
  constructor(platform: string) {
    super(`Service management is not supported yet on ${platform}.`);
    this.name = 'UnsupportedPlatformError';
  }
}
