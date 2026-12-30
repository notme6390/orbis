import { calculateTrueBalance } from "./calculate";
import { parseDateOnly } from "./dates";
import {
  TrueBalanceValidationError,
  type TBAccount, type TBCommitment, type TBObligation, type TBReserve,
  type TrueBalanceInput, type TrueBalanceResult,
} from "./types";

/**
 * ORB-189/190/191: typed, validated adapter between the database
 * `fi_truebalance_snapshot` JSON and `calculateTrueBalance`.
 *
 * Contract rules:
 * - SQL null / absent optional fields become `undefined`; legitimate zero
 *   monetary amounts are preserved (never dropped or treated as missing).
 * - Malformed or contradictory snapshots are rejected with structured
 *   errors; nothing is silently coerced to zero.
 * - Historical released reserves are historical records: they are carried
 *   through with status "released" (the engine excludes them) and must not
 *   create orphan errors even if their obligation is settled/archived.
 * - A reconciliation discrepancy makes the result unreliable: calculation
 *   is refused instead of displaying an optimistic Safe-to-Spend.
 * - The snapshot never carries an authoritative Safe-to-Spend; if one is
 *   present it is ignored (never trusted) and flagged in warnings upstream.
 */
export interface SnapshotReconciliation {
  status: "ok" | "discrepancy";
  mismatches?: Array<{ obligationId: string; cachedPaise: number; ledgerPaise: number }>;
}

export interface AdaptedSnapshot {
  input: TrueBalanceInput;
  reconciliation: SnapshotReconciliation;
  /** Non-fatal contract observations (e.g. ignored client safe value). */
  notes: string[];
}

function fail(code: string, message: string, field?: string): never {
  throw new TrueBalanceValidationError(code, message, field);
}
function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function reqStr(o: Record<string, unknown>, k: string, ctx: string): string {
  const v = o[k];
  if (typeof v !== "string" || v.length === 0) fail("MALFORMED_SNAPSHOT", `${ctx}.${k} must be a non-empty string`, k);
  return v as string;
}
/** Optional string: null/absent -> undefined; wrong type -> reject. */
function optStr(o: Record<string, unknown>, k: string, ctx: string): string | undefined {
  const v = o[k];
  if (v === null || v === undefined) return undefined;
  if (typeof v !== "string") fail("MALFORMED_SNAPSHOT", `${ctx}.${k} must be a string or null`, k);
  return v === "" ? undefined : v;
}
/** Required integer paise (zero is legitimate and preserved). */
function reqPaise(o: Record<string, unknown>, k: string, ctx: string, allowNegative = false): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || (!allowNegative && v < 0)) {
    fail("MALFORMED_SNAPSHOT", `${ctx}.${k} must be a safe integer paise amount, got ${JSON.stringify(v)}`, k);
  }
  return v as number;
}
/** Optional paise: null/absent -> undefined; explicit 0 stays 0. */
function optPaise(o: Record<string, unknown>, k: string, ctx: string): number | undefined {
  const v = o[k];
  if (v === null || v === undefined) return undefined;
  return reqPaise(o, k, ctx);
}
/** ORB-209/211: collections are mandatory. A valid empty array is a
 * verified "none"; absent/null/malformed is missing information and must
 * never become zero liabilities / unrestricted spending power. */
function arr(o: Record<string, unknown>, k: string): Record<string, unknown>[] {
  if (!(k in o)) fail("INSUFFICIENT_INFORMATION", `snapshot.${k} is absent; Safe-to-Spend unavailable`, k);
  const v = o[k];
  if (v === null) fail("INSUFFICIENT_INFORMATION", `snapshot.${k} is null; Safe-to-Spend unavailable`, k);
  if (!Array.isArray(v) || !v.every(isObj)) fail("MALFORMED_SNAPSHOT", `snapshot.${k} must be an array of objects`, k);
  return v as Record<string, unknown>[];
}

const ACCOUNT_KINDS = new Set(["cash", "bank", "wallet", "savings", "credit_card", "loan", "receivable", "business"]);
const CLASSIFICATIONS = new Set(["personal_borrowing", "long_term_loan", "emi", "credit_card_statement", "immediately_payable", "other"]);
const PROTECTION = new Set(["full", "explicit_partial", "schedule", "statement", "accelerated"]);

