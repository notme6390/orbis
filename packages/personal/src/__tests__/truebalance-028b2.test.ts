import { describe, it, expect } from "vitest";
import {
  calculateTrueBalance,
  TrueBalanceValidationError,
  type TBAccount,
  type TBObligation,
  type TrueBalanceInput,
} from "../truebalance";
import a2 from "./fixtures/a2-examples.json";
import b1 from "./fixtures/b1-examples.json";

const R = (n: number) => n * 100;
const acct = (id: string, gross: number, extra: Partial<TBAccount> = {}): TBAccount =>
  ({ id, kind: "bank", grossPaise: R(gross), eligible: true, ...extra });
const calc = (p: Partial<TrueBalanceInput>) => calculateTrueBalance({
  asOf: "2026-01-15", horizonEnd: "2026-01-31",
  accounts: [acct("a1", 45000)], obligations: [], reserves: [], commitments: [],
  remainingDays: 16, ...p,
});
const code = (fn: () => unknown): string => {
  try { fn(); } catch (e) {
    if (e instanceof TrueBalanceValidationError) return e.code;
    throw e;
  }
  throw new Error("expected throw");
};

describe("ORB-178 restored original examples", () => {
  for (const ex of a2) {
    it(`${ex.id} ${ex.scenario}`, () => {
      const x = calculateTrueBalance(ex.input as TrueBalanceInput);
      expect(x.safeToSpendPaise).toBe(ex.expectedSafeToSpendPaise);
      expect(x.safeToSpendPaise + x.totalDeductionsPaise).toBe(x.eligibleLiquidityPaise);
    });
  }
  for (const ex of b1) {
    it(`${ex.id} ${ex.scenario}`, () => {
      expect(calculateTrueBalance(ex.input as TrueBalanceInput).safeToSpendPaise)
        .toBe(ex.expectedSafeToSpendPaise);
    });
  }
});

describe("ORB-172 missing repayment schedule", () => {
  const emi = (extra: Partial<TBObligation>): TBObligation =>
    ({ id: "o1", classification: "emi", outstandingPaise: R(100000), ...extra });
  it("explicit schedule mode without schedule is insufficient, not zero", () => {
    expect(code(() => calc({ obligations: [emi({ protectionMode: "schedule" })] })))
      .toBe("INSUFFICIENT_INFORMATION");
  });
  it("scheduleStatus unavailable rejected even with overdue summary", () => {
    expect(code(() => calc({ obligations: [emi({ protectionMode: "schedule", scheduleStatus: "unavailable", overduePaise: R(8700) })] })))
      .toBe("INSUFFICIENT_INFORMATION");
  });
  it("verified empty schedule protects zero legitimately", () => {
    const x = calc({ obligations: [emi({ protectionMode: "schedule", scheduleStatus: "verified_empty", instalments: [] })] });
    expect(x.protectedObligationsPaise).toBe(0);
    expect(x.safeToSpendPaise).toBe(R(45000));
  });
  it("verified_empty conflicting with instalments rejected", () => {
    expect(code(() => calc({ obligations: [emi({ protectionMode: "schedule", scheduleStatus: "verified_empty", instalments: [{ id: "i1", dueOn: "2026-01-20", amountPaise: R(8700) }] })] })))
      .toBe("CONTRADICTORY_INPUT");
  });
  it("empty instalment list without verified_empty is missing information", () => {
    expect(code(() => calc({ obligations: [emi({ protectionMode: "schedule", instalments: [] })] })))
      .toBe("INSUFFICIENT_INFORMATION");
  });
  it("incompatible classification/mode: personal borrowing with schedule", () => {
    expect(code(() => calc({ obligations: [{ id: "o1", classification: "personal_borrowing", protectionMode: "schedule", outstandingPaise: R(30000), overduePaise: R(1000) }] })))
      .toBe("INCOMPATIBLE_PROTECTION_MODE");
  });
  it("incompatible: credit card with schedule mode", () => {
    expect(code(() => calc({ obligations: [{ id: "o1", classification: "credit_card_statement", protectionMode: "schedule", outstandingPaise: R(30000), overduePaise: R(1000) }] })))
      .toBe("INCOMPATIBLE_PROTECTION_MODE");
  });
  it("incompatible: EMI with statement mode", () => {
    expect(code(() => calc({ obligations: [emi({ protectionMode: "statement", statementDuePaise: R(8700) })] })))
      .toBe("INCOMPATIBLE_PROTECTION_MODE");
  });
});

