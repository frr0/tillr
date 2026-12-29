/**
 * Host permissions of the browser tools: which sites the user always allows, and which temporary
 * ones may be held, so that none outlives the chat grant behind it. Both lists are on disk; the
 * daemon's own origin is never removed.
 */
import { daemonPatterns } from '../pairing';
import { sitePatterns } from './urlRules';

export const ALWAYS_KEY = 'tillr.browser.always';
export const TEMPORARY_KEY = 'tillr.browser.temporary';

async function loadList(key: string): Promise<string[]> {
  const value = (await chrome.storage.local.get(key))[key];
  return Array.isArray(value) ? value.filter((site): site is string => typeof site === 'string') : [];
}

async function remove(origins: string[], daemonHost: string): Promise<void> {
  const daemon = daemonPatterns(daemonHost);
  const removable = origins.filter((origin) => !daemon.includes(origin));
  if (removable.length) await chrome.permissions.remove({ origins: removable }).catch(() => false);
}

/** Unpairing: every access the browser tools asked for goes, and both lists with it. */
export async function wipeSites(daemonHost: string, known: string[] = []): Promise<void> {
  const sites = [...known, ...(await loadList(ALWAYS_KEY)), ...(await loadList(TEMPORARY_KEY))];
  await remove([...new Set(sites.flatMap(sitePatterns))], daemonHost);
  await chrome.storage.local.remove([ALWAYS_KEY, TEMPORARY_KEY]);
}

export class SitePermissions {
  private readonly always = new Set<string>();
  private readonly temporary = new Set<string>();

  async load(): Promise<void> {
    for (const site of await loadList(ALWAYS_KEY)) this.always.add(site);
    for (const site of await loadList(TEMPORARY_KEY)) this.temporary.add(site);
  }

  list(): string[] {
    return [...this.always].sort();
  }

  /** True while the site is listed and Chrome still gives access; a stale entry is dropped. */
  async isAlways(site: string): Promise<boolean> {
    if (!this.always.has(site)) return false;
    const held = await chrome.permissions.contains({ origins: sitePatterns(site) });
    if (!held && this.always.delete(site)) await this.save(ALWAYS_KEY, this.always);
    return held && this.always.has(site);
  }

  allowAlways(site: string): void {
    this.always.add(site);
    this.temporary.delete(site);
    void this.save(ALWAYS_KEY, this.always);
    void this.save(TEMPORARY_KEY, this.temporary);
  }

  /** The access counts as temporary from now on: whoever does not use it loses it. */
  forgetAlways(site: string): void {
    if (!this.always.delete(site)) return;
    this.temporary.add(site);
    void this.save(TEMPORARY_KEY, this.temporary);
    void this.save(ALWAYS_KEY, this.always);
  }

  /** Before Chrome is asked for a temporary access. */
  async record(site: string): Promise<void> {
    if (this.always.has(site)) return;
    this.temporary.add(site);
    await this.save(TEMPORARY_KEY, this.temporary);
  }

  /**
   * Removes the origins nothing uses. `held` are the sites chats use; `shown` those of pending
   * cards, which stay recorded because Chrome may still grant them.
   */
  release(origins: string[], held: string[], shown: string[], daemonHost: string): void {
    const kept = new Set([...held, ...this.always].flatMap(sitePatterns));
    const unused = origins.filter((origin) => !kept.has(origin));
    void remove(unused, daemonHost);
    const gone = new Set(unused);
    let changed = false;
    for (const site of this.temporary) {
      if (shown.includes(site) || !sitePatterns(site).every((origin) => gone.has(origin))) continue;
      this.temporary.delete(site);
      changed = true;
    }
    if (changed) void this.save(TEMPORARY_KEY, this.temporary);
  }

  /** Temporary accesses left by a previous run, or by a dialog nobody reported back. */
  reconcile(held: string[], shown: string[], daemonHost: string): void {
    this.release([...this.temporary].flatMap(sitePatterns), held, shown, daemonHost);
  }

  async wipe(daemonHost: string): Promise<void> {
    // Taken before clearing: a queued write would otherwise empty the lists on disk first.
    const known = [...this.always, ...this.temporary];
    this.always.clear();
    this.temporary.clear();
    await this.saving;
    await wipeSites(daemonHost, known);
  }

  // Writes go out in order, each with the list as it is by then.
  private saving: Promise<unknown> = Promise.resolve();
  private save(key: string, sites: Set<string>): Promise<unknown> {
    const write = this.saving.then(() => chrome.storage.local.set({ [key]: [...sites] }));
    this.saving = write.catch(() => {});
    return write;
  }
}
