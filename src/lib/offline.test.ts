import { beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueOp, getQueue, isNetworkFailure, removeQueueEntry, replayQueue, runOrQueue, setActiveQueueUser } from "./offline";
const { rpc, insert, getSession } = vi.hoisted(() => ({ rpc: vi.fn(), insert: vi.fn(), getSession: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: () => ({ insert }), rpc, auth: { getSession } } }));

const pay = (amount: number) => ({
  kind: "retailer_payment" as const,
  payload: { _retailer: "r1", _amount: amount, _method: "cash", _note: null, _date: null },
});

describe("offline queue", () => {
  beforeEach(() => {
    window.localStorage.clear();
    setActiveQueueUser("test-user");
    rpc.mockReset();
    insert.mockReset();
    getSession.mockReset();
    getSession.mockResolvedValue({ data: { session: { user: { id: "test-user" } } } });
    rpc.mockResolvedValue({ data: null, error: null });
    insert.mockResolvedValue({ error: null });
  });

  it("stores entries in order with timestamps and unique uuid ids", () => {
    enqueueOp({ kind: "deposit", payload: { _salesman: "s1", _amount: 500, _method: "cash", _note: null, _date: null } });
    enqueueOp(pay(200));
    const q = getQueue();
    expect(q).toHaveLength(2);
    expect(q[0]?.op.kind).toBe("deposit");
    expect(q[1]?.op.kind).toBe("retailer_payment");
    expect(q[0]?.createdAt).toBeTruthy();
    expect(q[0]?.id).not.toBe(q[1]?.id);
    expect(q[0]?.id).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("survives a reload (reads back from local storage)", () => {
    enqueueOp({ kind: "add_retailer", payload: { name: "Test", phone: "", address: "", salesman_id: "s1" } });
    const raw = window.localStorage.getItem("offline-queue-v2:test-user");
    expect(raw).toBeTruthy();
    if (!raw) throw new Error("Queue was not saved");
    const parsed = JSON.parse(raw);
    expect(parsed[0].op.payload.name).toBe("Test");
  });

  it("detects network failures, not server rejections", () => {
    expect(isNetworkFailure(new Error("Failed to fetch"), false)).toBe(true);
    expect(isNetworkFailure({ message: "Network request failed" }, false)).toBe(true);
    expect(isNetworkFailure({ message: "insufficient stock" }, false)).toBe(false);
    expect(isNetworkFailure({ message: "admin only" }, false)).toBe(false);
    expect(isNetworkFailure({ message: "admin only" }, true)).toBe(true);
  });

  it("manual sync and reconnect share one replay and retain entries queued during replay", async () => {
    let finish: ((value: { data: null; error: null }) => void) | undefined;
    rpc.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    enqueueOp(pay(500));
    const first = replayQueue();
    const second = replayQueue();
    expect(first).toBe(second);
    enqueueOp(pay(200));
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    finish!({ data: null, error: null });
    await first;
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(getQueue()).toHaveLength(1);
    expect(getQueue()[0]?.op.payload).toEqual(pay(200).payload);
  });

  it("a rejected entry stays with its error and does not block later entries", async () => {
    rpc
      .mockResolvedValueOnce({ data: null, error: { message: "IMEI not with you" } })
      .mockResolvedValue({ data: null, error: null });
    enqueueOp(pay(100));
    enqueueOp(pay(200));
    const result = await replayQueue();
    expect(result).toEqual({ synced: 1, failed: 1, firstError: "IMEI not with you" });
    const q = getQueue();
    expect(q).toHaveLength(1);
    expect(q[0]?.lastError).toBe("IMEI not with you");
    expect(q[0]?.attempts).toBe(1);
  });

  it("replays only the current user's entries and supports single-entry removal", async () => {
    enqueueOp(pay(100), "user-a");
    enqueueOp(pay(200), "user-b");
    getSession.mockResolvedValue({ data: { session: { user: { id: "user-a" } } } });
    const result = await replayQueue("user-a");
    expect(result.synced).toBe(1);
    expect(getQueue("user-a")).toHaveLength(0);
    expect(getQueue("user-b")).toHaveLength(1);
    removeQueueEntry(getQueue("user-b")[0]!.id, "user-b");
    expect(getQueue("user-b")).toHaveLength(0);
  });

  it("sends the entry id as the idempotency key (_op)", async () => {
    const entry = enqueueOp(pay(100), "user-a");
    getSession.mockResolvedValue({ data: { session: { user: { id: "user-a" } } } });
    await replayQueue("user-a");
    expect(rpc).toHaveBeenCalledWith("record_retailer_payment", expect.objectContaining({ _op: entry.id }));
  });
});

describe("offline queue legacy upgrade", () => {
  beforeEach(() => { window.localStorage.clear(); setActiveQueueUser("user-a"); rpc.mockReset(); getSession.mockReset(); getSession.mockResolvedValue({ data: { session: { user: { id: "user-a" } } } }); rpc.mockResolvedValue({ data: null, error: null }); });

  it("assigns stable uuids to v1 entries and persists them", () => {
    window.localStorage.setItem("offline-queue-v1", JSON.stringify([
      { id: "1730000000000-0", userId: "user-a", createdAt: "2026-11-02T00:00:00Z", op: { kind: "deposit", payload: { salesman_id: "s1", amount: 700, note: null } } },
    ]));
    const first = getQueue("user-a");
    const second = getQueue("user-a");
    expect(first[0]?.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(second[0]?.id).toBe(first[0]?.id);
    const stored = JSON.parse(window.localStorage.getItem("offline-queue-v2:user-a") ?? "[]");
    expect(stored[0].id).toBe(first[0]?.id);
  });

  it("isolates legacy rows by owner and quarantines unowned rows", () => {
    const row = (id: string, userId?: string) => ({ id, userId, createdAt: "2026-11-02T00:00:00Z", op: pay(10) });
    window.localStorage.setItem("offline-queue-v1", JSON.stringify([
      row("1730000000000-0", "user-a"),
      row("1730000000000-1", "user-b"),
      row("1730000000000-2"),
    ]));
    expect(getQueue("user-a")).toHaveLength(1);
    expect(getQueue("user-b")).toHaveLength(1);
    expect(getQueue("user-c")).toHaveLength(0);
    const legacy = JSON.parse(window.localStorage.getItem("offline-queue-v1") ?? "[]");
    expect(legacy).toHaveLength(1);
    expect(legacy.map((entry: { userId?: string }) => entry.userId)).toEqual([undefined]);
  });
  it("converts v1 payloads to the validated RPC shapes", async () => {
    window.localStorage.setItem("offline-queue-v1", JSON.stringify([
      { id: "1730000000000-0", userId: "user-a", createdAt: "2026-11-02T00:00:00Z", op: { kind: "deposit", payload: { salesman_id: "s1", amount: 700, note: "old" } } },
      { id: "1730000000000-1", userId: "user-a", createdAt: "2026-11-02T00:01:00Z", op: { kind: "retailer_payment", payload: { retailer_id: "r1", amount: 300 } } },
      { id: "1730000000000-2", userId: "user-a", createdAt: "2026-11-02T00:02:00Z", op: { kind: "record_sale", payload: { _retailer: "r1", _items: [{ product_id: "p1", qty: 1, unit_price: 100, imeis: [] }], _paid: 10 } } },
    ]));
    const res = await replayQueue("user-a");
    expect(res.synced).toBe(3);
    const calls = rpc.mock.calls.map((c) => [c[0], c[1]]);
    expect(calls[0]).toEqual(["submit_workflow_request", { _kind: "deposit", _salesman: "s1", _payload: { amount: 700, method: "cash", note: "old", date: null }, _reason: "old", _op: expect.any(String) }]);
    expect(calls[1]?.[0]).toBe("record_retailer_payment");
    // Legacy plain-discount sale upgrades to record_sale_v2 fixed mode.
    expect(calls[2]?.[0]).toBe("record_sale_v2");
    expect(calls[2]?.[1]).toMatchObject({ _retailer: "r1", _paid: 10, _discount_mode: "fixed", _discount_value: 0, _exception_id: null });
    expect(getQueue("user-a")).toHaveLength(0);
  });
});

describe("offline queue corruption", () => {
  beforeEach(() => { window.localStorage.clear(); setActiveQueueUser("user-a"); vi.restoreAllMocks(); });

  it("quarantines corrupt JSON and enqueue does not destroy the original", () => {
    const corrupt = "[{\"id\":\"x\", broken";
    window.localStorage.setItem("offline-queue-v2:user-a", corrupt);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(getQueue("user-a")).toEqual([]);
    expect(window.localStorage.getItem("offline-queue-v2-corrupt:user-a")).toBe(corrupt);
    expect(err).toHaveBeenCalled();
    enqueueOp(pay(100), "user-a");
    expect(getQueue("user-a")).toHaveLength(1);
    expect(window.localStorage.getItem("offline-queue-v2-corrupt:user-a")).toBe(corrupt);
  });

  it("quarantines non-array JSON and never overwrites an earlier quarantine", () => {
    window.localStorage.setItem("offline-queue-v2:user-a", "{\"not\":\"a list\"}");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(getQueue("user-a")).toEqual([]);
    const first = window.localStorage.getItem("offline-queue-v2-corrupt:user-a");
    expect(first).toBe("{\"not\":\"a list\"}");
    window.localStorage.setItem("offline-queue-v2:user-a", "second-corrupt");
    expect(getQueue("user-a")).toEqual([]);
    expect(window.localStorage.getItem("offline-queue-v2-corrupt:user-a")).toBe(first);
    const values = Object.keys(window.localStorage).map((k) => window.localStorage.getItem(k));
    expect(values).toContain("second-corrupt");
  });

  it("returns migrated entries even when write-back fails (quota)", () => {
    window.localStorage.setItem("offline-queue-v1", JSON.stringify([
      { id: "1730000000000-0", userId: "user-a", createdAt: "2026-11-02T00:00:00Z", op: pay(10) },
    ]));
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.startsWith("offline-queue-v2:")) throw new DOMException("quota", "QuotaExceededError");
      return original.call(this, key, value);
    });
    expect(getQueue("user-a")).toHaveLength(1);
    // Legacy source stays intact because the migrated copy could not persist.
    expect(JSON.parse(window.localStorage.getItem("offline-queue-v1") ?? "[]")).toHaveLength(1);
  });
});