describe("ORB-173 restricted repayment funding (mandatory table)", () => {
  const cases: Array<[number, number, number, number]> = [
    // protected, linked reserve, restricted overlap, expected safe (gross 45k)
    [10000, 10000, 10000, 35000],
    [20000, 10000, 10000, 25000],
    [10000, 15000, 10000, 30000],
    [10000, 10000, 5000, 35000],
    [10000, 0, 0, 35000],
  ];
  for (const [prot, linked, overlap, safe] of cases) {
    it(`protected ${prot} linked ${linked} restricted ${overlap} -> safe ${safe}`, () => {
      const x = calc({
        accounts: [acct("a1", 45000, { restrictedPaise: R(overlap) })],
        obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: R(prot) }],
        reserves: linked > 0 ? [{
          id: "r1", amountPaise: R(linked), status: "active", obligationId: "o1",
          ...(overlap > 0 ? { restrictedAccountId: "a1", restrictedOverlapPaise: R(overlap) } : {}),
        }] : [],
      });
      expect(x.safeToSpendPaise).toBe(R(safe));
      expect(x.grossProtectedObligationsPaise).toBe(R(Math.max(prot, linked)));
      expect(x.restrictedOverlapCreditPaise).toBe(R(Math.min(overlap, Math.max(prot, linked))));
    });
  }
  it("multiple linked reserves with split restricted overlap credited once in total", () => {
    const x = calc({
      accounts: [acct("a1", 45000, { restrictedPaise: R(10000) })],
      obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: R(20000) }],
      reserves: [
        { id: "r1", amountPaise: R(6000), status: "active", obligationId: "o1", restrictedAccountId: "a1", restrictedOverlapPaise: R(6000) },
        { id: "r2", amountPaise: R(6000), status: "active", obligationId: "o1", restrictedAccountId: "a1", restrictedOverlapPaise: R(4000) },
      ],
    });
    // liquidity 35k, gross max(20k,12k)=20k, credit 10k, additional 10k
    expect(x.safeToSpendPaise).toBe(R(25000));
  });
  it("overlap exceeding account restricted balance rejected", () => {
    expect(code(() => calc({
      accounts: [acct("a1", 45000, { restrictedPaise: R(5000) })],
      obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: R(10000) }],
      reserves: [{ id: "r1", amountPaise: R(10000), status: "active", obligationId: "o1", restrictedAccountId: "a1", restrictedOverlapPaise: R(10000) }],
    }))).toBe("CONTRADICTORY_INPUT");
  });
});

describe("ORB-174 coverage capacity separate from additional deduction", () => {
  const base = (explicit: boolean) => calc({
    accounts: [acct("a1", 45000, { restrictedPaise: R(10000) })],
    reserves: [{
      id: "r1", amountPaise: R(10000), status: "active", purpose: "emergency",
      restrictedAccountId: "a1", restrictedOverlapPaise: R(10000),
    }],
    commitments: [{
      id: "c1", occurrenceId: "c1-occ", amountPaise: R(10000), dueOn: "2026-01-20",
      coveredByReserveId: "r1", ...(explicit ? { coveredPaise: R(10000) } : {}),
    }],
  });
  it("mandatory implicit coverage from restricted-funded reserve -> 35k", () => {
    expect(base(false).safeToSpendPaise).toBe(R(35000));
  });
  it("mandatory explicit coverage gives identical result", () => {
    expect(base(true).safeToSpendPaise).toBe(R(35000));
  });
  it("restricted-funded coverage cannot be reused for a second commitment", () => {
    const x = calc({
      accounts: [acct("a1", 45000, { restrictedPaise: R(10000) })],
      reserves: [{ id: "r1", amountPaise: R(10000), status: "active", restrictedAccountId: "a1", restrictedOverlapPaise: R(10000) }],
      commitments: [
        { id: "c1", occurrenceId: "c1-occ", amountPaise: R(10000), dueOn: "2026-01-20", coveredByReserveId: "r1" },
        { id: "c2", occurrenceId: "c2-occ", amountPaise: R(10000), dueOn: "2026-01-21", coveredByReserveId: "r1" },
      ],
    });
    expect(x.safeToSpendPaise).toBe(R(25000)); // second commitment fully uncovered
  });
  it("obligation coverage capacity includes restricted-funded protection", () => {
    const x = calc({
      accounts: [acct("a1", 45000, { restrictedPaise: R(10000) })],
      obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: R(10000) }],
      reserves: [{ id: "r1", amountPaise: R(10000), status: "active", obligationId: "o1", restrictedAccountId: "a1", restrictedOverlapPaise: R(10000) }],
      commitments: [{ id: "c1", occurrenceId: "c1-occ", amountPaise: R(10000), dueOn: "2026-01-20", coveredByObligationId: "o1", coveredPaise: R(10000) }],
    });
    expect(x.safeToSpendPaise).toBe(R(35000));
  });
});