export function adaptTrueBalanceSnapshot(raw: unknown): AdaptedSnapshot {
  if (!isObj(raw)) fail("MALFORMED_SNAPSHOT", "snapshot must be a JSON object");
  const notes: string[] = [];
  if ("safeToSpendPaise" in raw || "safe_to_spend_paise" in raw) {
    notes.push("client-supplied Safe-to-Spend ignored; engine result is authoritative");
  }
  const workspaceId = reqStr(raw, "workspaceId", "snapshot");
  if (raw.snapshotMode !== "trusted_workspace") {
    fail("MALFORMED_SNAPSHOT", `snapshotMode must be trusted_workspace, got ${JSON.stringify(raw.snapshotMode)}`, "snapshotMode");
  }
  if (raw.workspaceType !== "personal") {
    fail("WORKSPACE_ISOLATION", "snapshot.workspaceType must be explicitly \"personal\"; business balances are never merged", "workspaceType");
  }
  const asOf = reqStr(raw, "asOf", "snapshot");
  const horizonEnd = reqStr(raw, "horizonEnd", "snapshot");
  parseDateOnly(asOf, "snapshot.asOf"); parseDateOnly(horizonEnd, "snapshot.horizonEnd");
  if (horizonEnd < asOf) fail("MALFORMED_SNAPSHOT", "horizonEnd precedes asOf", "horizonEnd");

  const checkWs = (o: Record<string, unknown>, ctx: string) => {
    // ORB-211: row-level workspace identity is mandatory in trusted mode.
    const w = reqStr(o, "workspaceId", ctx);
    if (w !== workspaceId) {
      fail("WORKSPACE_ISOLATION", `${ctx} belongs to workspace ${w}, not snapshot workspace ${workspaceId}`, "workspaceId");
    }
    return workspaceId;
  };

  const accounts: TBAccount[] = arr(raw, "accounts").map((a, i) => {
    const ctx = `accounts[${i}]`;
    const kind = reqStr(a, "kind", ctx);
    if (!ACCOUNT_KINDS.has(kind)) fail("MALFORMED_SNAPSHOT", `${ctx}.kind ${kind} is not a known account kind`, "kind");
    if (typeof a.eligible !== "boolean") fail("MALFORMED_SNAPSHOT", `${ctx}.eligible must be boolean`, "eligible");
    const gross = reqPaise(a, "grossPaise", ctx, true);
    const restricted = optPaise(a, "restrictedPaise", ctx);
    if (restricted !== undefined && restricted > Math.max(gross, 0)) {
      fail("CONTRADICTORY_INPUT", `${ctx}.restrictedPaise exceeds gross balance`, "restrictedPaise");
    }
    return { id: reqStr(a, "id", ctx), workspaceId: checkWs(a, ctx), kind: kind as TBAccount["kind"],
      grossPaise: gross, restrictedPaise: restricted, eligible: a.eligible };
  });

  const obligations: TBObligation[] = arr(raw, "obligations").map((o, i) => {
    const ctx = `obligations[${i}]`;
    const classification = optStr(o, "classification", ctx);
    if (classification !== undefined && !CLASSIFICATIONS.has(classification)) {
      fail("MALFORMED_SNAPSHOT", `${ctx}.classification ${classification} unknown (receivables are not obligations here)`, "classification");
    }
    const protectionMode = optStr(o, "protectionMode", ctx);
    if (protectionMode !== undefined && !PROTECTION.has(protectionMode)) {
      fail("MALFORMED_SNAPSHOT", `${ctx}.protectionMode ${protectionMode} unknown`, "protectionMode");
    }
    const instalmentsRaw = o.instalments;
    const instalments = instalmentsRaw === undefined ? undefined
      : instalmentsRaw === null ? fail("INSUFFICIENT_INFORMATION", `${ctx}.instalments is null; schedule unknown`, "instalments")
      : (Array.isArray(instalmentsRaw) && instalmentsRaw.every(isObj)
        ? (instalmentsRaw as Record<string, unknown>[]).map((inst, j) => {
            const ictx = `${ctx}.instalments[${j}]`;
            const dueOn = reqStr(inst, "dueOn", ictx); parseDateOnly(dueOn, `${ictx}.dueOn`);
            return { id: reqStr(inst, "id", ictx), dueOn, amountPaise: reqPaise(inst, "amountPaise", ictx),
              principalPaise: optPaise(inst, "principalPaise", ictx), interestPaise: optPaise(inst, "interestPaise", ictx),
              feePaise: optPaise(inst, "feePaise", ictx), paidPaise: optPaise(inst, "paidPaise", ictx) };
          })
        : fail("MALFORMED_SNAPSHOT", `${ctx}.instalments must be an array or null`, "instalments"));
    const statementDueOn = optStr(o, "statementDueOn", ctx);
    if (statementDueOn) parseDateOnly(statementDueOn, `${ctx}.statementDueOn`);
    const completeThrough = optStr(o, "scheduleCompleteThrough", ctx);
    if (completeThrough) parseDateOnly(completeThrough, `${ctx}.scheduleCompleteThrough`);
    return { id: reqStr(o, "id", ctx), workspaceId: checkWs(o, ctx),
      sourceDebtId: optStr(o, "sourceDebtId", ctx),
      classification: classification as TBObligation["classification"],
      protectionMode: protectionMode as TBObligation["protectionMode"],
      outstandingPaise: reqPaise(o, "outstandingPaise", ctx),
      interestPayablePaise: optPaise(o, "interestPayablePaise", ctx),
      feesPayablePaise: optPaise(o, "feesPayablePaise", ctx),
      protectedPaise: optPaise(o, "protectedPaise", ctx),
      overduePaise: optPaise(o, "overduePaise", ctx),
      instalments, accelerated: o.accelerated === true ? true : undefined,
      statementDuePaise: optPaise(o, "statementDuePaise", ctx), statementDueOn,
      statementId: optStr(o, "statementId", ctx),
      statementBilledPaise: optPaise(o, "statementBilledPaise", ctx),
      statementPaidPaise: optPaise(o, "statementPaidPaise", ctx),
      unbilledPaise: optPaise(o, "unbilledPaise", ctx),
      scheduleStatus: optStr(o, "scheduleStatus", ctx) as TBObligation["scheduleStatus"],
      scheduleCompleteness: optStr(o, "scheduleCompleteness", ctx) as TBObligation["scheduleCompleteness"],
      scheduleCompleteThrough: completeThrough };
  });

  const obligationIds = new Set(obligations.map((o) => o.id));
  const reserves: TBReserve[] = arr(raw, "reserves").map((r, i) => {
    const ctx = `reserves[${i}]`;
    const status = reqStr(r, "status", ctx);
    if (status !== "active" && status !== "released") fail("MALFORMED_SNAPSHOT", `${ctx}.status ${status} unknown`, "status");
    const obligationId = optStr(r, "obligationId", ctx);
    // Historical released reserves may reference settled/archived obligations
    // absent from the active snapshot: not an orphan error (ORB-189).
    if (status === "active" && obligationId !== undefined && !obligationIds.has(obligationId)) {
      fail("ORPHAN_REFERENCE", `${ctx} active reserve references unknown obligation ${obligationId}`, "obligationId");
    }
    let restrictedAccountId = optStr(r, "restrictedAccountId", ctx);
    let restrictedOverlapPaise = optPaise(r, "restrictedOverlapPaise", ctx);
    // ORB-241: SQL emits restrictedOverlapPaise=0 with restrictedAccountId=null
    // for an unrestricted reserve. Normalize that exact pair to absent.
    // This is not a global zero-drop: positive overlap without an account is
    // rejected, and negative/malformed values already failed optPaise above.
    if (restrictedAccountId === undefined && restrictedOverlapPaise === 0) {
      restrictedAccountId = undefined;
      restrictedOverlapPaise = undefined;
    } else if (restrictedAccountId === undefined && restrictedOverlapPaise !== undefined) {
      fail("CONTRADICTORY_INPUT",
        `${ctx}.restrictedOverlapPaise is positive but restrictedAccountId is absent/null`,
        "restrictedOverlapPaise");
    }
    return { id: reqStr(r, "id", ctx), workspaceId: checkWs(r, ctx),
      amountPaise: reqPaise(r, "amountPaise", ctx), status,
      obligationId, purpose: optStr(r, "purpose", ctx) as TBReserve["purpose"],
      sourceId: optStr(r, "sourceId", ctx),
      restrictedAccountId, restrictedOverlapPaise };
  });

  // A commitment may have several coverage allocations (different sources);
  // the engine attributes one source per row, so expand deterministically:
  // one row per allocation (occurrenceId suffixed) plus an uncovered
  // remainder row when allocations do not cover the full amount. Total
  // commitment amount is preserved exactly; nothing is double-counted.
  const reservesById = new Map(reserves.map((r) => [r.id, r]));
  const expandedCommitments: Record<string, unknown>[] = [];
  for (const c of arr(raw, "commitments")) {
    const allocs = c.coverageAllocations;
    if (allocs === null || allocs === undefined) { expandedCommitments.push(c); continue; }
    if (!Array.isArray(allocs) || !allocs.every(isObj)) fail("MALFORMED_SNAPSHOT", "commitment.coverageAllocations must be an array", "coverageAllocations");
    if ((allocs as unknown[]).length === 0) { expandedCommitments.push(c); continue; }
    const total = reqPaise(c, "amountPaise", "commitment");
    let covered = 0;
    (allocs as Record<string, unknown>[]).forEach((a, j) => {
      // Legacy coverage recorded against an obligation-linked reserve is
      // economically obligation coverage (the reserve is inside the
      // obligation deduction); translate to avoid double-counting pools.
      const linkedReserve = typeof a.sourceReserveId === "string"
        ? reservesById.get(a.sourceReserveId) : undefined;
      if (linkedReserve?.obligationId && (a.sourceObligationId === null || a.sourceObligationId === undefined)) {
        a = { ...a, sourceObligationId: linkedReserve.obligationId, sourceReserveId: null };
      }
      const amt = reqPaise(a, "amountPaise", `coverageAllocations[${j}]`);
      if (amt === 0) fail("MALFORMED_SNAPSHOT", "coverage allocation amount must be > 0", "amountPaise");
      covered += amt;
      expandedCommitments.push({ ...c, id: `${String(c.id)}#cov${j}`,
        occurrenceId: `${String(c.occurrenceId)}#cov${j}`, amountPaise: amt,
        coveredByObligationId: a.sourceObligationId ?? null,
        coveredByReserveId: a.sourceReserveId ?? null, coveredPaise: amt,
        coverageAllocations: undefined });
    });
    if (covered > total) fail("CONTRADICTORY_INPUT", "coverage allocations exceed commitment amount", "coverageAllocations");
    if (covered < total) expandedCommitments.push({ ...c, id: `${String(c.id)}#uncovered`,
      occurrenceId: `${String(c.occurrenceId)}#uncovered`, amountPaise: total - covered,
      coveredByObligationId: null, coveredByReserveId: null, coveredPaise: undefined,
      coverageAllocations: undefined });
  }
  const commitments: TBCommitment[] = expandedCommitments.map((c, i) => {
    const ctx = `commitments[${i}]`;
    const dueOn = reqStr(c, "dueOn", ctx); parseDateOnly(dueOn, `${ctx}.dueOn`);
    return { id: reqStr(c, "id", ctx), workspaceId: checkWs(c, ctx),
      occurrenceId: reqStr(c, "occurrenceId", ctx), amountPaise: reqPaise(c, "amountPaise", ctx), dueOn,
      coveredByObligationId: optStr(c, "coveredByObligationId", ctx),
      coveredByReserveId: optStr(c, "coveredByReserveId", ctx),
      coveredPaise: optPaise(c, "coveredPaise", ctx) };
  });

  // ORB-209/211: reconciliation is mandatory and structurally strict.
  if (!isObj(raw.reconciliation)) {
    fail("INSUFFICIENT_INFORMATION", "snapshot.reconciliation is absent or malformed; Safe-to-Spend unavailable", "reconciliation");
  }
  const st = raw.reconciliation.status;
  if (st !== "ok" && st !== "discrepancy") fail("MALFORMED_SNAPSHOT", "reconciliation.status must be ok|discrepancy", "reconciliation");
  if (!Array.isArray(raw.reconciliation.mismatches)) {
    fail("MALFORMED_SNAPSHOT", "reconciliation.mismatches must be an explicit array (empty when ok)", "reconciliation");
  }
  const mismatches = (raw.reconciliation.mismatches as unknown[]).map((m, i) => {
    if (!isObj(m)) fail("MALFORMED_SNAPSHOT", `reconciliation.mismatches[${i}] must be an object`, "reconciliation");
    const mm = m as Record<string, unknown>;
    return { obligationId: reqStr(mm, "obligationId", `mismatches[${i}]`),
      cachedPaise: reqPaise(mm, "cachedPaise", `mismatches[${i}]`),
      ledgerPaise: reqPaise(mm, "ledgerPaise", `mismatches[${i}]`, true) };
  });
  if (st === "ok" && mismatches.length > 0) fail("CONTRADICTORY_INPUT", "reconciliation ok but mismatches present", "reconciliation");
  if (st === "discrepancy" && mismatches.length === 0) fail("CONTRADICTORY_INPUT", "reconciliation discrepancy without mismatches", "reconciliation");
  const reconciliation: SnapshotReconciliation = { status: st, mismatches };

  const planning = isObj(raw.planning) ? {
    mode: reqStr(raw.planning, "mode", "planning") as NonNullable<TrueBalanceInput["planning"]>["mode"],
    paydayDayOfMonth: typeof raw.planning.paydayDayOfMonth === "number" ? raw.planning.paydayDayOfMonth : undefined,
    cycleEndExclusiveOn: optStr(raw.planning, "cycleEndExclusiveOn", "planning"),
    includeAsOf: raw.planning.includeAsOf === true ? true : raw.planning.includeAsOf === false ? false : undefined,
  } : undefined;

  return { reconciliation, notes, input: {
    workspaceId, snapshotMode: "trusted_workspace", workspaceType: "personal",
    asOf, horizonEnd, accounts, obligations, reserves, commitments, planning,
    remainingDays: raw.remainingDays === undefined || raw.remainingDays === null ? undefined
      : (typeof raw.remainingDays === "number" && Number.isSafeInteger(raw.remainingDays) && raw.remainingDays >= 0
        ? raw.remainingDays
        : fail("MALFORMED_SNAPSHOT", "snapshot.remainingDays must be a non-negative integer", "remainingDays")) } };
}

