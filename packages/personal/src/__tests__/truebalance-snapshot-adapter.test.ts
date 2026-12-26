import { describe, expect, it } from "vitest";
import { adaptTrueBalanceSnapshot, calculateFromSnapshot } from "../truebalance/snapshot";

const WS = "ws-1";
const base = () => ({
  snapshotMode: "trusted_workspace", workspaceId: WS, workspaceType: "personal",
  asOf: "2026-01-21", horizonEnd: "2026-02-21", remainingDays: 31,
  reconciliation: { status: "ok", mismatches: [] },
  accounts: [{ id: "cash", workspaceId: WS, kind: "cash", grossPaise: 4_500_000, restrictedPaise: 0, eligible: true }],
  obligations: [{ id: "ob1", workspaceId: WS, classification: "personal_borrowing", protectionMode: "full",
    outstandingPaise: 3_000_000, interestPayablePaise: 0, feesPayablePaise: null,
    protectedPaise: null, overduePaise: 0, instalments: [], statementDuePaise: null,
    statementDueOn: null, scheduleCompleteness: "incomplete", scheduleCompleteThrough: null }],
  reserves: [], commitments: [],
});

describe("ORB-189 snapshot adapter", () => {
  it("null optional fields become undefined; legitimate zeros preserved", () => {
    const { input } = adaptTrueBalanceSnapshot(base());
    expect(input.obligations[0].interestPayablePaise).toBe(0);
    expect(input.obligations[0].feesPayablePaise).toBeUndefined();
    expect(input.obligations[0].overduePaise).toBe(0);
    expect(input.accounts[0].restrictedPaise).toBe(0);
    expect(calculateFromSnapshot(base()).result.safeToSpendPaise).toBe(1_500_000);
  });
  it("rejects malformed amounts instead of coercing to zero", () => {
    const s = base(); (s.accounts[0] as Record<string, unknown>).grossPaise = "45000";
    expect(() => adaptTrueBalanceSnapshot(s)).toThrow(/grossPaise/);
    const s2 = base(); (s2.obligations[0] as Record<string, unknown>).outstandingPaise = 1.5;
    expect(() => adaptTrueBalanceSnapshot(s2)).toThrow(/outstandingPaise/);
  });
  it("rejects cross-workspace and business snapshots", () => {
    const s = base(); s.accounts[0].workspaceId = "other";
    expect(() => adaptTrueBalanceSnapshot(s)).toThrow(/workspace/);
    const s2 = base(); s2.workspaceType = "business";
    expect(() => adaptTrueBalanceSnapshot(s2)).toThrow(/personal/);
  });
  it("released historical reserve with absent obligation is not an orphan error", () => {
    const s = base();
    s.reserves = [{ id: "r-old", workspaceId: WS, amountPaise: 0, status: "released",
      obligationId: "settled-ob", purpose: "obligation", restrictedOverlapPaise: 0 } as never];
    expect(calculateFromSnapshot(s).result.safeToSpendPaise).toBe(1_500_000);
  });
  it("active reserve referencing unknown obligation is rejected", () => {
    const s = base();
    s.reserves = [{ id: "r1", workspaceId: WS, amountPaise: 100, status: "active", obligationId: "nope" } as never];
    expect(() => adaptTrueBalanceSnapshot(s)).toThrow(/unknown obligation/);
  });
  it("reconciliation discrepancy refuses calculation", () => {
    const s = base();
    s.reconciliation = { status: "discrepancy", mismatches: [{ obligationId: "ob1", cachedPaise: 1, ledgerPaise: 2 }] } as never;
    expect(() => calculateFromSnapshot(s)).toThrow(/unavailable until reconciled/);
  });
  it("client-supplied Safe-to-Spend is ignored, never trusted", () => {
    const s = { ...base(), safeToSpendPaise: 999_999_999 };
    const { result, notes } = calculateFromSnapshot(s);
    expect(result.safeToSpendPaise).toBe(1_500_000);
    expect(notes.join(" ")).toMatch(/ignored/);
  });
  it("multi-source coverage allocations expand without double counting", () => {
    const s = base();
    s.reserves = [{ id: "r1", workspaceId: WS, amountPaise: 500_000, status: "active", purpose: "emergency" } as never];
    s.commitments = [{ id: "c1", workspaceId: WS, occurrenceId: "rent-1", amountPaise: 1_200_000,
      dueOn: "2026-02-01", coverageAllocations: [
        { sourceObligationId: null, sourceReserveId: "r1", amountPaise: 500_000 },
        { sourceObligationId: "ob1", sourceReserveId: null, amountPaise: 500_000 }] } as never];
    // liquidity 45k - obligation 30k - independent reserve 5k - uncovered 2k = 8k
    expect(calculateFromSnapshot(s).result.safeToSpendPaise).toBe(800_000);
  });
  it("coverage exceeding commitment is contradictory", () => {
    const s = base();
    s.commitments = [{ id: "c1", workspaceId: WS, occurrenceId: "x", amountPaise: 100, dueOn: "2026-02-01",
      coverageAllocations: [{ sourceObligationId: "ob1", sourceReserveId: null, amountPaise: 200 }] } as never];
    expect(() => adaptTrueBalanceSnapshot(s)).toThrow(/exceed/);
  });
});
