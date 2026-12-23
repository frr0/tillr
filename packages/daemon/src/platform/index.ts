import { createDarwinServiceManager, type DarwinServiceOptions } from './darwin.js';
import { createLinuxServiceManager, type LinuxServiceOptions } from './linux.js';
import { UnsupportedPlatformError, type ServiceManager } from './types.js';

export * from './types.js';

export function getServiceManager(
  platform: NodeJS.Platform = process.platform,
  options: LinuxServiceOptions & DarwinServiceOptions = {},
): ServiceManager {
  if (platform === 'linux') return createLinuxServiceManager(options);
  if (platform === 'darwin') return createDarwinServiceManager(options);
  throw new UnsupportedPlatformError(platform);
}