/** Adapt + calculate; refuses to display a result on reconciliation discrepancy. */
export function calculateFromSnapshot(raw: unknown,
  options?: { remainingDays?: number; planning?: TrueBalanceInput["planning"] },
): { result: TrueBalanceResult; notes: string[] } {
  const { input, reconciliation, notes } = adaptTrueBalanceSnapshot(raw);
  // FI-27: caller planning context fills only what the authoritative
  // snapshot omits (migration-18 snapshot carries no planning/remainingDays).
  // It never overrides snapshot values; if both end up present the engine
  // still validates they agree.
  if (input.remainingDays === undefined && options?.remainingDays !== undefined) input.remainingDays = options.remainingDays;
  if (input.planning === undefined && options?.planning !== undefined) input.planning = options.planning;
  if (reconciliation.status === "discrepancy") {
    fail("RECONCILIATION_DISCREPANCY",
      `obligation cache disagrees with ledger for ${(reconciliation.mismatches ?? []).map((m) => m.obligationId).join(", ") || "unknown obligation"}; Safe-to-Spend is unavailable until reconciled`,
      "reconciliation");
  }
  return { result: calculateTrueBalance(input), notes };
}

/** ORB-209: structured unavailable state — never an optimistic number. */
export type SnapshotCalculation =
  | { status: "ok"; result: TrueBalanceResult; notes: string[] }
  | { status: "unavailable"; code: string; message: string; field?: string };

export function tryCalculateFromSnapshot(raw: unknown,
  options?: { remainingDays?: number; planning?: TrueBalanceInput["planning"] },
): SnapshotCalculation {
  try {
    const { result, notes } = calculateFromSnapshot(raw, options);
    return { status: "ok", result, notes };
  } catch (e) {
    if (e instanceof TrueBalanceValidationError) {
      return { status: "unavailable", code: e.code, message: e.message, field: e.field };
    }
    throw e;
  }
}
