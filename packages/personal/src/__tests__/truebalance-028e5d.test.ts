import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FiSubmissionBlockedError, FiSubmissionGuard, fiOverviewTotals, type FIObligation } from "../index";

/* Directive 028E.5D — FI-23 cross-tab, FI-24 token integration,
   FI-25 scoped reconciliation. Two guards sharing one storage string
   simulate two already-open tabs; persist = merge-then-write, exactly as
   the production component's fiPersistGuard does. */
function makeTabs(scope = "s-test") {
  let storage: string | null = null;
  const persist = (g: FiSubmissionGuard) => { g.merge(storage); storage = g.serialize(); };
  const sync = (g: FiSubmissionGuard) => g.merge(storage);
  const tabA = FiSubmissionGuard.restore(scope, storage);
  const tabB = FiSubmissionGuard.restore(scope, storage); // already open, stale
  return { tabA, tabB, persist, sync, read: () => storage };
}
let n = 0; const makeKey = () => `K${++n}`;

describe("FI-23 cross-tab submission protection", () => {
  it("stale tab revalidates and is blocked from equivalent resubmission", () => {
    const { tabA, tabB, persist, sync } = makeTabs();
    const a = tabA.begin("obligation", { amount: 30000 }, makeKey);
    tabA.markSavedPendingRefresh("obligation", a.token); persist(tabA);
    // Tab B was open before the save; production beginSubmission syncs first.
    sync(tabB);
    expect(tabB.isSavedPendingRefresh("obligation")).toBe(true);
    expect(() => tabB.begin("obligation", { amount: 30000 }, makeKey)).toThrow(FiSubmissionBlockedError);
    expect(tabB.reset("obligation")).toBe(false);
  });
  it("stale tab persist (merge-then-write) never erases a newer protected record", () => {
    const { tabA, tabB, persist, read } = makeTabs();
    const a = tabA.begin("settle:1", { p: 100 }, makeKey);
    tabA.markSavedPendingRefresh("settle:1", a.token); persist(tabA);
    tabB.begin("reserve", { p: 5 }, makeKey); // stale tab, unrelated slot
    persist(tabB); // merge-then-write must retain tab A's saved record
    const reloaded = FiSubmissionGuard.restore("s-test", read());
    expect(reloaded.isSavedPendingRefresh("settle:1")).toBe(true);
    expect(reloaded.savedSlots()).toEqual(["settle:1"]);
  });
  it("concurrent pending updates union; saved never downgrades to unresolved", () => {
    const { tabA, tabB, persist, sync } = makeTabs();
    const a = tabA.begin("obligation", { amount: 1 }, makeKey); persist(tabA);
    sync(tabB);
    const b = tabB.begin("obligation", { amount: 1 }, makeKey); // same key reused
    expect(b.key).toBe(a.key);
    tabA.markSavedPendingRefresh("obligation", a.token); persist(tabA);
    persist(tabB); // B still thinks unresolved — must not downgrade
    sync(tabA); sync(tabB);
    expect(tabA.isSavedPendingRefresh("obligation")).toBe(true);
    expect(tabB.isSavedPendingRefresh("obligation")).toBe(true);
  });
  it("reconciliation in one tab unblocks the other; stale persist cannot resurrect", () => {
    const { tabA, tabB, persist, sync, read } = makeTabs();
    const a = tabA.begin("obligation", { amount: 3 }, makeKey);
    tabA.markSavedPendingRefresh("obligation", a.token); persist(tabA); sync(tabB);
    expect(tabB.isSavedPendingRefresh("obligation")).toBe(true);
    tabA.resolveAfterRefresh(tabA.captureSaved()); persist(tabA); // tombstone
    persist(tabB); // stale tab merge-then-write must not resurrect the record
    sync(tabB);
    expect(tabB.isSavedPendingRefresh("obligation")).toBe(false);
    expect(FiSubmissionGuard.restore("s-test", read()).savedSlots()).toEqual([]);
    expect(tabB.begin("obligation", { amount: 3 }, makeKey).key).not.toBe(a.key);
  });
  it("workspace/user isolation: foreign scope metadata is ignored", () => {
    const mine = new FiSubmissionGuard("s-mine");
    const foreign = new FiSubmissionGuard("s-foreign");
    const f = foreign.begin("obligation", { amount: 1 }, makeKey);
    foreign.markSavedPendingRefresh("obligation", f.token);
    expect(mine.merge(foreign.serialize())).toBe(0);
    expect(mine.savedSlots()).toEqual([]);
    expect(FiSubmissionGuard.restore("s-mine", foreign.serialize()).savedSlots()).toEqual([]);
  });
  it("reload recovery preserves identity and token", () => {
    const { tabA, persist, read } = makeTabs();
    const a = tabA.begin("obligation", { amount: 7 }, makeKey);
    tabA.markSavedPendingRefresh("obligation", a.token); persist(tabA);
    const reloaded = FiSubmissionGuard.restore("s-test", read()); // remount/reload
    expect(reloaded.captureSaved()).toEqual([{ slot: "obligation", key: a.key, token: a.token }]);
    expect(() => reloaded.begin("obligation", { amount: 7 }, makeKey)).toThrow(/saved successfully/);
  });
});

