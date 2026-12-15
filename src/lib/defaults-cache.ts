/** Short-lived, per-process skip for idempotent category/fund seeding on hot reads. */

const TTL_MS = 10 * 60 * 1000;
const readyUntil = new Map<string, number>();

export function defaultsCacheFresh(key: string): boolean {
  const until = readyUntil.get(key);
  return until != null && until > Date.now();
}

export function markDefaultsReady(key: string): void {
  readyUntil.set(key, Date.now() + TTL_MS);
}

export function clearWorkspaceDefaultsCache(workspaceId: string): void {
  for (const key of readyUntil.keys()) {
    if (key === workspaceId || key.startsWith(`${workspaceId}:`)) {
      readyUntil.delete(key);
    }
  }
}
