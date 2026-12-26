import { describe, expect, it } from "vitest";
import { adaptTrueBalanceSnapshot, calculateFromSnapshot } from "../truebalance/snapshot";

// ORB-241 regression: database-shaped snapshots (SQL nulls / explicit zeros).
const WS = "ws-1";
const R = (rupees: number) => rupees * 100;
const snap = (over: Record<string, unknown> = {}) => ({
  snapshotMode: "trusted_workspace", workspaceId: WS, workspaceType: "personal",
  asOf: "2026-01-21", horizonEnd: "2026-02-21", remainingDays: 31,
  reconciliation: { status: "ok", mismatches: [] },
  accounts: [{ id: "cash", workspaceId: WS, kind: "cash", grossPaise: R(45000), restrictedPaise: 0, eligible: true }],
  obligations: [], reserves: [], commitments: [], ...over,
});
const reserve = (over: Record<string, unknown> = {}) => ({
  id: "r1", workspaceId: WS, amountPaise: R(5000), status: "active",
  obligationId: null, purpose: "emergency", sourceId: null,
  restrictedAccountId: null, restrictedOverlapPaise: 0, ...over,
});
const commitment = (amount: number) => ({
  id: "c1", workspaceId: WS, occurrenceId: "c1-1", amountPaise: R(amount),
  dueOn: "2026-02-01",
  coverageAllocations: [{ sourceObligationId: null, sourceReserveId: "r1", amountPaise: R(5000) }],
});

describe("ORB-241 emergency reserve adapter normalization", () => {
  it("45k cash, 5k emergency reserve, null account + zero overlap -> 40k", () => {
    const s = snap({ reserves: [reserve()] });
    const { input } = adaptTrueBalanceSnapshot(s);
    expect(input.reserves[0].restrictedAccountId).toBeUndefined();
    expect(input.reserves[0].restrictedOverlapPaise).toBeUndefined();
    expect(calculateFromSnapshot(s).result.safeToSpendPaise).toBe(R(40000));
  });
  it("45k cash, 5k reserve, no overlap fields -> 40k", () => {
    const r = reserve(); delete (r as Record<string, unknown>).restrictedAccountId;
    delete (r as Record<string, unknown>).restrictedOverlapPaise;
    expect(calculateFromSnapshot(snap({ reserves: [r] })).result.safeToSpendPaise).toBe(R(40000));
  });
  it("5k reserve covering 5k commitment -> 40k (no double deduction)", () => {
    expect(calculateFromSnapshot(snap({ reserves: [reserve()], commitments: [commitment(5000)] }))
      .result.safeToSpendPaise).toBe(R(40000));
  });
  it("5k reserve partially covering 8k commitment -> 37k", () => {
    expect(calculateFromSnapshot(snap({ reserves: [reserve()], commitments: [commitment(8000)] }))
      .result.safeToSpendPaise).toBe(R(37000));
  });
  it("released 5k reserve, no commitment -> 45k", () => {
    expect(calculateFromSnapshot(snap({ reserves: [reserve({ status: "released" })] }))
      .result.safeToSpendPaise).toBe(R(45000));
  });
  it("positive overlap without account is rejected", () => {
    expect(() => adaptTrueBalanceSnapshot(snap({ reserves: [reserve({ restrictedOverlapPaise: R(100) })] })))
      .toThrow(/restrictedOverlapPaise/);
  });
  it("negative and malformed overlap are rejected", () => {
    for (const v of [-1, 1.5, "0", true]) {
      expect(() => adaptTrueBalanceSnapshot(snap({ reserves: [reserve({ restrictedOverlapPaise: v })] })))
        .toThrow(/restrictedOverlapPaise/);
    }
  });
  it("invalid restricted account is rejected", () => {
    expect(() => calculateFromSnapshot(snap({ reserves: [reserve({ restrictedAccountId: "nope", restrictedOverlapPaise: R(5000) })] })))
      .toThrow(/unknown account/);
  });
  it("valid restricted reserve overlap preserved: 45k gross, 5k restricted, 5k reserve -> 40k", () => {
    const s = snap({
      accounts: [{ id: "cash", workspaceId: WS, kind: "cash", grossPaise: R(45000), restrictedPaise: R(5000), eligible: true }],
      reserves: [reserve({ restrictedAccountId: "cash", restrictedOverlapPaise: R(5000) })],
    });
    const { input } = adaptTrueBalanceSnapshot(s);
    expect(input.reserves[0].restrictedAccountId).toBe("cash");
    expect(input.reserves[0].restrictedOverlapPaise).toBe(R(5000));
    expect(calculateFromSnapshot(s).result.safeToSpendPaise).toBe(R(40000));
  });
  it("cross-workspace reserve/account references are rejected", () => {
    expect(() => adaptTrueBalanceSnapshot(snap({ reserves: [reserve({ workspaceId: "other" })] })))
      .toThrow(/workspace/);
    const s = snap({
      accounts: [
        { id: "cash", workspaceId: WS, kind: "cash", grossPaise: R(45000), restrictedPaise: 0, eligible: true },
        { id: "other-acct", workspaceId: "other", kind: "bank", grossPaise: R(5000), restrictedPaise: R(5000), eligible: true },
      ],
      reserves: [reserve({ restrictedAccountId: "other-acct", restrictedOverlapPaise: R(5000) })],
    });
    expect(() => adaptTrueBalanceSnapshot(s)).toThrow(/workspace/);
  });
  it("zero monetary values elsewhere are not dropped", () => {
    const { input } = adaptTrueBalanceSnapshot(snap({ reserves: [reserve()] }));
    expect(input.accounts[0].restrictedPaise).toBe(0);
  });
});