describe("offline sale (Phase 1)", () => {
  beforeEach(() => { vi.restoreAllMocks(); window.localStorage.clear(); setActiveQueueUser("user-a"); rpc.mockReset(); getSession.mockReset(); getSession.mockResolvedValue({ data: { session: { user: { id: "user-a" } } } }); rpc.mockResolvedValue({ data: "sale-1", error: null }); });
  const sale = { kind: "record_sale" as const, payload: { _retailer: "r1", _items: [{ product_id: "p1", qty: 1, unit_price: 15000, imeis: ["356938035643809"] }], _paid: 8000, _discount_mode: "percent" as const, _discount_value: 10, _date: "2026-12-12", _exception_id: "ex1", _discount_approval_id: "da1" } };

  it("queues offline and replays the exact record_sale_v2 payload with the entry id", async () => {
    const res = await runOrQueue(sale, true, "user-a");
    expect(res).toEqual({ s: "queued" });
    expect(rpc).not.toHaveBeenCalled();
    const entry = getQueue("user-a")[0]!;
    const replay = await replayQueue("user-a");
    expect(replay.synced).toBe(1);
    expect(rpc).toHaveBeenCalledWith("record_sale_v2", { ...sale.payload, _op: entry.id });
    expect(getQueue("user-a")).toHaveLength(0);
  });

  it("queues on network failure during the live attempt, same idempotency key", async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: "Failed to fetch" } });
    const res = await runOrQueue(sale, false, "user-a");
    expect(res).toEqual({ s: "queued" });
    const entry = getQueue("user-a")[0]!;
    expect(rpc.mock.calls[0]?.[1]).toMatchObject({ _op: entry.id });
  });

  it("server rejection is returned, not queued", async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: "credit limit exceeded" } });
    const res = await runOrQueue(sale, false, "user-a");
    expect(res).toEqual({ s: "error", error: "credit limit exceeded" });
    expect(getQueue("user-a")).toHaveLength(0);
  });

  it("malformed legacy sale stays visible with error and does not block later entries", async () => {
    window.localStorage.setItem("offline-queue-v2:user-a", JSON.stringify([
      { id: "11111111-1111-4111-8111-111111111111", userId: "user-a", createdAt: "2026-12-01T00:00:00Z", attempts: 0, lastError: null, op: { kind: "record_sale", payload: { _retailer: "r1", _items: "broken", _paid: 10, _discount: 5 } } },
    ]));
    enqueueOp(pay(50), "user-a");
    const res = await replayQueue("user-a");
    expect(res).toEqual({ synced: 1, failed: 1, firstError: expect.stringContaining("নষ্ট অফলাইন বিক্রি") });
    const q = getQueue("user-a");
    expect(q).toHaveLength(1);
    expect(q[0]?.op.kind).toBe("record_sale");
    expect(q[0]?.attempts).toBe(1);
    expect(q[0]?.lastError).toContain("নষ্ট অফলাইন বিক্রি");
  });
});
