import { describe, expect, it } from "vitest";
import {
  addDays,
  calculateTrueBalance,
  diffDays,
  parseDateOnly,
  remainingSpendingDays,
  TrueBalanceValidationError,
  type TBAccount,
  type TBCommitment,
  type TBObligation,
  type TBReserve,
  type TrueBalanceInput,
} from "../truebalance";

const R = (rupees: number) => rupees * 100;
const acct = (id: string, grossPaise: number, extra: Partial<TBAccount> = {}): TBAccount =>
  ({ id, kind: "bank", grossPaise, eligible: true, ...extra });
const calc = (p: Partial<TrueBalanceInput>) =>
  calculateTrueBalance({
    asOf: "2026-01-01", horizonEnd: "2026-01-31",
    accounts: [acct("a1", R(50000))], obligations: [], reserves: [], commitments: [],
    remainingDays: 10, ...p,
  });
const obligation = (extra: Partial<TBObligation>): TBObligation =>
  ({ id: "o1", outstandingPaise: R(30000), ...extra });
const commitment = (extra: Partial<TBCommitment>): TBCommitment =>
  ({ id: "c1", occurrenceId: "occ-1", amountPaise: R(10000), dueOn: "2026-01-10", ...extra });

describe("ORB-159 explicit protection policy", () => {
  it("mandatory: personal borrowing defaults to full protection", () => {
    const x = calc({
      accounts: [acct("a1", R(45000))],
      obligations: [obligation({ classification: "personal_borrowing" })],
    });
    expect(x.safeToSpendPaise).toBe(R(15000));
  });
  it("unclassified obligation with no policy defaults to full, never zero", () => {
    expect(calc({ accounts: [acct("a1", R(45000))], obligations: [obligation({})] })
      .safeToSpendPaise).toBe(R(15000));
  });
  it("immediately payable defaults to full incl interest and fees", () => {
    const x = calc({
      obligations: [obligation({
        classification: "immediately_payable",
        interestPayablePaise: R(500), feesPayablePaise: R(100),
      })],
    });
    expect(x.protectedObligationsPaise).toBe(R(30600));
  });
  it("long-term loan without schedule/policy is unavailable, not zero", () => {
    expect(() => calc({ obligations: [obligation({ classification: "long_term_loan" })] }))
      .toThrowError(TrueBalanceValidationError);
    try {
      calc({ obligations: [obligation({ classification: "long_term_loan" })] });
    } catch (e) {
      expect((e as TrueBalanceValidationError).code).toBe("INSUFFICIENT_INFORMATION");
    }
  });
  it("EMI without schedule/policy is unavailable", () => {
    expect(() => calc({ obligations: [obligation({ classification: "emi" })] }))
      .toThrow(/not treated as zero/);
  });
  it("credit card without statement amount is unavailable", () => {
    expect(() => calc({ obligations: [obligation({ classification: "credit_card_statement" })] }))
      .toThrow(/statementDuePaise/);
  });
  it("explicit_partial without protectedPaise is unavailable", () => {
    expect(() => calc({ obligations: [obligation({ protectionMode: "explicit_partial" })] }))
      .toThrow(/protectedPaise/);
  });
  it("explicit partial exceeding total payable is contradictory", () => {
    expect(() => calc({
      obligations: [obligation({ protectionMode: "explicit_partial", protectedPaise: R(31000) })],
    })).toThrow(/exceeds total payable/);
  });
  it("accelerated flag conflicting with protectionMode rejected", () => {
    expect(() => calc({
      obligations: [obligation({ accelerated: true, protectionMode: "schedule" })],
    })).toThrow(/conflicts/);
  });
  it("missing remainingDays and planning is unavailable (no system date)", () => {
    const input: TrueBalanceInput = {
      asOf: "2026-01-01", horizonEnd: "2026-01-31",
      accounts: [], obligations: [], reserves: [], commitments: [],
    };
    expect(() => calculateTrueBalance(input)).toThrow(/never reads the system date/);
  });
});

