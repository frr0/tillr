import { createDarwinServiceManager, type DarwinServiceOptions } from './darwin.js';
import { createWin32ServiceManager, type Win32ServiceOptions } from './win32.js';
import { createLinuxServiceManager, type LinuxServiceOptions } from './linux.js';
import { UnsupportedPlatformError, type ServiceManager } from './types.js';

export * from './types.js';

export function getServiceManager(
  platform: NodeJS.Platform = process.platform,
  options: LinuxServiceOptions & DarwinServiceOptions & Win32ServiceOptions = {},
): ServiceManager {
  if (platform === 'linux') return createLinuxServiceManager(options);
  if (platform === 'darwin') return createDarwinServiceManager(options);
  if (platform === 'win32') return createWin32ServiceManager(options);
  throw new UnsupportedPlatformError(platform);
}
