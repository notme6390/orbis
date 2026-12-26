import { parseDateOnly, remainingSpendingDays } from "./dates";
import {
  TrueBalanceValidationError,
  type Breakdown,
  type TBObligation,
  type TBProtectionMode,
  type TBWarning,
  type TrueBalanceInput,
  type TrueBalanceResult,
} from "./types";

const LIQUID_KINDS = new Set(["cash", "bank", "wallet", "savings"]);

function fail(code: string, message: string, field?: string): never {
  throw new TrueBalanceValidationError(code, message, field);
}

function amt(value: number, label: string, allowNegative = false): number {
  if (!Number.isSafeInteger(value) || (!allowNegative && value < 0)) {
    fail("INVALID_AMOUNT", `Invalid ${label}: ${value}`, label);
  }
  return value;
}

function sum(values: number[]): number {
  let total = 0n;
  for (const v of values) total += BigInt(v);
  if (total > BigInt(Number.MAX_SAFE_INTEGER) || total < BigInt(Number.MIN_SAFE_INTEGER)) {
    fail("OVERFLOW", "Arithmetic overflow");
  }
  return Number(total);
}

function uniq(ids: string[], label: string): void {
  if (new Set(ids).size !== ids.length) {
    fail("DUPLICATE_ID", `Duplicate ${label} identifier`, label);
  }
}

function optAmt(value: number | undefined, label: string): number | undefined {
  return value === undefined ? undefined : amt(value, label);
}

/**
 * Resolve the protection mode for an obligation (ORB-159).
 * Personal borrowing / immediately payable default to full protection.
 * Long-term / EMI / credit-card obligations have no safe default: without
 * schedule/statement/explicit policy information the calculation is
 * unavailable rather than silently optimistic.
 */
/**
 * ORB-172: schedule protection requires actual repayment information.
 * A verified-empty schedule is distinct from an unavailable schedule;
 * missing schedule data is INSUFFICIENT_INFORMATION, never zero, and
 * instalments are never invented from an EMI amount or due day.
 */
function assertScheduleAvailable(o: TBObligation, input?: TrueBalanceInput): void {
  // ORB-180: explicit completeness; zero overdue / paid history never prove
  // that no upcoming payments exist inside the horizon.
  if (o.scheduleCompleteness === "incomplete" || o.scheduleCompleteness === "unavailable") {
    fail("INSUFFICIENT_INFORMATION",
      `Obligation ${o.id}: repayment schedule completeness is ${o.scheduleCompleteness}; unknown upcoming payments are not treated as zero`);
  }
  if (o.scheduleCompleteThrough !== undefined) {
    parseDateOnly(o.scheduleCompleteThrough, `obligation ${o.id} scheduleCompleteThrough`);
    if (input && o.scheduleCompleteThrough < input.horizonEnd) {
      fail("INSUFFICIENT_INFORMATION",
        `Obligation ${o.id}: schedule verified complete only through ${o.scheduleCompleteThrough}, before horizon ${input.horizonEnd}`);
    }
  }
  if (o.scheduleCompleteness === "verified_empty" && o.scheduleStatus !== undefined && o.scheduleStatus !== "verified_empty") {
    fail("CONTRADICTORY_INPUT", `Obligation ${o.id}: scheduleCompleteness verified_empty conflicts with scheduleStatus ${o.scheduleStatus}`);
  }
  if (o.scheduleStatus === "unavailable") {
    fail("INSUFFICIENT_INFORMATION",
      `Obligation ${o.id}: repayment schedule is unavailable; unknown obligations are not treated as zero`);
  }
  if (o.scheduleStatus === "verified_empty" || o.scheduleCompleteness === "verified_empty") {
    if ((o.instalments?.length ?? 0) > 0 || (o.overduePaise ?? 0) > 0) {
      fail("CONTRADICTORY_INPUT",
        `Obligation ${o.id}: scheduleStatus verified_empty conflicts with supplied instalments/overdue amount`);
    }
    return;
  }
  const insts = o.instalments ?? [];
  // ORB-028C.2A Task A: trusted workspace snapshots require authoritative
  // schedule completeness through the horizon even when unpaid instalments
  // are supplied; one known instalment never proves no others exist.
  // Standalone fixtures keep prior compatibility; verified_empty returned
  // above; explicit_partial never reaches this schedule assertion.
  if (input?.snapshotMode === "trusted_workspace"
      && (o.scheduleCompleteness !== "complete" || o.scheduleCompleteThrough === undefined
          || o.scheduleCompleteThrough < input.horizonEnd)) {
    fail("INSUFFICIENT_INFORMATION",
      `Obligation ${o.id}: trusted snapshot schedule completeness through horizon ${input.horizonEnd} is not established; supplied instalments do not prove completeness`);
  }
  const hasUnpaid = insts.some((i) => (i.paidPaise ?? 0) !== i.amountPaise);
  if (o.scheduleCompleteness !== "complete" && insts.length > 0 && !hasUnpaid && !(o.overduePaise !== undefined && o.overduePaise > 0)) {
    fail("INSUFFICIENT_INFORMATION",
      `Obligation ${o.id}: only historical paid instalments supplied; future schedule completeness through the horizon is unproven`);
  }
  if (insts.length === 0) {
    // ORB-214: an overdue summary alone (zero OR positive) never proves
    // schedule completeness. With no instalment collection, schedule
    // protection requires explicit trustworthy completeness evidence:
    // scheduleCompleteness "complete" verified through the horizon
    // (verified_empty returned above). Anything else is unavailable,
    // never an optimistic Safe-to-Spend.
    if ((o.overduePaise ?? 0) > 0
        && o.outstandingPaise + (o.interestPayablePaise ?? 0) + (o.feesPayablePaise ?? 0) === 0) {
      fail("CONTRADICTORY_INPUT",
        `Obligation ${o.id}: overdue amount ${o.overduePaise} exists but principal, interest and fees are all zero; an authoritative payable amount cannot be established`);
    }
    if (o.scheduleCompleteness !== "complete" || o.scheduleCompleteThrough === undefined
        || (input && o.scheduleCompleteThrough < input.horizonEnd)) {
      fail("INSUFFICIENT_INFORMATION",
        `Obligation ${o.id}: no instalment collection and no schedule completeness evidence through the horizon; zero overdue does not prove zero upcoming payments and a positive overdue amount alone does not establish upcoming commitments`);
    }
  }
}