describe("ORB-160/161 commitment coverage integrity", () => {
  it("scenario 1: false coverage without source rejected", () => {
    expect(() => calc({ commitments: [commitment({ coveredPaise: R(10000) })] }))
      .toThrow(/without a valid coverage source/);
  });
  it("scenario 1b: uncovered commitment fully deducted", () => {
    expect(calc({ commitments: [commitment({})] }).uncoveredCommitmentsPaise).toBe(R(10000));
  });
  it("scenario 2: 5k protection cannot cover two 5k commitments explicitly", () => {
    expect(() => calc({
      obligations: [obligation({ outstandingPaise: R(5000), protectedPaise: R(5000) })],
      commitments: [
        commitment({ id: "c1", occurrenceId: "o-1", amountPaise: R(5000), coveredByObligationId: "o1", coveredPaise: R(5000) }),
        commitment({ id: "c2", occurrenceId: "o-2", amountPaise: R(5000), coveredByObligationId: "o1", coveredPaise: R(5000) }),
      ],
    })).toThrow(/cannot be reused/);
  });
  it("scenario 2b: implicit coverage allocates pool once, second is uncovered", () => {
    const x = calc({
      obligations: [obligation({ outstandingPaise: R(5000), protectedPaise: R(5000) })],
      commitments: [
        commitment({ id: "c1", occurrenceId: "o-1", amountPaise: R(5000), coveredByObligationId: "o1" }),
        commitment({ id: "c2", occurrenceId: "o-2", amountPaise: R(5000), coveredByObligationId: "o1" }),
      ],
    });
    expect(x.uncoveredCommitmentsPaise).toBe(R(5000));
    expect(x.totalDeductionsPaise).toBe(R(10000));
  });
  it("scenario 3: 10k protection vs 15k commitment leaves 5k uncovered", () => {
    const x = calc({
      obligations: [obligation({ outstandingPaise: R(10000), protectedPaise: R(10000) })],
      commitments: [commitment({ amountPaise: R(15000), coveredByObligationId: "o1", coveredPaise: R(10000) })],
    });
    expect(x.uncoveredCommitmentsPaise).toBe(R(5000));
  });
  it("scenario 4: fully represented commitment adds no duplicate deduction", () => {
    const x = calc({
      obligations: [obligation({ outstandingPaise: R(10000), protectedPaise: R(10000) })],
      commitments: [commitment({ coveredByObligationId: "o1" })],
    });
    expect(x.totalDeductionsPaise).toBe(R(10000));
  });
  it("scenario 5: zero-coverage obligation cannot make commitment disappear", () => {
    const x = calc({
      obligations: [obligation({ outstandingPaise: R(10000), protectedPaise: 0 })],
      commitments: [commitment({ coveredByObligationId: "o1" })],
    });
    expect(x.uncoveredCommitmentsPaise).toBe(R(10000));
  });
  it("coverage allocation is input-order independent (permutations)", () => {
    const commitments: TBCommitment[] = [
      commitment({ id: "c1", occurrenceId: "o-1", amountPaise: R(4000), dueOn: "2026-01-05", coveredByObligationId: "o1" }),
      commitment({ id: "c2", occurrenceId: "o-2", amountPaise: R(4000), dueOn: "2026-01-06", coveredByObligationId: "o1" }),
      commitment({ id: "c3", occurrenceId: "o-3", amountPaise: R(4000), dueOn: "2026-01-07", coveredByObligationId: "o1" }),
    ];
    const base = { obligations: [obligation({ outstandingPaise: R(9000), protectedPaise: R(9000) })] };
    const forward = calc({ ...base, commitments });
    const reversed = calc({ ...base, commitments: [...commitments].reverse() });
    const rotated = calc({ ...base, commitments: [commitments[1], commitments[2], commitments[0]] });
    expect(forward.uncoveredCommitmentsPaise).toBe(R(3000));
    expect(reversed.safeToSpendPaise).toBe(forward.safeToSpendPaise);
    expect(rotated.safeToSpendPaise).toBe(forward.safeToSpendPaise);
    expect(reversed.breakdown).toEqual(forward.breakdown);
  });
  it("explicit coverage wins pool before implicit regardless of order", () => {
    const commitments: TBCommitment[] = [
      commitment({ id: "c1", occurrenceId: "o-1", amountPaise: R(5000), coveredByObligationId: "o1" }),
      commitment({ id: "c2", occurrenceId: "o-2", amountPaise: R(5000), coveredByObligationId: "o1", coveredPaise: R(5000) }),
    ];
    const x = calc({
      obligations: [obligation({ outstandingPaise: R(5000), protectedPaise: R(5000) })],
      commitments,
    });
    expect(x.uncoveredCommitmentsPaise).toBe(R(5000));
  });
  it("independent reserve can cover a commitment without double deduction", () => {
    const reserves: TBReserve[] = [{ id: "r1", amountPaise: R(8000), status: "active", purpose: "goal" }];
    const x = calc({ reserves, commitments: [commitment({ amountPaise: R(8000), coveredByReserveId: "r1" })] });
    expect(x.totalDeductionsPaise).toBe(R(8000));
  });
  it("released reserve cannot be a coverage source", () => {
    expect(() => calc({
      reserves: [{ id: "r1", amountPaise: R(8000), status: "released" }],
      commitments: [commitment({ coveredByReserveId: "r1" })],
    })).toThrow(/independent active reserve/);
  });
  it("two coverage sources on one commitment rejected", () => {
    expect(() => calc({
      obligations: [obligation({ protectedPaise: R(1000) })],
      reserves: [{ id: "r1", amountPaise: R(1000), status: "active" }],
      commitments: [commitment({ coveredByObligationId: "o1", coveredByReserveId: "r1" })],
    })).toThrow(/two coverage sources/);
  });
  it("commitment outside horizon does not consume coverage pool", () => {
    const x = calc({
      obligations: [obligation({ outstandingPaise: R(5000), protectedPaise: R(5000) })],
      commitments: [
        commitment({ id: "c1", occurrenceId: "o-1", amountPaise: R(5000), dueOn: "2026-03-01", coveredByObligationId: "o1" }),
        commitment({ id: "c2", occurrenceId: "o-2", amountPaise: R(5000), dueOn: "2026-01-10", coveredByObligationId: "o1" }),
      ],
    });
    expect(x.uncoveredCommitmentsPaise).toBe(0);
  });
});

