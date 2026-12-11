import { createSyncStoragePersister } from "@tanstack/query-sync-storage-persister";

/**
 * Business query snapshots are isolated per authenticated Supabase user.
 * No shared/global cache is restored before a user identity is known.
 */
export const CACHE_BUSTER = "v3";
const CACHE_PREFIX = "rq-cache-v3:";
const LEGACY_CACHE_PREFIXES = ["rq-cache-v1", "rq-cache-v2:"];

export function cacheKeyForUser(userId: string): string {
  return `${CACHE_PREFIX}${userId}`;
}

export function createAppPersister(userId: string) {
  if (typeof window === "undefined" || !userId) return null;
  return createSyncStoragePersister({
    storage: window.localStorage,
    key: cacheKeyForUser(userId),
    throttleTime: 1000,
  });
}

export function clearLegacySharedCache(): void {
  if (typeof window === "undefined") return;
  try {
    // Remove older caches (v2 used a denylist and may hold sensitive queries);
    // they must never be restored by this version.
    for (let i = window.localStorage.length - 1; i >= 0; i--) {
      const key = window.localStorage.key(i);
      if (key && LEGACY_CACHE_PREFIXES.some((prefix) => key === prefix || key.startsWith(prefix))) window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore unavailable browser storage.
  }
}

export function clearUserCache(userId: string): void {
  if (typeof window === "undefined" || !userId) return;
  try {
    window.localStorage.removeItem(cacheKeyForUser(userId));
    window.localStorage.removeItem(`rq-cache-v2:${userId}`);
  } catch {
    // Storage may be disabled; in-memory QueryClient is still cleared on auth changes.
  }
}

/**
 * Allowlist only: reference/business data needed for offline entry.
 * Identity, access, risk, approvals, credit, audit, location, ledger/report
 * and any future/unknown query keys are never written to browser storage.
 */
const PERSISTED_QUERY_KEYS = new Set(["products", "product-brands", "product-models", "imei-counts", "retailers", "salesmen", "summary"]);

export function shouldPersistQuery(query: { state: { status: string }; queryKey: readonly unknown[] }): boolean {
  if (query.state.status !== "success") return false;
  return typeof query.queryKey[0] === "string" && PERSISTED_QUERY_KEYS.has(query.queryKey[0]);
}

/** Used by the offline first-open gate; only a user-scoped cache counts. */
export function hasCachedData(userId?: string | null): boolean {
  if (typeof window === "undefined" || !userId) return false;
  try {
    return window.localStorage.getItem(cacheKeyForUser(userId)) !== null;
  } catch {
    return false;
  }
}