function resolveProtectionMode(o: TBObligation, input?: TrueBalanceInput): TBProtectionMode {
  if (o.accelerated) {
    if (o.protectionMode && o.protectionMode !== "accelerated") {
      fail("CONTRADICTORY_INPUT", `Obligation ${o.id}: accelerated flag conflicts with protectionMode ${o.protectionMode}`);
    }
    return "accelerated";
  }
  if (o.protectionMode) {
    const allowed: Record<string, TBProtectionMode[]> = {
      personal_borrowing: ["full", "explicit_partial", "accelerated"],
      immediately_payable: ["full", "explicit_partial", "accelerated"],
      long_term_loan: ["schedule", "explicit_partial", "full", "accelerated"],
      emi: ["schedule", "explicit_partial", "full", "accelerated"],
      credit_card_statement: ["statement", "explicit_partial", "full", "accelerated"],
      other: ["full", "explicit_partial", "schedule", "statement", "accelerated"],
    };
    if (o.classification && !allowed[o.classification].includes(o.protectionMode)) {
      fail("INCOMPATIBLE_PROTECTION_MODE",
        `Obligation ${o.id}: protectionMode ${o.protectionMode} is incompatible with classification ${o.classification}`);
    }
    if (o.protectionMode === "schedule") assertScheduleAvailable(o, input);
    return o.protectionMode;
  }
  switch (o.classification) {
    case "personal_borrowing":
    case "immediately_payable":
      return "full";
    case "credit_card_statement":
      if (o.statementDuePaise === undefined) {
        fail("INSUFFICIENT_INFORMATION",
          `Obligation ${o.id}: credit-card statement requires statementDuePaise; missing information is not treated as zero`);
      }
      return "statement";
    case "long_term_loan":
    case "emi":
      if (o.protectedPaise !== undefined) return "explicit_partial";
      if ((o.instalments?.length ?? 0) > 0 || o.overduePaise !== undefined) { assertScheduleAvailable(o, input); return "schedule"; }
      return fail("INSUFFICIENT_INFORMATION",
        `Obligation ${o.id}: ${o.classification} requires a schedule, overdue amount, or explicit protection policy; missing information is not treated as zero`);
    default:
      // Unclassified (legacy) obligations: infer only from explicit policy data.
      if (o.protectedPaise !== undefined) return "explicit_partial";
      if (o.statementDuePaise !== undefined) return "statement";
      if ((o.instalments?.length ?? 0) > 0 || o.overduePaise !== undefined) { assertScheduleAvailable(o, input); return "schedule"; }
      // No policy information at all: treat as personal borrowing (full
      // protection) — the conservative default, never zero.
      return "full";
  }
}

