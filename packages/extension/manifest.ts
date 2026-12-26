import base from './src/manifest.json';

/** Chrome accepts only dotted integers, so any prerelease or build suffix is dropped. */
export function chromeVersion(version: string): string {
  return version.replace(/[-+].*$/, '');
}

export function buildManifest(version: string) {
  return { ...base, version: chromeVersion(version) };
}
