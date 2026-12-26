export type TBAccountKind =
  | "cash" | "bank" | "wallet" | "savings"
  | "credit_card" | "loan" | "receivable" | "business";

export interface TBAccount {
  id: string;
  /** Owning personal workspace; must match the snapshot workspace when set. */
  workspaceId?: string;
  kind: TBAccountKind;
  grossPaise: number;
  restrictedPaise?: number;
  eligible: boolean;
}

export interface TBInstalment {
  id: string;
  dueOn: string;
  amountPaise: number;
  principalPaise?: number;
  interestPaise?: number;
  feePaise?: number;
  paidPaise?: number;
}

export type TBObligationClassification =
  | "personal_borrowing" | "long_term_loan" | "emi"
  | "credit_card_statement" | "immediately_payable" | "other";

export type TBProtectionMode =
  | "full" | "explicit_partial" | "schedule" | "statement" | "accelerated";

export interface TBObligation {
  id: string;
  sourceDebtId?: string;
  classification?: TBObligationClassification;
  protectionMode?: TBProtectionMode;
  /** Outstanding principal; interest/fees are separate payable components. */
  outstandingPaise: number;
  interestPayablePaise?: number;
  feesPayablePaise?: number;
  protectedPaise?: number;
  /** Overdue summary; must agree with listed overdue instalments if both given. */
  overduePaise?: number;
  instalments?: TBInstalment[];
  accelerated?: boolean;
  statementDuePaise?: number;
  statementDueOn?: string;
  /** ORB-227 current statement identity/billed/paid; due = billed - paid. */
  statementId?: string;
  statementBilledPaise?: number;
  statementPaidPaise?: number;
  /** Total payable not yet billed on the current statement. */
  unbilledPaise?: number;
  /**
   * Schedule availability (ORB-172): "verified_empty" means the schedule was
   * checked and genuinely has no instalments; "unavailable" (or omission
   * with no instalments/overdue data) is missing information, never zero.
   */
  scheduleStatus?: "available" | "verified_empty" | "unavailable";
  /** ORB-180 schedule completeness through the protection horizon. */
  scheduleCompleteness?: "complete" | "verified_empty" | "incomplete" | "unavailable";
  /** Date through which the schedule is verified complete (inclusive). */
  scheduleCompleteThrough?: string;
  workspaceId?: string;
}

export type TBReservePurpose = "emergency" | "goal" | "obligation" | "other";

export interface TBReserve {
  id: string;
  amountPaise: number;
  status: "active" | "released";
  obligationId?: string;
  purpose?: TBReservePurpose;
  sourceId?: string;
  restrictedAccountId?: string;
  restrictedOverlapPaise?: number;
  workspaceId?: string;
}

export interface TBCommitment {
  id: string;
  occurrenceId: string;
  amountPaise: number;
  dueOn: string;
  coveredByObligationId?: string;
  coveredByReserveId?: string;
  coveredPaise?: number;
  workspaceId?: string;
}

export interface TBPlanning {
  mode: "payday" | "calendar_month" | "explicit_cycle";
  paydayDayOfMonth?: number;
  cycleEndExclusiveOn?: string;
  includeAsOf?: boolean;
}

export interface TrueBalanceInput {
  /** Trusted workspace-scoped snapshot identity (ORB-175). The engine is a
   * pure calculator, not a substitute for database authorization/RLS. */
  workspaceId?: string;
  /** ORB-181: trusted_workspace requires consistent attribution on every
   * source; local_fixture is the documented standalone adapter mode. */
  snapshotMode?: "trusted_workspace" | "local_fixture";
  workspaceType?: "personal" | "business";
  asOf: string;
  horizonEnd: string;
  accounts: TBAccount[];
  obligations: TBObligation[];
  reserves: TBReserve[];
  commitments: TBCommitment[];
  remainingDays?: number;
  planning?: TBPlanning;
}

export interface Breakdown {
  kind: string;
  id: string;
  amountPaise: number;
  reason: string;
}

export interface TBWarning {
  /** Stable machine-readable identifier, e.g. "NEGATIVE_SAFE_TO_SPEND". */
  code: string;
  id?: string;
  message: string;
}

export interface TrueBalanceResult {
  eligibleLiquidityPaise: number;
  grossEligiblePaise: number;
  restrictedPaise: number;
  /** Additional obligation deduction after restricted-overlap credit. */
  protectedObligationsPaise: number;
  /** Gross protected amount before restricted-overlap credit (ORB-173). */
  grossProtectedObligationsPaise: number;
  /** Restricted funds already excluded from liquidity and credited once. */
  restrictedOverlapCreditPaise: number;
  independentReservesPaise: number;
  uncoveredCommitmentsPaise: number;
  totalDeductionsPaise: number;
  safeToSpendPaise: number;
  shortfallPaise: number;
  remainingDays: number;
  dailyAllowancePaise: number;
  allowanceRemainderPaise: number;
  breakdown: Breakdown[];
  warnings: TBWarning[];
}

export class TrueBalanceValidationError extends Error {
  readonly code: string;
  readonly field?: string;
  constructor(code: string, message: string, field?: string) {
    super(message);
    this.name = "TrueBalanceValidationError";
    this.code = code;
    this.field = field;
  }
}
