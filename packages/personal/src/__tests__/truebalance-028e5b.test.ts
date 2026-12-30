import { describe, expect, it } from "vitest";
import { formatINR } from "@orbis/money";
import {
  fiContactTotals, fiObligationTotalPaise, fiOverviewTotals,
  FiSubmissionBlockedError, FiSubmissionGuard, type FIObligation,
} from "../index";

// Directive 028E.5B — FI-14 number integrity (formatting), FI-16 People /
// overview consistency, FI-20 pending-submission recovery.

const ob = (patch: Partial<FIObligation>): FIObligation => ({
  id: "o1", contactId: "asha", direction: "payable", principalPaise: 1500000,
  outstandingPaise: 1100000, interestPaise: 50000, feePaise: 0,
  classification: "personal_borrowing", status: "active", createdOn: "2026-12-26",
  ...patch,
});

describe("FI-16 contact aggregates equal overview totals", () => {
  // The reported defect: People showed "To return ₹11,000" (principal only)
  // while the overview Money to Return showed ₹11,500 (principal + interest).
  const obligations = [
    ob({}), // Asha payable: 11,000 principal + 500 interest
    ob({ id: "o2", contactId: "rohan", direction: "receivable", principalPaise: 800000, outstandingPaise: 800000, interestPaise: 20000, feePaise: 10000, classification: "personal_lending" }),
    ob({ id: "o3", contactId: "asha", direction: "receivable", principalPaise: 300000, outstandingPaise: 300000, interestPaise: 0, feePaise: 5000, classification: "personal_lending" }),
    ob({ id: "o4", contactId: "asha", status: "settled", outstandingPaise: 0, interestPaise: 0, feePaise: 0 }),
  ];

  it("contact To return includes principal + interest + fees", () => {
    const asha = fiContactTotals(obligations, "asha");
    expect(asha.payable).toEqual({ principalPaise: 1100000, interestPaise: 50000, feePaise: 0, totalPaise: 1150000 });
    expect(formatINR(asha.payable.totalPaise)).toBe("₹11,500");
  });

  it("sum of contact totals equals overview Money to Return / Receive", () => {
    const overview = fiOverviewTotals(obligations);
    const contacts = ["asha", "rohan"].map((id) => fiContactTotals(obligations, id));
    expect(contacts.reduce((s, c) => s + c.payable.totalPaise, 0)).toBe(overview.toReturnPaise);
    expect(contacts.reduce((s, c) => s + c.receivable.totalPaise, 0)).toBe(overview.toReceivePaise);
    expect(overview).toEqual({ toReturnPaise: 1150000, toReceivePaise: 1135000 });
  });

  it("payables and receivables for one contact are never netted", () => {
    const asha = fiContactTotals(obligations, "asha");
    expect(asha.payable.totalPaise).toBe(1150000);
    expect(asha.receivable.totalPaise).toBe(305000);
  });

  it("settled obligations contribute nothing; obligation total is P+I+F", () => {
    expect(fiObligationTotalPaise(ob({ feePaise: 12345 }))).toBe(1162345);
    expect(fiOverviewTotals([ob({ status: "settled" })])).toEqual({ toReturnPaise: 0, toReceivePaise: 0 });
    expect(fiContactTotals(obligations, "nobody").payable.totalPaise).toBe(0);
  });
});

describe("FI-20 pending-submission recovery", () => {
  let n = 0; const makeKey = () => `key-${++n}`;

  it("unresolved retry with same payload reuses the stable key", () => {
    const g = new FiSubmissionGuard();
    const k1 = g.keyFor("settle:o1", { principal: 400000 }, makeKey);
    expect(g.keyFor("settle:o1", { principal: 400000 }, makeKey)).toBe(k1);
  });

  it("saved write + failed refresh blocks equivalent resubmission until refresh reconciles", () => {
    const g = new FiSubmissionGuard();
    g.keyFor("obligation", { amount: 1500000 }, makeKey);
    g.markSavedPendingRefresh("obligation"); // server saved, refresh failed
    // Equivalent resubmission (same payload) is blocked, not re-posted.
    expect(() => g.keyFor("obligation", { amount: 1500000 }, makeKey))
      .toThrowError(expect.objectContaining({ code: "saved_pending_refresh" }));
    expect(g.isSavedPendingRefresh("obligation")).toBe(true);
    // Successful refresh/reconciliation resolves the slot...
    expect(g.resolveAfterRefresh()).toEqual(["obligation"]);
    // ...after which a deliberate identical operation gets a FRESH key.
    const fresh = g.keyFor("obligation", { amount: 1500000 }, makeKey);
    expect(fresh).not.toBe("key-1");
  });

  it("changed payload after unresolved submission is blocked until explicit reset", () => {
    const g = new FiSubmissionGuard();
    g.keyFor("obligation", { amount: 100 }, makeKey);
    let caught: unknown;
    try { g.keyFor("obligation", { amount: 200 }, makeKey); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(FiSubmissionBlockedError);
    expect((caught as FiSubmissionBlockedError).code).toBe("payload_changed");
    g.reset("obligation");
    expect(g.keyFor("obligation", { amount: 200 }, makeKey)).toBeTruthy();
  });

  it("refresh resolves only saved-pending slots; unresolved keys survive", () => {
    const g = new FiSubmissionGuard();
    const unresolved = g.keyFor("reserve", { amount: 500 }, makeKey);
    g.keyFor("commitment", { amount: 700 }, makeKey);
    g.markSavedPendingRefresh("commitment");
    expect(g.resolveAfterRefresh()).toEqual(["commitment"]);
    expect(g.keyFor("reserve", { amount: 500 }, makeKey)).toBe(unresolved);
  });

  it("success clears the slot so a deliberate repeat posts with a fresh key", () => {
    const g = new FiSubmissionGuard();
    const k1 = g.keyFor("reserve", { amount: 500 }, makeKey);
    g.clear("reserve");
    expect(g.keyFor("reserve", { amount: 500 }, makeKey)).not.toBe(k1);
  });
});

describe("FI-14 amount formatting stays one Indian-grouped unit", () => {
  it.each([
    [0, "₹0"],
    [-1150000, "−₹11,500"],
    [10130100, "₹1,01,301"],
    [999999999, "₹99,99,999.99"],
    [9999999999, "₹9,99,99,999.99"],
    [-9999999999, "−₹9,99,99,999.99"],
    [1234567890123, "₹12,34,56,78,901.23"],
  ])("formatINR(%i) = %s with no spaces or break opportunities", (paise, expected) => {
    const text = formatINR(paise);
    expect(text).toBe(expected);
    expect(text).not.toMatch(/\s/);
  });
});
