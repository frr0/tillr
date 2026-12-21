export class SessionGrants {
  private readonly bySession = new Map<string, Set<string>>();

  has(sessionId: string, key: string): boolean {
    return this.bySession.get(sessionId)?.has(key) ?? false;
  }

  add(sessionId: string, key: string): void {
    let grants = this.bySession.get(sessionId);
    if (!grants) {
      grants = new Set<string>();
      this.bySession.set(sessionId, grants);
    }
    grants.add(key);
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
  }
}