describe("ORB-175 financial isolation", () => {
  const attempt = (kind: TBAccount["kind"], eligible = true) => () => calc({
    accounts: [acct("a1", 45000), acct("a2", 20000, { kind, eligible, restrictedPaise: R(10000) })],
    reserves: [{ id: "r1", amountPaise: R(10000), status: "active", restrictedAccountId: "a2", restrictedOverlapPaise: R(10000) }],
  });
  it.each(["business", "receivable", "credit_card", "loan"] as const)(
    "restricted attribution from %s account rejected", (kind) => {
      expect(code(attempt(kind))).toBe("INVALID_RESTRICTED_ATTRIBUTION");
    });
  it("restricted attribution from ineligible savings rejected", () => {
    expect(code(attempt("savings", false))).toBe("INVALID_RESTRICTED_ATTRIBUTION");
  });
  it("cross-workspace account rejected in scoped snapshot", () => {
    expect(code(() => calc({
      workspaceId: "ws-personal-1",
      accounts: [acct("a1", 45000, { workspaceId: "ws-personal-1" }), acct("a2", 10000, { workspaceId: "ws-other" })],
    }))).toBe("WORKSPACE_MISMATCH");
  });
  it("matching workspace snapshot calculates normally", () => {
    const x = calc({ workspaceId: "ws-1", accounts: [acct("a1", 45000, { workspaceId: "ws-1", restrictedPaise: R(10000) })],
      reserves: [{ id: "r1", amountPaise: R(10000), status: "active", restrictedAccountId: "a1", restrictedOverlapPaise: R(10000) }] });
    expect(x.safeToSpendPaise).toBe(R(35000));
  });
  it("missing identifier rejected", () => {
    expect(code(() => calc({ accounts: [acct("", 45000)] }))).toBe("MISSING_IDENTIFIER");
  });
});

describe("ORB-176 payable consistency", () => {
  it("overdue with zero principal/interest/fees rejected", () => {
    expect(code(() => calc({ obligations: [{ id: "o1", classification: "emi", outstandingPaise: 0, overduePaise: R(8700) }] })))
      .toBe("CONTRADICTORY_INPUT");
  });
  it("confirmed overdue does not disappear under full protection", () => {
    const x = calc({ obligations: [{ id: "o1", classification: "long_term_loan", protectionMode: "full", outstandingPaise: R(5000), overduePaise: R(8700) }] });
    expect(x.protectedObligationsPaise).toBe(R(8700));
  });
  it("confirmed overdue does not disappear under acceleration", () => {
    const x = calc({ obligations: [{ id: "o1", classification: "long_term_loan", accelerated: true, outstandingPaise: R(5000), overduePaise: R(8700) }] });
    expect(x.protectedObligationsPaise).toBe(R(8700));
  });
  it("explicit protection above total payable rejected even when payable zero", () => {
    expect(code(() => calc({ obligations: [{ id: "o1", classification: "personal_borrowing", protectionMode: "explicit_partial", outstandingPaise: 0, protectedPaise: R(100) }] })))
      .toBe("CONTRADICTORY_INPUT");
  });
  it("principal+interest+fees payable protected in full", () => {
    const x = calc({ obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: R(10000), interestPayablePaise: R(500), feesPayablePaise: R(100) }] });
    expect(x.safeToSpendPaise).toBe(R(45000 - 10600));
  });
});

describe("ORB-177 explanation correctness", () => {
  it("no settled-reserve warning when interest remains payable", () => {
    const x = calc({
      obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: 0, interestPayablePaise: R(500) }],
      reserves: [{ id: "r1", amountPaise: R(500), status: "active", obligationId: "o1" }],
    });
    expect(x.warnings.map((w) => w.code)).toContain("REMAINING_INTEREST_FEES_PAYABLE");
    expect(x.warnings.map((w) => w.code)).not.toContain("SETTLED_OBLIGATION_ACTIVE_RESERVE");
  });
  it("no settled-reserve warning without an active linked reserve", () => {
    const x = calc({ obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: 0 }] });
    expect(x.warnings).toEqual([]);
  });
  it("settled obligation with active linked reserve warns with stable code", () => {
    const x = calc({
      obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: 0 }],
      reserves: [{ id: "r1", amountPaise: R(1000), status: "active", obligationId: "o1" }],
    });
    expect(x.warnings.map((w) => w.code)).toContain("SETTLED_OBLIGATION_ACTIVE_RESERVE");
  });
  it("missing statement due date warns and protects statement due", () => {
    const x = calc({ obligations: [{ id: "o1", classification: "credit_card_statement", outstandingPaise: R(18000), statementDuePaise: R(18000) }] });
    expect(x.warnings.map((w) => w.code)).toContain("STATEMENT_DUE_DATE_MISSING");
    expect(x.protectedObligationsPaise).toBe(R(18000));
  });
  it("breakdown reconciles with safe-to-spend", () => {
    const x = calc({
      accounts: [acct("a1", 45000, { restrictedPaise: R(10000) }), acct("a2", 5000, { kind: "receivable" })],
      obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: R(20000) }],
      reserves: [
        { id: "r1", amountPaise: R(10000), status: "active", obligationId: "o1", restrictedAccountId: "a1", restrictedOverlapPaise: R(10000) },
        { id: "r2", amountPaise: R(3000), status: "active", purpose: "emergency" },
      ],
      commitments: [{ id: "c1", occurrenceId: "c1-occ", amountPaise: R(4000), dueOn: "2026-01-20" }],
    });
    const sum = x.breakdown.reduce((t, b) => t + b.amountPaise, 0);
    expect(sum).toBe(x.safeToSpendPaise);
  });
});