interface ObligationCalc {
  deduction: number;
  protectedAmount: number;
  reason: string;
}

function obligationProtection(o: TBObligation, input: TrueBalanceInput): ObligationCalc {
  const principal = amt(o.outstandingPaise, "outstandingPaise");
  const interest = optAmt(o.interestPayablePaise, "interestPayablePaise") ?? 0;
  const fees = optAmt(o.feesPayablePaise, "feesPayablePaise") ?? 0;
  const totalPayable = sum([principal, interest, fees]);
  const mode = resolveProtectionMode(o, input);
  const instalments = o.instalments ?? [];
  uniq(instalments.map((i) => i.id), "instalment");

  // Validate instalments and split overdue vs upcoming (ORB-162/163).
  // Overdue = due strictly before asOf and not fully paid. Only explicitly
  // supplied instalments exist; history is never fabricated from EMI/due day.
  let overdueFromInstalments = 0;
  let hasOverdueInstalments = false;
  let upcomingInHorizon = 0;
  for (const inst of instalments) {
    parseDateOnly(inst.dueOn, `instalment ${inst.id} dueOn`);
    amt(inst.amountPaise, "instalment amount");
    const paid = optAmt(inst.paidPaise, "paidPaise") ?? 0;
    if (paid > inst.amountPaise) fail("OVERPAID", `Instalment overpaid ${inst.id}`);
    const components = [inst.principalPaise, inst.interestPaise, inst.feePaise];
    if (components.some((c) => c !== undefined)) {
      const componentSum = sum(components.map((c) => optAmt(c, "instalment component") ?? 0));
      if (componentSum !== inst.amountPaise) {
        fail("CONTRADICTORY_INPUT",
          `Instalment ${inst.id}: principal+interest+fee (${componentSum}) != amount (${inst.amountPaise})`);
      }
    }
    const unpaid = inst.amountPaise - paid;
    if (inst.dueOn < input.asOf) {
      hasOverdueInstalments = true;
      overdueFromInstalments = sum([overdueFromInstalments, unpaid]);
    } else if (inst.dueOn <= input.horizonEnd) {
      upcomingInHorizon = sum([upcomingInHorizon, unpaid]);
    }
  }

  // One authoritative overdue representation: summary and instalments must agree.
  const overdueSummary = optAmt(o.overduePaise, "overduePaise");
  if (overdueSummary !== undefined && hasOverdueInstalments && overdueSummary !== overdueFromInstalments) {
    fail("CONTRADICTORY_INPUT",
      `Obligation ${o.id}: overduePaise (${overdueSummary}) disagrees with overdue instalments (${overdueFromInstalments}); supply one authoritative representation`);
  }
  const overdue = hasOverdueInstalments ? overdueFromInstalments : (overdueSummary ?? 0);
  if (overdue > 0 && totalPayable === 0) {
    fail("CONTRADICTORY_INPUT",
      `Obligation ${o.id}: overdue amount ${overdue} exists but principal, interest and fees are all zero; an authoritative payable amount cannot be established`);
  }
  if (o.statementDuePaise !== undefined && o.classification !== undefined && o.classification !== "credit_card_statement" && mode === "statement") {
    fail("INCOMPATIBLE_PROTECTION_MODE", `Obligation ${o.id}: statement protection requires credit_card_statement classification`);
  }

  let protectedAmount: number;
  let reason: string;
  switch (mode) {
    case "full":
      protectedAmount = Math.max(totalPayable, overdue);
      reason = `full protection of total payable (principal ${principal} + interest ${interest} + fees ${fees})`;
      break;
    case "accelerated":
      protectedAmount = Math.max(totalPayable, overdue);
      reason = `accelerated: full payable (principal ${principal} + interest ${interest} + fees ${fees}) immediately due`;
      break;
    case "explicit_partial": {
      if (o.protectedPaise === undefined) {
        fail("INSUFFICIENT_INFORMATION",
          `Obligation ${o.id}: explicit_partial protection requires protectedPaise`);
      }
      protectedAmount = amt(o.protectedPaise, "protectedPaise");
      if (protectedAmount > Math.max(totalPayable, overdue)) {
        fail("CONTRADICTORY_INPUT",
          `Obligation ${o.id}: protectedPaise (${protectedAmount}) exceeds total payable (${totalPayable})`);
      }
      // Overdue amounts are always protected on top of a smaller explicit policy.
      if (overdue > protectedAmount) {
        protectedAmount = overdue;
        reason = `explicit partial protection raised to overdue amount ${overdue}`;
      } else {
        reason = `explicit partial protection ${protectedAmount}`;
      }
      break;
    }
    case "statement": {
      if (o.statementDuePaise === undefined) {
        fail("INSUFFICIENT_INFORMATION",
          `Obligation ${o.id}: statement protection requires statementDuePaise`);
      }
      const due = amt(o.statementDuePaise, "statementDuePaise");
      if (due > totalPayable) {
        fail("CONTRADICTORY_INPUT",
          `Obligation ${o.id}: statement due (${due}) exceeds total payable (${totalPayable}); reconciliation required`);
      }
      if (o.statementBilledPaise !== undefined || o.statementPaidPaise !== undefined) {
        const billed = amt(o.statementBilledPaise ?? -1, "statementBilledPaise");
        const paid = amt(o.statementPaidPaise ?? -1, "statementPaidPaise");
        if (paid > billed || billed - paid !== due) {
          fail("CONTRADICTORY_INPUT",
            `Obligation ${o.id}: statement billed (${billed}) - paid (${paid}) != remaining due (${due})`);
        }
      }
      if (o.unbilledPaise !== undefined && amt(o.unbilledPaise, "unbilledPaise") !== totalPayable - due) {
        fail("CONTRADICTORY_INPUT",
          `Obligation ${o.id}: unbilled (${o.unbilledPaise}) != total payable (${totalPayable}) - statement due (${due})`);
      }
      if (o.statementDueOn !== undefined) {
        parseDateOnly(o.statementDueOn, `obligation ${o.id} statementDueOn`);
        if (o.statementDueOn > input.horizonEnd) {
          protectedAmount = overdue;
          reason = `statement due ${o.statementDueOn} is after horizon ${input.horizonEnd}; only overdue ${overdue} protected`;
          break;
        }
      }
      protectedAmount = Math.max(due, overdue);
      reason = `credit-card statement due ${due} protected (overdue ${overdue} not double-counted)`;
      break;
    }
    case "schedule": {
      // Interest/fees legitimately exceed remaining principal near term end;
      // scheduled protection is therefore NOT capped at principal.
      protectedAmount = sum([overdue, upcomingInHorizon]);
      reason = `schedule protection: overdue ${overdue} + instalments due within horizon ${upcomingInHorizon} (future principal beyond horizon not deducted)`;
      break;
    }
  }
  return { deduction: protectedAmount, protectedAmount, reason };
}