describe("FI-24 token-bound completion", () => {
  it("stale completion cannot clear or lock a newer submission", () => {
    const g = new FiSubmissionGuard("s");
    const first = g.begin("obligation", { amount: 1 }, makeKey);
    expect(g.clear("obligation", first.token)).toBe(true);
    const second = g.begin("obligation", { amount: 1 }, makeKey); // deliberate new op
    expect(second.key).not.toBe(first.key);
    expect(g.clear("obligation", first.token)).toBe(false); // stale success
    expect(g.markSavedPendingRefresh("obligation", first.token)).toBe(false); // stale refresh failure
    expect(g.isSavedPendingRefresh("obligation")).toBe(false);
    expect(g.begin("obligation", { amount: 1 }, makeKey).key).toBe(second.key); // still protected
  });
  it("token-bound failed refresh locks; token-bound reconcile releases", () => {
    const g = new FiSubmissionGuard("s");
    const sub = g.begin("settle:9", { p: 50 }, makeKey);
    expect(g.markSavedPendingRefresh("settle:9", sub.token)).toBe(true);
    expect(g.reconcile("settle:9", sub.token + 99)).toBe(false);
    expect(g.reconcile("settle:9", sub.token)).toBe(true);
    expect(g.begin("settle:9", { p: 50 }, makeKey).key).not.toBe(sub.key);
  });
});

describe("FI-25 scoped reconciliation", () => {
  it("refresh releases only submissions captured when it began", () => {
    const g = new FiSubmissionGuard("s");
    const a = g.begin("obligation", { amount: 1 }, makeKey);
    g.markSavedPendingRefresh("obligation", a.token);
    const captured = g.captureSaved(); // refresh begins
    const b = g.begin("reserve", { amount: 2 }, makeKey); // saved during refresh
    g.markSavedPendingRefresh("reserve", b.token);
    expect(g.resolveAfterRefresh(captured)).toEqual(["obligation"]);
    expect(g.isSavedPendingRefresh("reserve")).toBe(true); // unrelated stays protected
    expect(() => g.begin("reserve", { amount: 2 }, makeKey)).toThrow(FiSubmissionBlockedError);
  });
  it("replaced record after capture is not released by stale refresh", () => {
    const { tabA, tabB, persist, sync } = makeTabs();
    const a = tabA.begin("obligation", { amount: 1 }, makeKey);
    tabA.markSavedPendingRefresh("obligation", a.token); persist(tabA);
    sync(tabB); const captured = tabB.captureSaved();
    // Another tab reconciles and a new identical operation is saved meanwhile.
    sync(tabA); tabA.resolveAfterRefresh(tabA.captureSaved()); persist(tabA);
    const a2 = tabA.begin("obligation", { amount: 1 }, makeKey);
    tabA.markSavedPendingRefresh("obligation", a2.token); persist(tabA);
    sync(tabB);
    expect(tabB.resolveAfterRefresh(captured)).toEqual([]); // key/token no longer match
    expect(tabB.isSavedPendingRefresh("obligation")).toBe(true);
  });
  it("original FI-22 reproduction remains prevented", () => {
    const g = new FiSubmissionGuard("s");
    const sub = g.begin("obligation", { amount: 30000 }, makeKey);
    g.markSavedPendingRefresh("obligation", sub.token);
    expect(() => g.begin("obligation", { amount: 30000 }, makeKey)).toThrow(FiSubmissionBlockedError);
    expect(g.reset("obligation")).toBe(false);
    g.clearAll();
    expect(() => g.begin("obligation", { amount: 30000 }, makeKey)).toThrow(FiSubmissionBlockedError);
  });
});

describe("FI-24/25 production wiring (component source)", () => {
  const src = readFileSync(new URL("../../../../apps/money/src/components/FinancialIntelligence.tsx", import.meta.url), "utf8");
  it("component captures token and threads it through completion paths", () => {
    expect(src).toContain("const { key, token } = beginSubmission(slot, payload)");
    expect(src).toContain("fiExecuteGuardedSubmission({"); // 028E.5E coordinator binds token+key
    expect(src).toContain("guard: submissions, slot, payload, key, token,");
    expect(src).toContain("clearKey(\"obligation\", sub.token, sub.key)");
    expect(src).not.toContain("stableKey");
  });
  it("component revalidates storage, listens cross-tab, captures before refresh", () => {
    expect(src).toContain("fiSyncGuard(submissions)");
    expect(src).toContain('window.addEventListener("storage", onStorage)');
    expect(src).toContain("new BroadcastChannel(FI_GUARD_CHANNEL)");
    expect(src).toContain("navigator.locks");
    expect(src).toContain("const captured = submissions.captureSaved()");
    expect(src).toContain("submissions.resolveAfterRefresh(captured)");
    expect(src).not.toContain("resolveAfterRefresh()");
  });
});

describe("financial invariants preserved", () => {
  it("overview totals include principal+interest+fees, never netted", () => {
    const obligations = [
      { direction: "payable", status: "active", outstandingPaise: 1100000, interestPaise: 50000, feePaise: 0 },
      { direction: "receivable", status: "active", outstandingPaise: 800000, interestPaise: 20000, feePaise: 0 },
    ] as unknown as FIObligation[];
    expect(fiOverviewTotals(obligations)).toEqual({ toReturnPaise: 1150000, toReceivePaise: 820000 });
  });
});