describe("combined invariants (seeded randomized)", () => {
  it("200 scenarios: reconciliation, order independence, coverage bounds", () => {
    let seed = 42;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let n = 0; n < 200; n++) {
      const gross = Math.floor(rnd() * 200000);
      const restricted = Math.floor(rnd() * Math.min(gross, 50000));
      const obligations: TBObligation[] = [];
      const reserves: TrueBalanceInput["reserves"] = [];
      const commitments: TrueBalanceInput["commitments"] = [];
      let overlapLeft = restricted;
      const nOb = Math.floor(rnd() * 4);
      for (let i = 0; i < nOb; i++) {
        obligations.push({ id: `o${i}`, classification: "personal_borrowing", outstandingPaise: Math.floor(rnd() * 80000) });
        if (rnd() < 0.7) {
          const amt = Math.floor(rnd() * 60000);
          const overlap = Math.min(amt, Math.floor(rnd() * (overlapLeft + 1)));
          overlapLeft -= overlap;
          reserves.push({ id: `lr${i}`, amountPaise: amt, status: "active", obligationId: `o${i}`,
            ...(overlap > 0 ? { restrictedAccountId: "a1", restrictedOverlapPaise: overlap } : {}) });
        }
      }
      if (rnd() < 0.7) {
        const amt = Math.floor(rnd() * 40000);
        const overlap = Math.min(amt, Math.floor(rnd() * (overlapLeft + 1)));
        reserves.push({ id: "er", amountPaise: amt, status: "active", purpose: "emergency",
          ...(overlap > 0 ? { restrictedAccountId: "a1", restrictedOverlapPaise: overlap } : {}) });
        commitments.push({ id: "c1", occurrenceId: "c1-occ", amountPaise: Math.floor(rnd() * 50000), dueOn: "2026-01-20", coveredByReserveId: "er" });
      }
      commitments.push({ id: "c2", occurrenceId: "c2-occ", amountPaise: Math.floor(rnd() * 30000), dueOn: "2026-01-21" });
      const input: TrueBalanceInput = {
        asOf: "2026-01-15", horizonEnd: "2026-01-31",
        accounts: [{ id: "a1", kind: "bank", grossPaise: gross, restrictedPaise: restricted, eligible: true }],
        obligations, reserves, commitments, remainingDays: 16,
      };
      const x = calculateTrueBalance(input);
      expect(x.eligibleLiquidityPaise).toBe(gross - restricted);
      expect(x.safeToSpendPaise + x.totalDeductionsPaise).toBe(x.eligibleLiquidityPaise);
      expect(x.breakdown.reduce((t, b) => t + b.amountPaise, 0)).toBe(x.safeToSpendPaise);
      expect(x.dailyAllowancePaise * 16 + x.allowanceRemainderPaise).toBe(Math.max(x.safeToSpendPaise, 0));
      const shuffled = { ...input, obligations: [...obligations].reverse(), reserves: [...reserves].reverse(), commitments: [...commitments].reverse() };
      expect(calculateTrueBalance(shuffled).safeToSpendPaise).toBe(x.safeToSpendPaise);
    }
  });
  it("partial repayment preserves safe when restricted-funded", () => {
    const before = calc({
      accounts: [acct("a1", 45000, { restrictedPaise: R(10000) })],
      obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: R(30000) }],
      reserves: [{ id: "r1", amountPaise: R(10000), status: "active", obligationId: "o1", restrictedAccountId: "a1", restrictedOverlapPaise: R(10000) }],
    });
    const after = calc({
      accounts: [acct("a1", 35000)],
      obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: R(20000) }],
    });
    expect(before.safeToSpendPaise).toBe(R(15000));
    expect(after.safeToSpendPaise).toBe(before.safeToSpendPaise);
  });
  it("reversal restores prior position", () => {
    const original = calc({ obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: R(30000) }] });
    const repaid = calc({ accounts: [acct("a1", 35000)], obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: R(20000) }] });
    const reversed = calc({ obligations: [{ id: "o1", classification: "personal_borrowing", outstandingPaise: R(30000) }] });
    expect(repaid.safeToSpendPaise).toBe(original.safeToSpendPaise);
    expect(reversed).toEqual(original);
  });
});
