// @vitest-environment node
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CHROME_EXTENSION_ID } from '@tillr/shared';
import { buildManifest, chromeVersion } from '../manifest';

describe('manifest', () => {
  const manifest = buildManifest('0.3.0-beta.2');

  it('has a key that yields the id the daemon allows', () => {
    const digest = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex');
    const id = [...digest.slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
    expect(id).toBe(CHROME_EXTENSION_ID);
  });

  it('keeps only dotted integers in the version', () => {
    expect(manifest.version).toBe('0.3.0');
    expect(chromeVersion('1.2.3+build.4')).toBe('1.2.3');
  });

  it('asks for exactly these permissions, and no host access at install', () => {
    expect(manifest.permissions).toEqual(['sidePanel', 'storage', 'scripting', 'tabs', 'tabGroups', 'activeTab', 'contextMenus', 'alarms']);
    expect(manifest.optional_host_permissions).toEqual(['http://*/*', 'https://*/*']);
    expect(manifest).not.toHaveProperty('optional_permissions');
    expect(manifest).not.toHaveProperty('host_permissions');
    expect(manifest).not.toHaveProperty('content_scripts');
    expect(manifest).not.toHaveProperty('externally_connectable');
    expect(manifest).not.toHaveProperty('web_accessible_resources');
  });
});