describe("ORB-162/163 EMI, interest and overdue correctness", () => {
  it("mandatory: same overdue EMI represented twice deducts once", () => {
    const x = calc({
      accounts: [acct("a1", R(45000))],
      obligations: [obligation({
        classification: "emi", outstandingPaise: R(100000), overduePaise: R(8700),
        instalments: [{ id: "i1", dueOn: "2025-12-15", amountPaise: R(8700) }],
      })],
    });
    expect(x.protectedObligationsPaise).toBe(R(8700));
    expect(x.safeToSpendPaise).toBe(R(36300));
  });
  it("contradictory overdue summary vs instalments rejected", () => {
    expect(() => calc({
      obligations: [obligation({
        classification: "emi", overduePaise: R(9000),
        instalments: [{ id: "i1", dueOn: "2025-12-15", amountPaise: R(8700) }],
      })],
    })).toThrow(/one authoritative representation/);
  });
  it("mandatory: final interest makes payable exceed principal", () => {
    const x = calc({
      accounts: [acct("a1", R(45000))],
      obligations: [obligation({
        classification: "personal_borrowing", outstandingPaise: R(10000),
        interestPayablePaise: R(500),
      })],
    });
    expect(x.safeToSpendPaise).toBe(R(34500));
  });
  it("schedule protection not capped at principal when interest/fees remain", () => {
    const x = calc({
      obligations: [obligation({
        classification: "emi", outstandingPaise: R(1000),
        instalments: [{
          id: "i1", dueOn: "2026-01-15", amountPaise: R(1600),
          principalPaise: R(1000), interestPaise: R(500), feePaise: R(100),
        }],
      })],
    });
    expect(x.protectedObligationsPaise).toBe(R(1600));
  });
  it("instalment components must sum to amount", () => {
    expect(() => calc({
      obligations: [obligation({
        classification: "emi",
        instalments: [{
          id: "i1", dueOn: "2026-01-15", amountPaise: R(1600),
          principalPaise: R(1000), interestPaise: R(500),
        }],
      })],
    })).toThrow(/principal\+interest\+fee/);
  });
  it("interest-only repayment snapshot: principal unchanged, payable falls", () => {
    const before = calc({
      accounts: [acct("a1", R(45000))],
      obligations: [obligation({
        classification: "personal_borrowing", outstandingPaise: R(10000),
        interestPayablePaise: R(500),
      })],
    });
    const after = calc({
      accounts: [acct("a1", R(44500))],
      obligations: [obligation({
        classification: "personal_borrowing", outstandingPaise: R(10000),
        interestPayablePaise: 0,
      })],
    });
    expect(before.safeToSpendPaise).toBe(R(34500));
    expect(after.safeToSpendPaise).toBe(R(34500)); // interest paid from cash: one effect
  });
  it("overdue summary plus future instalment both protected", () => {
    const x = calc({
      obligations: [obligation({
        classification: "emi", outstandingPaise: R(100000), overduePaise: R(8700),
        instalments: [{ id: "i2", dueOn: "2026-01-15", amountPaise: R(8700) }],
      })],
    });
    expect(x.protectedObligationsPaise).toBe(R(17400));
  });
  it("partially paid overdue instalment protects remainder only", () => {
    const x = calc({
      obligations: [obligation({
        classification: "emi", outstandingPaise: R(100000),
        instalments: [{ id: "i1", dueOn: "2025-12-15", amountPaise: R(8700), paidPaise: R(3700) }],
      })],
    });
    expect(x.protectedObligationsPaise).toBe(R(5000));
  });
  it("accelerated protects principal plus interest and fees", () => {
    const x = calc({
      obligations: [obligation({
        classification: "long_term_loan", accelerated: true,
        outstandingPaise: R(20000), interestPayablePaise: R(800), feesPayablePaise: R(200),
      })],
    });
    expect(x.protectedObligationsPaise).toBe(R(21000));
  });
  it("statement due after horizon not protected yet; overdue still is", () => {
    const x = calc({
      obligations: [obligation({
        classification: "credit_card_statement", outstandingPaise: R(30000),
        statementDuePaise: R(12000), statementDueOn: "2026-02-15", overduePaise: R(1000),
      })],
    });
    expect(x.protectedObligationsPaise).toBe(R(1000));
  });
  it("statement due within horizon protected in full", () => {
    const x = calc({
      obligations: [obligation({
        classification: "credit_card_statement", outstandingPaise: R(30000),
        statementDuePaise: R(12000), statementDueOn: "2026-01-20",
      })],
    });
    expect(x.protectedObligationsPaise).toBe(R(12000));
  });
});

