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

export interface ServiceManager {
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
