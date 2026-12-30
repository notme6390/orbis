import { describe, expect, it } from "vitest";
import { calculateTrueBalance } from "../truebalance/index";

// Directive 028E.1 mandatory scenarios through production engine.
const base = { workspaceId: "ws", snapshotMode: "local_fixture" as const, workspaceType: "personal" as const, asOf: "2026-12-26", horizonEnd: "2027-01-25", planning: { mode: "calendar_month" as const } };
const cash = (paise: number) => [{ id: "cash", workspaceId: "ws", kind: "cash" as const, grossPaise: paise, eligible: true }];
const borrow = (outstandingPaise: number) => [{ id: "ob1", workspaceId: "ws", classification: "personal_borrowing" as const, protectionMode: "full" as const, outstandingPaise }];

describe("028E UI scenarios", () => {
  it("15k + 30k borrowing = 45k cash, 15k safe", () => {
    const r = calculateTrueBalance({ ...base, accounts: cash(4500000), obligations: borrow(3000000), reserves: [], commitments: [] });
    expect(r.eligibleLiquidityPaise).toBe(4500000); expect(r.safeToSpendPaise).toBe(1500000);
  });
  it("partial repayment preserves protection; complete clears", () => {
    expect(calculateTrueBalance({ ...base, accounts: cash(3500000), obligations: borrow(2000000), reserves: [], commitments: [] }).safeToSpendPaise).toBe(1500000);
    expect(calculateTrueBalance({ ...base, accounts: cash(1500000), obligations: [], reserves: [], commitments: [] }).safeToSpendPaise).toBe(1500000);
  });
  it("emergency reserve 5k on 45k = 40k safe", () => {
    const r = calculateTrueBalance({ ...base, accounts: cash(4500000), obligations: [], reserves: [{ id: "r1", workspaceId: "ws", amountPaise: 500000, status: "active", purpose: "emergency" }], commitments: [] });
    expect(r.safeToSpendPaise).toBe(4000000);
  });
  it("reserve covering commitment: no double deduction; partial = 37k", () => {
    const reserve = [{ id: "r1", workspaceId: "ws", amountPaise: 500000, status: "active" as const, purpose: "emergency" as const }];
    const full = calculateTrueBalance({ ...base, accounts: cash(4500000), obligations: [], reserves: reserve, commitments: [{ id: "c1", occurrenceId: "c1", workspaceId: "ws", amountPaise: 500000, dueOn: "2027-01-05", coveredByReserveId: "r1", coveredPaise: 500000 }] });
    expect(full.safeToSpendPaise).toBe(4000000);
    const partial = calculateTrueBalance({ ...base, accounts: cash(4500000), obligations: [], reserves: reserve, commitments: [{ id: "c1", occurrenceId: "c1", workspaceId: "ws", amountPaise: 800000, dueOn: "2027-01-05", coveredByReserveId: "r1", coveredPaise: 500000 }] });
    expect(partial.safeToSpendPaise).toBe(3700000);
  });
  it("unavailable schedule never optimistic", () => {
    expect(() => calculateTrueBalance({ ...base, accounts: cash(4500000), obligations: [{ id: "emi", workspaceId: "ws", classification: "emi", protectionMode: "schedule", outstandingPaise: 3000000, scheduleStatus: "unavailable" }], reserves: [], commitments: [] })).toThrow();
  });
});
