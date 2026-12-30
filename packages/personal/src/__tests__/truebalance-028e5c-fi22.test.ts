import { describe, expect, it } from "vitest";
import { FiSubmissionBlockedError, FiSubmissionGuard } from "../index";

// Directive 028E.5C — FI-22 duplicate financial submission risk.
// Exact PM reproduction is the first test: it FAILS against the 028E.5B
// guard (reset() cleared a confirmed saved-pending-refresh record, so an
// equivalent resubmission minted a fresh key K2) and passes after correction.

const keys = () => { let n = 0; return () => `K${++n}`; };

describe("FI-22 exact PM reproduction", () => {
  it("reset after saved-pending-refresh cannot mint a new key for same payload", () => {
    const make = keys(); const g = new FiSubmissionGuard("ws1:user1");
    const k1 = g.keyFor("obligation", { amount: 3000000 }, make);
    g.markSavedPendingRefresh("obligation");
    expect(() => g.keyFor("obligation", { amount: 3000000 }, make))
      .toThrowError(expect.objectContaining({ code: "saved_pending_refresh" }));
    expect(g.reset("obligation")).toBe(false); // refused
    expect(g.isSavedPendingRefresh("obligation")).toBe(true);
    expect(() => g.keyFor("obligation", { amount: 3000000 }, make))
      .toThrowError(expect.objectContaining({ code: "saved_pending_refresh" }));
    expect(k1).toBe("K1");
  });
});

describe("FI-22 clearing-method bypasses", () => {
  it("clear() and clearAll() preserve confirmed saved records, clear unresolved only", () => {
    const make = keys(); const g = new FiSubmissionGuard("s");
    g.keyFor("settle:o1", { principal: 100 }, make); g.markSavedPendingRefresh("settle:o1");
    const unresolved = g.keyFor("reserve", { amount: 500 }, make);
    expect(g.clear("settle:o1")).toBe(false);
    g.clearAll();
    expect(g.isSavedPendingRefresh("settle:o1")).toBe(true);
    expect(() => g.keyFor("settle:o1", { principal: 100 }, make)).toThrowError(FiSubmissionBlockedError);
    // unresolved was cleared by clearAll, so it may start fresh
    expect(g.keyFor("reserve", { amount: 500 }, make)).not.toBe(unresolved);
  });
  it("reset of a merely unresolved (ambiguous) record is allowed and scoped", () => {
    const make = keys(); const g = new FiSubmissionGuard("s");
    g.keyFor("a", { x: 1 }, make); const kb = g.keyFor("b", { x: 2 }, make);
    expect(g.reset("a")).toBe(true);
    expect(g.keyFor("b", { x: 2 }, make)).toBe(kb); // independent preserved
  });
});

describe("FI-22 lifecycle", () => {
  it("ambiguous failure: same payload reuses key; changed payload blocked", () => {
    const make = keys(); const g = new FiSubmissionGuard("s");
    const k = g.keyFor("settle:o1", { principal: 400000 }, make);
    expect(g.keyFor("settle:o1", { principal: 400000 }, make)).toBe(k);
    expect(() => g.keyFor("settle:o1", { principal: 500000 }, make))
      .toThrowError(expect.objectContaining({ code: "payload_changed" }));
  });
  it("repeated refresh failure keeps protection; reconciliation releases; legitimate repeat gets fresh key", () => {
    const make = keys(); const g = new FiSubmissionGuard("s");
    const k1 = g.keyFor("obligation", { amount: 100 }, make);
    g.markSavedPendingRefresh("obligation"); g.markSavedPendingRefresh("obligation");
    expect(g.reset("obligation")).toBe(false);
    expect(g.reconcile("obligation")).toBe(true);
    expect(g.keyFor("obligation", { amount: 100 }, make)).not.toBe(k1);
  });
  it("resolveAfterRefresh releases only saved slots", () => {
    const make = keys(); const g = new FiSubmissionGuard("s");
    const u = g.keyFor("reserve", { amount: 1 }, make);
    g.keyFor("commitment", { amount: 2 }, make); g.markSavedPendingRefresh("commitment");
    expect(g.resolveAfterRefresh()).toEqual(["commitment"]);
    expect(g.keyFor("reserve", { amount: 1 }, make)).toBe(u);
  });
  it("settlement/repayment slot protected identically", () => {
    const make = keys(); const g = new FiSubmissionGuard("s");
    g.keyFor("settle:o9", { principal: 1000000 }, make); g.markSavedPendingRefresh("settle:o9");
    expect(g.reset("settle:o9")).toBe(false);
    expect(() => g.keyFor("settle:o9", { principal: 1000000 }, make)).toThrowError(FiSubmissionBlockedError);
  });
});

describe("FI-22 isolation, stale completion, persistence", () => {
  it("workspace/user scopes are independent", () => {
    const make = keys();
    const a = new FiSubmissionGuard("ws1:user1"); const b = new FiSubmissionGuard("ws2:user1"); const c = new FiSubmissionGuard("ws1:user2");
    a.keyFor("obligation", { amount: 1 }, make); a.markSavedPendingRefresh("obligation");
    expect(b.keyFor("obligation", { amount: 1 }, make)).toBeTruthy();
    expect(c.keyFor("obligation", { amount: 1 }, make)).toBeTruthy();
    expect(a.isSavedPendingRefresh("obligation")).toBe(true);
  });
  it("stale token cannot mark/clear a newer record", () => {
    const make = keys(); const g = new FiSubmissionGuard("s");
    const first = g.begin("obligation", { amount: 1 }, make);
    g.reset("obligation");
    const second = g.begin("obligation", { amount: 1 }, make);
    expect(second.key).not.toBe(first.key);
    expect(g.markSavedPendingRefresh("obligation", first.token)).toBe(false);
    expect(g.isSavedPendingRefresh("obligation")).toBe(false);
    expect(g.clear("obligation", first.token)).toBe(false);
    expect(g.markSavedPendingRefresh("obligation", second.token)).toBe(true);
  });
  it("serialize/restore preserves saved protection without payload data (reload)", () => {
    const make = keys(); const g = new FiSubmissionGuard("ws1:user1");
    g.keyFor("obligation", { amount: 3000000, contactName: "Secret Name" }, make);
    g.markSavedPendingRefresh("obligation");
    const json = g.serialize();
    expect(json).not.toContain("Secret Name"); expect(json).not.toContain("3000000");
    const restored = FiSubmissionGuard.restore("ws1:user1", json);
    expect(restored.isSavedPendingRefresh("obligation")).toBe(true);
    expect(restored.reset("obligation")).toBe(false);
    expect(() => restored.keyFor("obligation", { amount: 3000000, contactName: "Secret Name" }, make))
      .toThrowError(expect.objectContaining({ code: "saved_pending_refresh" }));
    // wrong scope restores nothing
    expect(FiSubmissionGuard.restore("ws2:user1", json).isSavedPendingRefresh("obligation")).toBe(false);
  });
  it("savedSlots lists protected slots for recovery UI after remount", () => {
    const make = keys(); const g = new FiSubmissionGuard("s");
    g.keyFor("a", { x: 1 }, make); g.keyFor("b", { x: 2 }, make); g.markSavedPendingRefresh("b");
    expect(g.savedSlots()).toEqual(["b"]);
  });
});