export function calculateTrueBalance(input: TrueBalanceInput): TrueBalanceResult {
  parseDateOnly(input.asOf, "asOf");
  if (input.snapshotMode === "trusted_workspace") {
    if (!input.workspaceId) fail("INSUFFICIENT_INFORMATION", "trusted_workspace snapshot requires workspaceId");
    if (input.workspaceType !== undefined && input.workspaceType !== "personal") {
      fail("WORKSPACE_MISMATCH", "TrueBalance trusted snapshot must be a personal workspace; business balances are never merged");
    }
    for (const a of input.accounts) {
      if (a.workspaceId !== input.workspaceId) fail("WORKSPACE_MISMATCH", `Account ${a.id} lacks consistent personal-workspace attribution`);
      if (a.kind === "business") fail("WORKSPACE_MISMATCH", `Business account ${a.id} cannot enter a personal TrueBalance snapshot`);
    }
    for (const [label, items] of [["obligation", input.obligations], ["reserve", input.reserves], ["commitment", input.commitments]] as const) {
      for (const it of items) {
        if (it.workspaceId !== undefined && it.workspaceId !== input.workspaceId) {
          fail("WORKSPACE_MISMATCH", `${label} ${it.id} belongs to another workspace`);
        }
      }
    }
  }
  parseDateOnly(input.horizonEnd, "horizonEnd");
  if (input.horizonEnd < input.asOf) fail("INVALID_HORIZON", "horizonEnd before asOf");

  let remainingDays: number;
  if (input.remainingDays !== undefined && input.planning !== undefined) {
    const derived = remainingSpendingDays(input.asOf, input.planning);
    if (derived !== amt(input.remainingDays, "remainingDays")) {
      fail("CONTRADICTORY_INPUT",
        `remainingDays (${input.remainingDays}) disagrees with planning-derived days (${derived})`);
    }
    remainingDays = derived;
  } else if (input.planning !== undefined) {
    remainingDays = remainingSpendingDays(input.asOf, input.planning);
  } else if (input.remainingDays !== undefined) {
    remainingDays = amt(input.remainingDays, "remainingDays");
  } else {
    fail("INSUFFICIENT_INFORMATION",
      "remainingDays or planning is required; the engine never reads the system date");
  }

  for (const [label, ids] of [
    ["account", input.accounts.map((a) => a.id)],
    ["obligation", input.obligations.map((o) => o.id)],
    ["reserve", input.reserves.map((r) => r.id)],
    ["commitment", input.commitments.map((c) => c.id)],
    ["commitment occurrence", input.commitments.map((c) => c.occurrenceId)],
  ] as const) {
    if (ids.some((id) => !id || !id.trim())) fail("MISSING_IDENTIFIER", `Missing ${label} identifier`, label);
  }
  uniq(input.accounts.map((a) => a.id), "account");
  uniq(input.obligations.map((o) => o.id), "obligation");
  uniq(input.reserves.map((r) => r.id), "reserve");
  uniq(input.commitments.map((c) => c.id), "commitment");
  uniq(input.commitments.map((c) => c.occurrenceId), "commitment occurrence");
  const debtIds = input.obligations.map((o) => o.sourceDebtId).filter(Boolean) as string[];
  uniq(debtIds, "source debt");
  const activeReserveSources = input.reserves
    .filter((r) => r.status === "active" && r.sourceId)
    .map((r) => r.sourceId as string);
  uniq(activeReserveSources, "reserve source");

  const breakdown: Breakdown[] = [];
  const warnings: TBWarning[] = [];

  // --- Eligible liquidity: gross - unique restrictions (ORB-165) ---
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));
  let gross = 0;
  let restricted = 0;
  let liquidity = 0;
  for (const a of input.accounts) {
    amt(a.grossPaise, "grossPaise", true);
    if (input.workspaceId && a.workspaceId && a.workspaceId !== input.workspaceId) {
      fail("WORKSPACE_MISMATCH",
        `Account ${a.id} belongs to workspace ${a.workspaceId}, not snapshot workspace ${input.workspaceId}; cross-workspace funds are rejected, not silently included or excluded`);
    }
    const r = optAmt(a.restrictedPaise, "restrictedPaise") ?? 0;
    if (!a.eligible || !LIQUID_KINDS.has(a.kind)) {
      breakdown.push({
        kind: "excluded-account", id: a.id, amountPaise: 0,
        reason: a.kind === "receivable"
          ? "Receivable excluded until collected"
          : a.kind === "business"
            ? "Business balance excluded from personal liquidity"
            : "Account not eligible liquid (credit limits never counted)",
      });
      continue;
    }
    if (r > Math.max(a.grossPaise, 0)) {
      fail("RESTRICTED_EXCEEDS_GROSS", `Restricted exceeds gross for ${a.id}`);
    }
    gross = sum([gross, a.grossPaise]);
    restricted = sum([restricted, r]);
    liquidity = sum([liquidity, a.grossPaise - r]);
    breakdown.push({
      kind: "eligible-account", id: a.id, amountPaise: a.grossPaise - r,
      reason: `Gross ${a.grossPaise} minus restricted ${r}`,
    });
  }

  // --- Reserves: allocation, restricted overlap, additional deduction and
  // coverage capacity are tracked separately (ORB-173/174). A reserve already
  // represented in restricted account funds still has coverage capacity, but
  // only its non-overlapping part is an additional deduction.
  const obligationIds = new Set(input.obligations.map((o) => o.id));
  const overlapByAccount = new Map<string, number>();
  const linkedTotal = new Map<string, number>();
  const linkedOverlap = new Map<string, number>();
  const independentReserveCapacity = new Map<string, number>();
  let independent = 0;
  for (const r of input.reserves) {
    amt(r.amountPaise, "reserve amount");
    // Historical released reserves may reference settled/archived
    // obligations absent from the active snapshot: not an orphan error.
    if (r.status === "active" && r.obligationId && !obligationIds.has(r.obligationId)) {
      fail("ORPHANED_LINK", `Orphaned reserve link ${r.id}`);
    }
    if (r.status === "released") {
      // Historical record: excluded entirely; stale overlap/link fields on a
      // released reserve never create errors or deductions (ORB-189).
      breakdown.push({ kind: "released-reserve", id: r.id, amountPaise: 0, reason: "Released reserve excluded; no deduction and no coverage capacity" });
      continue;
    }
    let overlap = 0;
    if (r.restrictedAccountId !== undefined || r.restrictedOverlapPaise !== undefined) {
      if (!r.restrictedAccountId || r.restrictedOverlapPaise === undefined) {
        fail("CONTRADICTORY_INPUT",
          `Reserve ${r.id}: restrictedAccountId and restrictedOverlapPaise must be supplied together`);
      }
      const account = accountById.get(r.restrictedAccountId);
      if (!account) fail("ORPHANED_LINK", `Reserve ${r.id} references unknown account ${r.restrictedAccountId}`);
      // ORB-175: restricted attribution only from eligible personal liquid
      // accounts in the snapshot workspace — never business, receivable,
      // credit-limit, loan or ineligible accounts.
      if (!account.eligible || !LIQUID_KINDS.has(account.kind)) {
        fail("INVALID_RESTRICTED_ATTRIBUTION",
          `Reserve ${r.id}: restricted funds cannot be attributed from ${account.kind} account ${account.id}; only eligible personal liquid accounts qualify`);
      }
      if (input.workspaceId && account.workspaceId && account.workspaceId !== input.workspaceId) {
        fail("WORKSPACE_MISMATCH", `Reserve ${r.id}: restricted account belongs to another workspace`);
      }
      overlap = amt(r.restrictedOverlapPaise, "restrictedOverlapPaise");
      if (overlap > r.amountPaise) {
        fail("CONTRADICTORY_INPUT", `Reserve ${r.id}: restricted overlap exceeds reserve amount`);
      }
      if (r.status === "active") {
        const used = sum([overlapByAccount.get(r.restrictedAccountId) ?? 0, overlap]);
        if (used > (account.restrictedPaise ?? 0)) {
          fail("CONTRADICTORY_INPUT",
            `Reserves claim ${used} of restricted funds in ${r.restrictedAccountId} but only ${account.restrictedPaise ?? 0} is restricted`);
        }
        overlapByAccount.set(r.restrictedAccountId, used);
      }
    }
    const additional = r.amountPaise - overlap;
    if (r.obligationId) {
      linkedTotal.set(r.obligationId, sum([linkedTotal.get(r.obligationId) ?? 0, r.amountPaise]));
      linkedOverlap.set(r.obligationId, sum([linkedOverlap.get(r.obligationId) ?? 0, overlap]));
      breakdown.push({
        kind: "linked-reserve", id: r.id, amountPaise: 0,
        reason: `Linked allocation ${r.amountPaise} for obligation ${r.obligationId}; ${overlap} already excluded as restricted funds, ${additional} not yet excluded (credited in the obligation deduction, not deducted separately)`,
      });
    } else {
      independent = sum([independent, additional]);
      independentReserveCapacity.set(r.id, r.amountPaise);
      breakdown.push({
        kind: "independent-reserve", id: r.id, amountPaise: -additional,
        reason: overlap > 0
          ? `${r.purpose ?? "independent"} reserve allocation ${r.amountPaise} minus ${overlap} already restricted in account = ${additional} additional deduction; coverage capacity remains ${r.amountPaise}`
          : "Independent active reserve deducted once; coverage capacity equals allocation",
      });
    }
  }

  // --- Protected obligations (ORB-173):
  // gross deduction = max(protected payable, total linked allocations);
  // additional deduction = gross - uniquely attributed restricted overlap.
  let protectedTotal = 0;
  let grossProtectedTotal = 0;
  let overlapCreditTotal = 0;
  const obligationDeduction = new Map<string, number>();
  const obligationCapacity = new Map<string, number>();
  for (const o of input.obligations) {
    const { protectedAmount, reason } = obligationProtection(o, input);
    const linked = linkedTotal.get(o.id) ?? 0;
    const overlap = linkedOverlap.get(o.id) ?? 0;
    const grossDeduction = Math.max(protectedAmount, linked);
    const credit = Math.min(overlap, grossDeduction);
    const deduction = grossDeduction - credit;
    obligationDeduction.set(o.id, deduction);
    obligationCapacity.set(o.id, grossDeduction);
    protectedTotal = sum([protectedTotal, deduction]);
    grossProtectedTotal = sum([grossProtectedTotal, grossDeduction]);
    overlapCreditTotal = sum([overlapCreditTotal, credit]);
    breakdown.push({
      kind: "obligation", id: o.id, amountPaise: -deduction,
      reason: `${reason}; gross deduction = max(protected ${protectedAmount}, linked allocations ${linked}) = ${grossDeduction}; minus ${credit} already-restricted overlap = ${deduction} additional deduction; coverage capacity ${grossDeduction}`,
    });
    const totalPayable = sum([o.outstandingPaise, o.interestPayablePaise ?? 0, o.feesPayablePaise ?? 0]);
    if (totalPayable === 0 && linked > 0) {
      warnings.push({
        code: "SETTLED_OBLIGATION_ACTIVE_RESERVE", id: o.id,
        message: `Obligation ${o.id} is fully settled (principal, interest and fees zero) but an active linked reserve of ${linked} remains`,
      });
    }
    if (o.outstandingPaise === 0 && ((o.interestPayablePaise ?? 0) > 0 || (o.feesPayablePaise ?? 0) > 0)) {
      warnings.push({
        code: "REMAINING_INTEREST_FEES_PAYABLE", id: o.id,
        message: `Obligation ${o.id}: principal is zero but interest/fees of ${sum([o.interestPayablePaise ?? 0, o.feesPayablePaise ?? 0])} remain payable`,
      });
    }
    if (o.statementDuePaise !== undefined && o.statementDueOn === undefined) {
      warnings.push({
        code: "STATEMENT_DUE_DATE_MISSING", id: o.id,
        message: `Obligation ${o.id}: no statement due date supplied; policy protects the full statement due amount within the horizon rather than assuming it falls outside`,
      });
    }
  }

  // --- Commitments with authoritative coverage pools (ORB-160/161) ---
  // Coverage pool per source = amount already deducted for that source.
  // Explicit coverage is validated against the pool; implicit coverage is
  // allocated in deterministic (dueOn, occurrenceId) order after explicit
  // allocations, so input ordering can never change the result.
  // Coverage capacity is separate from additional deduction (ORB-174):
  // funds already excluded as restricted can still fund a commitment once.
  const coveragePool = new Map<string, number>();
  for (const [id, capacity] of obligationCapacity) coveragePool.set(`obligation:${id}`, capacity);
  for (const [id, capacity] of independentReserveCapacity) coveragePool.set(`reserve:${id}`, capacity);

  const sortedCommitments = [...input.commitments].sort((a, b) =>
    a.dueOn === b.dueOn
      ? (a.occurrenceId < b.occurrenceId ? -1 : a.occurrenceId > b.occurrenceId ? 1 : 0)
      : (a.dueOn < b.dueOn ? -1 : 1));

  interface CommitmentWork { covered: number; uncovered: number; inHorizon: boolean; sourceKey?: string }
  const work = new Map<string, CommitmentWork>();

  for (const c of sortedCommitments) {
    parseDateOnly(c.dueOn, `commitment ${c.id} dueOn`);
    amt(c.amountPaise, "commitment amount");
    if (c.coveredByObligationId && c.coveredByReserveId) {
      fail("CONTRADICTORY_INPUT", `Commitment ${c.id} names two coverage sources`);
    }
    let sourceKey: string | undefined;
    if (c.coveredByObligationId) {
      if (!obligationIds.has(c.coveredByObligationId)) {
        fail("ORPHANED_LINK", `Orphaned commitment link ${c.id}`);
      }
      sourceKey = `obligation:${c.coveredByObligationId}`;
    } else if (c.coveredByReserveId) {
      const reserve = input.reserves.find((r) => r.id === c.coveredByReserveId);
      if (!reserve) fail("ORPHANED_LINK", `Orphaned commitment link ${c.id}`);
      if (reserve.status !== "active" || reserve.obligationId) {
        fail("INVALID_COVERAGE_SOURCE",
          `Commitment ${c.id}: coverage reserve must be an independent active reserve`);
      }
      sourceKey = `reserve:${c.coveredByReserveId}`;
    }
    const explicitCovered = optAmt(c.coveredPaise, "coveredPaise");
    if (explicitCovered !== undefined && explicitCovered > 0 && !sourceKey) {
      fail("INVALID_COVERAGE",
        `Commitment ${c.id} claims coveredPaise ${explicitCovered} without a valid coverage source`);
    }
    if (explicitCovered !== undefined && explicitCovered > c.amountPaise) {
      fail("INVALID_COVERAGE", `Commitment over-covered ${c.id}`);
    }
    work.set(c.id, { covered: 0, uncovered: c.amountPaise, inHorizon: c.dueOn <= input.horizonEnd, sourceKey });
  }

  const poolUsed = new Map<string, number>();
  // Pass 1: explicit coverage, validated against the source pool.
  for (const c of sortedCommitments) {
    const w = work.get(c.id)!;
    if (!w.inHorizon || c.coveredPaise === undefined || !w.sourceKey) continue;
    const pool = coveragePool.get(w.sourceKey) ?? 0;
    const used = sum([poolUsed.get(w.sourceKey) ?? 0, c.coveredPaise]);
    if (used > pool) {
      fail("COVERAGE_EXCEEDS_POOL",
        `Commitment ${c.id}: total coverage claimed from ${w.sourceKey} (${used}) exceeds its protected amount (${pool}); the same coverage cannot be reused`);
    }
    poolUsed.set(w.sourceKey, used);
    w.covered = c.coveredPaise;
    w.uncovered = c.amountPaise - c.coveredPaise;
  }
  // Pass 2: implicit coverage from remaining pool, deterministic order.
  for (const c of sortedCommitments) {
    const w = work.get(c.id)!;
    if (!w.inHorizon || c.coveredPaise !== undefined || !w.sourceKey) continue;
    const pool = coveragePool.get(w.sourceKey) ?? 0;
    const remaining = pool - (poolUsed.get(w.sourceKey) ?? 0);
    const covered = Math.min(c.amountPaise, Math.max(remaining, 0));
    poolUsed.set(w.sourceKey, sum([poolUsed.get(w.sourceKey) ?? 0, covered]));
    w.covered = covered;
    w.uncovered = c.amountPaise - covered;
  }

  let uncoveredTotal = 0;
  for (const c of sortedCommitments) {
    const w = work.get(c.id)!;
    if (!w.inHorizon) {
      breakdown.push({
        kind: "commitment-outside-horizon", id: c.id, amountPaise: 0,
        reason: "Outside protection horizon; coverage pool not consumed",
      });
      continue;
    }
    uncoveredTotal = sum([uncoveredTotal, w.uncovered]);
    breakdown.push({
      kind: "commitment", id: c.id, amountPaise: -w.uncovered,
      reason: w.sourceKey
        ? `Amount ${c.amountPaise} minus ${w.covered} covered by ${w.sourceKey} (already deducted once)`
        : `Amount ${c.amountPaise} with no coverage source, fully deducted`,
    });
  }

  const totalDeductions = sum([protectedTotal, independent, uncoveredTotal]);
  const safe = sum([liquidity, -totalDeductions]);
  const daily = remainingDays === 0 || safe <= 0 ? 0 : Math.floor(safe / remainingDays);
  const remainder = remainingDays === 0 || safe <= 0
    ? Math.max(safe, 0)
    : safe - daily * remainingDays;
  if (safe < 0) warnings.push({ code: "NEGATIVE_SAFE_TO_SPEND", message: "Safe-to-Spend is negative: shortfall preserved, not clamped" });

  return {
    eligibleLiquidityPaise: liquidity,
    grossEligiblePaise: gross,
    restrictedPaise: restricted,
    protectedObligationsPaise: protectedTotal,
    grossProtectedObligationsPaise: grossProtectedTotal,
    restrictedOverlapCreditPaise: overlapCreditTotal,
    independentReservesPaise: independent,
    uncoveredCommitmentsPaise: uncoveredTotal,
    totalDeductionsPaise: totalDeductions,
    safeToSpendPaise: safe,
    shortfallPaise: Math.max(-safe, 0),
    remainingDays,
    dailyAllowancePaise: daily,
    allowanceRemainderPaise: remainder,
    breakdown,
    warnings,
  };
}
