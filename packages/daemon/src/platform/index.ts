import { createLinuxServiceManager, type LinuxServiceOptions } from './linux.js';
import { UnsupportedPlatformError, type ServiceManager } from './types.js';

export * from './types.js';

export function getServiceManager(
  platform: NodeJS.Platform = process.platform,
  options: LinuxServiceOptions = {},
): ServiceManager {
  if (platform === 'linux') return createLinuxServiceManager(options);
  throw new UnsupportedPlatformError(platform);
}