describe("ORB-164/166/167 calendar and planning", () => {
  it.each(["2026-02-29", "2026-02-30", "2026-04-31", "2026-13-01", "2026-00-10",
    "2026-01-00", "2026-1-01", "01/01/2026", "20260101", "2026-01-32"])(
    "rejects invalid date %s", (d) => {
      expect(() => parseDateOnly(d)).toThrow(/Invalid date/);
      expect(() => calc({ asOf: d })).toThrow(/Invalid date/);
    });
  it("accepts valid leap date 2028-02-29", () => {
    expect(parseDateOnly("2028-02-29")).toEqual({ year: 2028, month: 2, day: 29 });
    expect(parseDateOnly("2000-02-29").day).toBe(29);
    expect(() => parseDateOnly("1900-02-29")).toThrow(/Invalid date/);
  });
  it("date arithmetic across month/year boundaries", () => {
    expect(addDays("2026-01-31", 1)).toBe("2026-02-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(diffDays("2026-01-01", "2027-01-01")).toBe(365);
    expect(diffDays("2028-01-01", "2029-01-01")).toBe(366);
  });
  it("calendar-month remaining days include asOf by default", () => {
    expect(remainingSpendingDays("2026-01-01", { mode: "calendar_month" })).toBe(31);
    expect(remainingSpendingDays("2026-01-31", { mode: "calendar_month" })).toBe(1);
    expect(remainingSpendingDays("2028-02-01", { mode: "calendar_month" })).toBe(29);
    expect(remainingSpendingDays("2026-01-01", { mode: "calendar_month", includeAsOf: false })).toBe(30);
  });
  it("payday cycle: days until next payday, salary not counted as cash", () => {
    expect(remainingSpendingDays("2026-01-10", { mode: "payday", paydayDayOfMonth: 1 })).toBe(22);
    expect(remainingSpendingDays("2026-01-01", { mode: "payday", paydayDayOfMonth: 1 })).toBe(31);
    expect(remainingSpendingDays("2026-01-31", { mode: "payday", paydayDayOfMonth: 31 })).toBe(28);
    const x = calc({
      accounts: [acct("a1", R(31000))], remainingDays: undefined,
      planning: { mode: "payday", paydayDayOfMonth: 1 },
    });
    expect(x.remainingDays).toBe(31);
    expect(x.dailyAllowancePaise).toBe(R(1000));
    expect(x.safeToSpendPaise).toBe(R(31000));
  });
  it("payday day clamped at month end", () => {
    expect(remainingSpendingDays("2026-02-10", { mode: "payday", paydayDayOfMonth: 31 })).toBe(18);
  });
  it("explicit cycle with zero remaining days is safe", () => {
    const x = calc({
      remainingDays: undefined,
      planning: { mode: "explicit_cycle", cycleEndExclusiveOn: "2026-01-01" },
    });
    expect(x.remainingDays).toBe(0);
    expect(x.dailyAllowancePaise).toBe(0);
    expect(x.allowanceRemainderPaise).toBe(R(50000));
  });
  it("remainingDays contradicting planning rejected", () => {
    expect(() => calc({ remainingDays: 5, planning: { mode: "calendar_month" } }))
      .toThrow(/disagrees with planning/);
  });
  it("invalid instalment/commitment/statement dates rejected", () => {
    expect(() => calc({
      obligations: [obligation({
        classification: "emi",
        instalments: [{ id: "i1", dueOn: "2026-02-30", amountPaise: R(100) }],
      })],
    })).toThrow(/Invalid date/);
    expect(() => calc({ commitments: [commitment({ dueOn: "2026-04-31" })] }))
      .toThrow(/Invalid date/);
    expect(() => calc({
      obligations: [obligation({
        classification: "credit_card_statement", statementDuePaise: R(100),
        statementDueOn: "2026-02-29",
      })],
    })).toThrow(/Invalid date/);
  });
});

describe("ORB-165 restricted fund attribution", () => {
  it("mandatory: same funds as restricted + emergency reserve counted once", () => {
    const x = calc({
      accounts: [acct("a1", R(45000), { restrictedPaise: R(10000) })],
      reserves: [{
        id: "r1", amountPaise: R(10000), status: "active", purpose: "emergency",
        restrictedAccountId: "a1", restrictedOverlapPaise: R(10000),
      }],
    });
    expect(x.safeToSpendPaise).toBe(R(35000));
  });
  it("mandatory: separate independent emergency reserve deducted again", () => {
    const x = calc({
      accounts: [acct("a1", R(45000), { restrictedPaise: R(10000) })],
      reserves: [{ id: "r1", amountPaise: R(10000), status: "active", purpose: "emergency" }],
    });
    expect(x.safeToSpendPaise).toBe(R(25000));
  });
  it("partial overlap deducts only the non-restricted part", () => {
    const x = calc({
      accounts: [acct("a1", R(45000), { restrictedPaise: R(6000) })],
      reserves: [{
        id: "r1", amountPaise: R(10000), status: "active", purpose: "goal",
        restrictedAccountId: "a1", restrictedOverlapPaise: R(6000),
      }],
    });
    expect(x.safeToSpendPaise).toBe(R(35000));
  });
  it("overlap claims exceeding restricted balance rejected", () => {
    expect(() => calc({
      accounts: [acct("a1", R(45000), { restrictedPaise: R(5000) })],
      reserves: [
        { id: "r1", amountPaise: R(5000), status: "active", restrictedAccountId: "a1", restrictedOverlapPaise: R(5000) },
        { id: "r2", amountPaise: R(5000), status: "active", restrictedAccountId: "a1", restrictedOverlapPaise: R(5000) },
      ],
    })).toThrow(/only 500000 is restricted/);
  });
  it("overlap without account (or vice versa) rejected as ambiguous", () => {
    expect(() => calc({
      reserves: [{ id: "r1", amountPaise: R(100), status: "active", restrictedOverlapPaise: R(100) }],
    })).toThrow(/must be supplied together/);
  });
  it("same underlying funds in two active reserves rejected via sourceId", () => {
    expect(() => calc({
      reserves: [
        { id: "r1", amountPaise: R(100), status: "active", sourceId: "fund-1" },
        { id: "r2", amountPaise: R(100), status: "active", sourceId: "fund-1" },
      ],
    })).toThrow(/Duplicate reserve source/);
  });
  it("linked reserve overlapping restricted funds not double deducted", () => {
    const x = calc({
      accounts: [acct("a1", R(45000), { restrictedPaise: R(10000) })],
      obligations: [obligation({ classification: "personal_borrowing", outstandingPaise: R(10000) })],
      reserves: [{
        id: "r1", amountPaise: R(10000), status: "active", obligationId: "o1",
        restrictedAccountId: "a1", restrictedOverlapPaise: R(10000),
      }],
    });
    // ORB-173 supersedes the 028B.1 expectation: liquidity 35k; gross
    // deduction max(10k, 10k linked) minus 10k restricted overlap = 0
    // additional, so the restricted funds are not deducted twice.
    expect(x.safeToSpendPaise).toBe(R(35000));
  });
});

describe("before/after snapshot relationships", () => {
  it("borrowing fully protected: cash and protection rise equally", () => {
    const before = calc({ accounts: [acct("a1", R(15000))] });
    const after = calc({
      accounts: [acct("a1", R(45000))],
      obligations: [obligation({ classification: "personal_borrowing" })],
    });
    expect(after.safeToSpendPaise).toBe(before.safeToSpendPaise);
  });
  it("principal repayment of fully protected borrowing preserves spending power", () => {
    const before = calc({
      accounts: [acct("a1", R(45000))],
      obligations: [obligation({ classification: "personal_borrowing" })],
    });
    const after = calc({
      accounts: [acct("a1", R(35000))],
      obligations: [obligation({ classification: "personal_borrowing", outstandingPaise: R(20000) })],
    });
    expect(before.safeToSpendPaise).toBe(R(15000));
    expect(after.safeToSpendPaise).toBe(R(15000));
  });
  it("lending: receivable does not raise spending power; collection raises once", () => {
    const lent = calc({
      accounts: [acct("a1", R(40000)), acct("a2", R(10000), { kind: "receivable", eligible: false })],
    });
    const collected = calc({ accounts: [acct("a1", R(50000))] });
    expect(lent.safeToSpendPaise).toBe(R(40000));
    expect(collected.safeToSpendPaise).toBe(R(50000));
  });
  it("settlement then reversal restores prior position", () => {
    const owing = calc({
      accounts: [acct("a1", R(45000))],
      obligations: [obligation({ classification: "personal_borrowing" })],
    });
    const settled = calc({
      accounts: [acct("a1", R(15000))],
      obligations: [obligation({ classification: "personal_borrowing", outstandingPaise: 0 })],
    });
    const reversed = calc({
      accounts: [acct("a1", R(45000))],
      obligations: [obligation({ classification: "personal_borrowing" })],
    });
    expect(settled.safeToSpendPaise).toBe(owing.safeToSpendPaise);
    expect(reversed).toEqual(owing);
  });
  it("internal transfer between eligible accounts preserves spending power", () => {
    const before = calc({ accounts: [acct("a1", R(50000)), acct("a2", 0)] });
    const after = calc({ accounts: [acct("a1", R(20000)), acct("a2", R(30000))] });
    expect(after.safeToSpendPaise).toBe(before.safeToSpendPaise);
  });
});

describe("randomized reproducible invariants", () => {
  // Deterministic LCG so failures reproduce exactly.
  function rng(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 0x100000000;
    };
  }
  it("invariants hold across 200 generated scenarios", () => {
    const rand = rng(20261226);
    for (let n = 0; n < 200; n++) {
      const cash = Math.floor(rand() * 200000) * 100;
      const restrictedAmt = Math.floor(rand() * Math.max(cash / 100, 1)) * 100;
      const obligations: TBObligation[] = [];
      const reserves: TBReserve[] = [];
      const commitments: TBCommitment[] = [];
      const obligationCount = Math.floor(rand() * 4);
      for (let i = 0; i < obligationCount; i++) {
        obligations.push({
          id: `o${i}`, classification: "personal_borrowing",
          outstandingPaise: Math.floor(rand() * 50000) * 100,
          interestPayablePaise: Math.floor(rand() * 1000) * 100,
        });
        if (rand() < 0.5) {
          reserves.push({
            id: `lr${i}`, amountPaise: Math.floor(rand() * 20000) * 100,
            status: rand() < 0.8 ? "active" : "released", obligationId: `o${i}`,
          });
        }
      }
      if (rand() < 0.7) {
        reserves.push({
          id: "er", amountPaise: Math.floor(rand() * 30000) * 100,
          status: "active", purpose: "emergency",
        });
      }
      const commitmentCount = Math.floor(rand() * 4);
      for (let i = 0; i < commitmentCount; i++) {
        commitments.push({
          id: `c${i}`, occurrenceId: `occ-${i}`,
          amountPaise: Math.floor(rand() * 15000) * 100, dueOn: "2026-01-15",
          ...(obligationCount > 0 && rand() < 0.5
            ? { coveredByObligationId: `o${Math.floor(rand() * obligationCount)}` }
            : {}),
        });
      }
      const input: TrueBalanceInput = {
        asOf: "2026-01-01", horizonEnd: "2026-01-31",
        accounts: [acct("a1", cash, { restrictedPaise: Math.min(restrictedAmt, cash) })],
        obligations, reserves, commitments,
        remainingDays: 1 + Math.floor(rand() * 31),
      };
      const x = calculateTrueBalance(input);
      // 1. Liquidity = gross - restricted.
      expect(x.eligibleLiquidityPaise).toBe(x.grossEligiblePaise - x.restrictedPaise);
      // 2. Safe + deductions = liquidity.
      expect(x.safeToSpendPaise + x.totalDeductionsPaise).toBe(x.eligibleLiquidityPaise);
      // 12. Negative safe remains visible as shortfall.
      expect(x.shortfallPaise).toBe(Math.max(-x.safeToSpendPaise, 0));
      // 13. Daily allowance across period never exceeds positive safe.
      expect(x.dailyAllowancePaise * x.remainingDays + x.allowanceRemainderPaise)
        .toBe(Math.max(x.safeToSpendPaise, 0));
      expect(x.allowanceRemainderPaise).toBeLessThan(Math.max(x.remainingDays, 1));
      // 14. Deterministic and order-independent.
      const shuffled: TrueBalanceInput = {
        ...input,
        obligations: [...obligations].reverse(),
        reserves: [...reserves].reverse(),
        commitments: [...commitments].reverse(),
      };
      expect(calculateTrueBalance(shuffled).safeToSpendPaise).toBe(x.safeToSpendPaise);
      expect(calculateTrueBalance(input)).toEqual(x);
    }
  });
});
