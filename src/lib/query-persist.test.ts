import { beforeEach, describe, expect, it } from "vitest";
import { CACHE_BUSTER, cacheKeyForUser, clearLegacySharedCache, shouldPersistQuery } from "./query-persist";

const q = (key: unknown, status = "success") => ({ state: { status }, queryKey: [key] });

describe("shouldPersistQuery allowlist", () => {
  it("persists only safe business/reference data", () => {
    for (const key of ["products", "product-brands", "product-models", "imei-counts", "retailers", "salesmen", "summary"])
      expect(shouldPersistQuery(q(key)), key).toBe(true);
  });

  it("never persists identity, risk, access, approval, credit, audit, location, ledger/report or unknown keys", () => {
    for (const key of ["me", "dealer-risk", "user-access-list", "user-access-history", "approval-requests", "approval-events",
      "credit-limit-exceptions", "credit-limit-exception-events", "activity-history", "settings-audit", "settings-records",
      "sr-live-locations", "ledger", "retailer-ledgers", "detailed-salesman-report", "detailed-report-account-snapshot",
      "dashboard-insights", "admin-agg", "purchases", "suppliers", "expenses", "profit", "product-imeis-list", "anything-new", "", 42, null])
      expect(shouldPersistQuery(q(key)), String(key)).toBe(false);
  });

  it("does not persist non-success queries", () => {
    expect(shouldPersistQuery(q("products", "error"))).toBe(false);
    expect(shouldPersistQuery(q("products", "pending"))).toBe(false);
  });
});

describe("cache versioning", () => {
  beforeEach(() => window.localStorage.clear());

  it("uses the v3 user-scoped key", () => {
    expect(CACHE_BUSTER).toBe("v3");
    expect(cacheKeyForUser("u1")).toBe("rq-cache-v3:u1");
  });

  it("abandons v1/v2 persisted caches but keeps v3", () => {
    window.localStorage.setItem("rq-cache-v1", "{}");
    window.localStorage.setItem("rq-cache-v2:u1", "{}");
    window.localStorage.setItem("rq-cache-v2:u2", "{}");
    window.localStorage.setItem("rq-cache-v3:u1", "{}");
    clearLegacySharedCache();
    expect(window.localStorage.getItem("rq-cache-v1")).toBeNull();
    expect(window.localStorage.getItem("rq-cache-v2:u1")).toBeNull();
    expect(window.localStorage.getItem("rq-cache-v2:u2")).toBeNull();
    expect(window.localStorage.getItem("rq-cache-v3:u1")).toBe("{}");
  });
});
