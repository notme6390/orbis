/**
 * Directive 007B.2 Stage C — profitability, inventory analytics, One P&L.
 * Matched populations: fully-costed profit uses ONLY fully-costed revenue
 * and its COGS. Partially/uncosted revenue is reported separately; known
 * COGS is never subtracted from all revenue as "profit". Unknown cost is
 * never zero cost. Historical snapshots only — never current prices.
 * Refunds/COGS reversals recognised on refund business date.
 */
import type { Paise } from "@orbis/money";
import { assertValidDate, dateInTimezone, DEFAULT_TIMEZONE, type LedgerState } from "@orbis/personal";
import type { PosState, Role, OrderItemSnapshot } from "./index";
import { inventoryValuation, lowStockReport, supplierAgeing, receiptAgeingComponents, wastageReport } from "./inventory";

export type CostingClass = "fully_costed" | "partially_costed" | "uncosted";
export function classifyLine(i: OrderItemSnapshot): CostingClass {
  if (!i.costingMode || i.costingMode === "untracked" || i.costingMode === "legacy") return "uncosted";
  const cov = i.costCoverageBps;
  if (cov === 10000 || ((i.uncostedQtyMilli ?? 0) === 0 && !i.uncosted && i.cogsPaise !== undefined)) return "fully_costed";
  if (cov === 0 || (i.knownCogsPaise ?? i.cogsPaise ?? 0) === 0 && (i.uncostedQtyMilli ?? 0) > 0 && cov === null) return "uncosted";
  if ((i.uncostedQtyMilli ?? 0) > 0 || (cov !== null && cov !== undefined && cov < 10000)) {
    return (cov === 0) ? "uncosted" : "partially_costed";
  }
  return "fully_costed";
}
const lineRevenue = (i: OrderItemSnapshot): Paise =>
  i.taxablePaise ?? (i.lineSubtotalPaise - i.discountAllocatedPaise);
const bps = (num: number, den: number): number | null =>
  den > 0 ? Math.round((num * 10000) / den) : null;

export interface ProfitabilityRow {
  key: string; name: string; categoryId: string | null; categoryName: string;
  qtySold: number; qtyRefunded: number; saleLines: number; fullyCostedLines: number;
  grossRevenuePaise: Paise; refundRevenuePaise: Paise; totalNetRevenuePaise: Paise;
  fullyCostedNetRevenuePaise: Paise; partiallyCostedNetRevenuePaise: Paise; uncostedNetRevenuePaise: Paise;
  knownCogsPaise: Paise; fullyCostedCogsPaise: Paise; cogsReversedPaise: Paise;
  fullyCostedGrossProfitPaise: Paise; fullyCostedGrossMarginBps: number | null;
  revenueWeightedCoverageBps: number | null; saleLineCoverageBps: number | null;
  completeness: "complete" | "incomplete" | "no_sales";
}
function emptyRow(key: string, name: string, categoryId: string | null, categoryName: string): ProfitabilityRow {
  return { key, name, categoryId, categoryName, qtySold: 0, qtyRefunded: 0, saleLines: 0, fullyCostedLines: 0,
    grossRevenuePaise: 0, refundRevenuePaise: 0, totalNetRevenuePaise: 0,
    fullyCostedNetRevenuePaise: 0, partiallyCostedNetRevenuePaise: 0, uncostedNetRevenuePaise: 0,
    knownCogsPaise: 0, fullyCostedCogsPaise: 0, cogsReversedPaise: 0,
    fullyCostedGrossProfitPaise: 0, fullyCostedGrossMarginBps: null,
    revenueWeightedCoverageBps: null, saleLineCoverageBps: null, completeness: "no_sales" };
}
function finalize(r: ProfitabilityRow & { _fullyGross: number }): ProfitabilityRow {
  r.totalNetRevenuePaise = r.grossRevenuePaise - r.refundRevenuePaise;
  r.fullyCostedGrossProfitPaise = r.fullyCostedNetRevenuePaise - r.fullyCostedCogsPaise;
  r.fullyCostedGrossMarginBps = r.fullyCostedNetRevenuePaise > 0
    ? bps(r.fullyCostedGrossProfitPaise, r.fullyCostedNetRevenuePaise) : null;
  r.revenueWeightedCoverageBps = bps(r._fullyGross, r.grossRevenuePaise);
  r.saleLineCoverageBps = bps(r.fullyCostedLines, r.saleLines);
  r.completeness = r.saleLines === 0 && r.refundRevenuePaise === 0 ? "no_sales"
    : (r.partiallyCostedNetRevenuePaise === 0 && r.uncostedNetRevenuePaise === 0
       && (r.revenueWeightedCoverageBps === 10000 || r.grossRevenuePaise === 0)
       && r.saleLineCoverageBps === 10000) ? "complete" : "incomplete";
  const { _fullyGross, ...out } = r; void _fullyGross;
  return out;
}

export function assertProfitabilityRole(role: Role) {
  if (role === "cashier") throw new Error("Cashiers cannot access profitability, costs or margins");
}
export function assertBusinessPnlRole(role: Role) {
  // Directive 014C: management P&L is owner-only. Profitability and
  // supplier ageing remain manager+ (assertProfitabilityRole).
  if (role !== "owner") throw new Error("Business P&L is owner only");
}

export interface ProfitabilityReport {
  workspaceId: string; fromDate: string; toDate: string; timezone: string;
  total: ProfitabilityRow; byProduct: ProfitabilityRow[]; byCategory: ProfitabilityRow[];
  bestSellers: ProfitabilityRow[]; highMargin: ProfitabilityRow[]; lowMargin: ProfitabilityRow[];
  warnings: string[];
}
export function profitabilityReport(pos: PosState, input: {
  workspaceId: string; fromDate: string; toDate: string; role: Role; timezone?: string;
}): ProfitabilityReport {
  assertProfitabilityRole(input.role);
  assertValidDate(input.fromDate, "from date"); assertValidDate(input.toDate, "to date");
  if (input.fromDate > input.toDate) throw new Error("Report from date is after to date");
  const tz = input.timezone ?? pos.profile.timezone ?? DEFAULT_TIMEZONE;
  dateInTimezone(tz); // validate
  const ws = input.workspaceId, inRange = (d: string) => d >= input.fromDate && d <= input.toDate;
  const catName = (id: string | null) => pos.categories.find(c => c.id === id)?.name ?? "Uncategorised";
  const prodCat = new Map(pos.products.map(p => [p.id, p.categoryId]));
  type Acc = ProfitabilityRow & { _fullyGross: number };
  const mk = (key: string, name: string, cat: string | null): Acc =>
    ({ ...emptyRow(key, name, cat, catName(cat)), _fullyGross: 0 });
  const total = mk("total", "Total", null);
  const byProduct = new Map<string, Acc>(), byCategory = new Map<string, Acc>();
  const rowsFor = (productId: string, name: string) => {
    const cat = prodCat.get(productId) ?? null;
    if (!byProduct.has(productId)) byProduct.set(productId, mk(productId, name, cat));
    const ck = cat ?? "__none__";
    if (!byCategory.has(ck)) byCategory.set(ck, mk(ck, catName(cat), cat));
    return [total, byProduct.get(productId)!, byCategory.get(ck)!];
  };
  const applySale = (i: OrderItemSnapshot) => {
    const cls = classifyLine(i), rev = lineRevenue(i);
    const known = i.knownCogsPaise ?? i.cogsPaise ?? 0;
    for (const r of rowsFor(i.productId, i.productName)) {
      r.qtySold += i.quantity; r.saleLines += 1; r.grossRevenuePaise += rev;
      if (cls === "fully_costed") { r.fullyCostedLines += 1; r._fullyGross += rev; r.fullyCostedNetRevenuePaise += rev; r.fullyCostedCogsPaise += known; }
      else if (cls === "partially_costed") r.partiallyCostedNetRevenuePaise += rev;
      else r.uncostedNetRevenuePaise += rev;
      if (cls !== "uncosted") r.knownCogsPaise += known;
    }
  };
  const applyRefund = (productId: string, name: string, qty: number, revExTax: number,
    cls: CostingClass, cogsRestored: number) => {
    for (const r of rowsFor(productId, name)) {
      r.qtyRefunded += qty; r.refundRevenuePaise += revExTax; r.cogsReversedPaise += cogsRestored;
      if (cls === "fully_costed") { r.fullyCostedNetRevenuePaise -= revExTax; r.fullyCostedCogsPaise -= cogsRestored; }
      else if (cls === "partially_costed") r.partiallyCostedNetRevenuePaise -= revExTax;
      else r.uncostedNetRevenuePaise -= revExTax;
      if (cls !== "uncosted") r.knownCogsPaise -= cogsRestored;
    }
  };
  for (const o of pos.orders) {
    if (o.workspaceId !== ws || !inRange(o.businessDate)) continue;
    for (const i of o.items) applySale(i);
  }
  const reversed = new Set((pos.refundReversals ?? []).filter(r => r.mode !== "document_only").map(r => r.refundId));
  const ordersWithRefunds = new Set((pos.refunds ?? []).map(r => r.orderId));
  for (const r of pos.refunds ?? []) {
    if (r.workspaceId !== ws || r.status !== "posted" || reversed.has(r.id) || !inRange(r.businessDate)) continue;
    const order = pos.orders.find(o => o.id === r.orderId);
    for (const ri of r.items) {
      const orig = order?.items.find(i => (ri.orderItemId && i.id === ri.orderItemId) || i.productId === ri.productId);
      // Refund taxable: for inclusive lines subtotal-discount contains tax;
      // scale original taxable by cumulative share via total ratio fallback.
      let rev = ri.subtotalPaise - ri.discountPaise;
      if (orig?.pricingMode === "tax_inclusive" && orig.lineTotalPaise > 0) {
        rev = Math.round((lineRevenue(orig) * ri.totalPaise) / orig.lineTotalPaise);
      }
      applyRefund(ri.productId, ri.productName, ri.quantity, rev,
        orig ? classifyLine(orig) : "uncosted", ri.cogsRestoredPaise ?? 0);
    }
  }
  // Legacy full refunds (no refund record), dated on refund date.
  for (const o of pos.orders) {
    if (o.workspaceId !== ws || o.status !== "refunded" || ordersWithRefunds.has(o.id)
      || !o.refundBusinessDate || !inRange(o.refundBusinessDate)) continue;
    for (const i of o.items) applyRefund(i.productId, i.productName, i.quantity, lineRevenue(i), classifyLine(i), 0);
  }
  const products = [...byProduct.values()].map(finalize)
    .sort((a, b) => b.totalNetRevenuePaise - a.totalNetRevenuePaise);
  const categories = [...byCategory.values()].map(finalize)
    .sort((a, b) => b.totalNetRevenuePaise - a.totalNetRevenuePaise);
  const tot = finalize(total);
  const marginRows = products.filter(p => p.fullyCostedGrossMarginBps !== null && p.qtySold >= 1);
  const warnings: string[] = [];
  if (tot.completeness === "incomplete") warnings.push(
    "Incomplete cost coverage: fully-costed profit/margin apply to fully-costed sales only; partially/uncosted revenue shown separately. Unknown cost is not zero.");
  if (tot.fullyCostedNetRevenuePaise <= 0 && tot.saleLines + tot.qtyRefunded > 0)
    warnings.push("Fully-costed margin N/A: fully-costed net revenue is zero or negative.");
  return { workspaceId: ws, fromDate: input.fromDate, toDate: input.toDate, timezone: tz,
    total: tot, byProduct: products, byCategory: categories,
    bestSellers: [...products].sort((a, b) => b.qtySold - a.qtySold || b.totalNetRevenuePaise - a.totalNetRevenuePaise).slice(0, 10),
    highMargin: [...marginRows].sort((a, b) => (b.fullyCostedGrossMarginBps ?? 0) - (a.fullyCostedGrossMarginBps ?? 0)).slice(0, 10),
    lowMargin: [...marginRows].sort((a, b) => (a.fullyCostedGrossMarginBps ?? 0) - (b.fullyCostedGrossMarginBps ?? 0)).slice(0, 10),
    warnings };
}

const csvCell = (v: string | number | null) =>
  v === null ? "N/A" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
export function profitabilityCsv(report: ProfitabilityReport, role: Role): string {
  assertProfitabilityRole(role);
  const head = ["product","category","qty_sold","qty_refunded","gross_revenue_paise","refund_revenue_paise",
    "total_net_revenue_paise","fully_costed_net_revenue_paise","partially_costed_net_revenue_paise",
    "uncosted_net_revenue_paise","known_cogs_paise","fully_costed_cogs_paise","cogs_reversed_paise",
    "fully_costed_gross_profit_paise","fully_costed_gross_margin_bps","revenue_weighted_coverage_bps",
    "sale_line_coverage_bps","completeness"];
  const line = (r: ProfitabilityRow) => [r.name, r.categoryName, r.qtySold, r.qtyRefunded, r.grossRevenuePaise,
    r.refundRevenuePaise, r.totalNetRevenuePaise, r.fullyCostedNetRevenuePaise, r.partiallyCostedNetRevenuePaise,
    r.uncostedNetRevenuePaise, r.knownCogsPaise, r.fullyCostedCogsPaise, r.cogsReversedPaise,
    r.fullyCostedGrossProfitPaise, r.fullyCostedGrossMarginBps, r.revenueWeightedCoverageBps,
    r.saleLineCoverageBps, r.completeness].map(csvCell).join(",");
  return [head.join(","), ...report.byProduct.map(line), line({ ...report.total, name: "TOTAL" })].join("\n") + "\n";
}

/** Period presets on business dates. Weekly = Mon–Sun containing anchor. */
export function periodRange(kind: "daily" | "weekly" | "monthly" | "custom", anchor: string,
  custom?: { fromDate: string; toDate: string }) {
  assertValidDate(anchor, "anchor date");
  const d = new Date(`${anchor}T00:00:00Z`);
  const fmt = (x: Date) => x.toISOString().slice(0, 10);
  if (kind === "daily") return { fromDate: anchor, toDate: anchor };
  if (kind === "monthly") {
    const from = `${anchor.slice(0, 7)}-01`;
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
    return { fromDate: from, toDate: fmt(end) };
  }
  if (kind === "weekly") {
    const dow = (d.getUTCDay() + 6) % 7; // Mon=0
    const mon = new Date(d); mon.setUTCDate(d.getUTCDate() - dow);
    const sun = new Date(mon); sun.setUTCDate(mon.getUTCDate() + 6);
    return { fromDate: fmt(mon), toDate: fmt(sun) };
  }
  if (!custom) throw new Error("Custom period requires from/to dates");
  assertValidDate(custom.fromDate, "from date"); assertValidDate(custom.toDate, "to date");
  if (custom.fromDate > custom.toDate) throw new Error("Report from date is after to date");
  return custom;
}

export function inventoryAnalytics(pos: PosState, input: {
  workspaceId: string; fromDate: string; toDate: string; role: Role;
}) {
  assertProfitabilityRole(input.role);
  assertValidDate(input.fromDate, "from date"); assertValidDate(input.toDate, "to date");
  const valuation = inventoryValuation(pos, input.workspaceId, input.role);
  // Historical valuation from movement value sums at period boundaries.
  const valueAt = (date: string, inclusive: boolean) => {
    let v = 0, has = false;
    for (const m of pos.stockMovements ?? []) {
      if (m.workspaceId !== input.workspaceId) continue;
      if (inclusive ? m.businessDate <= date : m.businessDate < date) { v += m.valuePaise; has = true; }
    }
    return has ? v : null;
  };
  const dayBefore = (() => { const d = new Date(`${input.fromDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); })();
  const openingValue = valueAt(dayBefore, true);
  const closingValue = valueAt(input.toDate, true);
  const movements = (pos.stockMovements ?? []).filter(m => m.workspaceId === input.workspaceId);
  // Uncosted pool at a date, from signed movement pool deltas (not merely
  // today's items): period-end state must not change with later receipts.
  const poolAt = (date: string) => movements
    .filter(m => m.businessDate <= date)
    .reduce((sum, m) => sum + (m.uncostedQtyMilli ?? 0), 0);
  const openingUncostedQtyMilli = poolAt(dayBefore);
  const closingUncostedQtyMilli = poolAt(input.toDate);
  const inPeriod = movements.filter(m =>
    m.businessDate >= input.fromDate && m.businessDate <= input.toDate);
  // Uncosted quantity consumed in period makes known COGS incomplete even
  // if the pool is empty by period end.
  const uncostedConsumedQtyMilli = inPeriod
    .filter(m => m.type === "consumption")
    .reduce((sum, m) => sum + Math.max(-(m.uncostedQtyMilli ?? 0), 0), 0);
  const cogsKnown = inPeriod.filter(m => m.type === "consumption")
    .reduce((s2, m) => s2 - m.valuePaise, 0)
    - inPeriod.filter(m => m.type === "refund_restock")
    .reduce((s2, m) => s2 + m.valuePaise, 0);
  const periodDays = Math.round((Date.parse(input.toDate) - Date.parse(input.fromDate)) / 86_400_000) + 1;
  // Directive 008 (ORB-024): no assumed-zero opening estimate. Turnover is
  // N/A unless opening AND closing known valuations exist, no uncosted
  // pool/consumption touches the period, average value is positive and
  // net known COGS is non-negative. Period turnover, not annualised.
  let turnover: number | null = null, turnoverBasis: string;
  if (openingValue === null) {
    turnoverBasis = "N/A: no inventory movement history before period start — opening valuation unknown (not assumed zero)";
  } else if (closingValue === null) {
    turnoverBasis = "N/A: historical valuation unavailable at period end";
  } else if (openingUncostedQtyMilli > 0 || closingUncostedQtyMilli > 0 || uncostedConsumedQtyMilli > 0) {
    turnoverBasis = "N/A: uncosted inventory/consumption in period — known-value turnover would be misleading";
  } else if (cogsKnown < 0) {
    turnoverBasis = "N/A: net known COGS is negative in period (refund restocks exceed consumption)";
  } else {
    const avg = (openingValue + closingValue) / 2;
    if (avg <= 0) turnoverBasis = "N/A: average inventory valuation is zero or negative";
    else { turnover = Math.round((cogsKnown / avg) * 10000) / 10000;
      turnoverBasis = `Period turnover (not annualised, ${periodDays} days): net known COGS / average of opening & closing known valuation from movement history`; }
  }
  return { valuation, openingKnownValuePaise: openingValue, closingKnownValuePaise: closingValue,
    knownCogsPaise: cogsKnown, turnover, turnoverBasis, periodDays,
    openingUncostedQtyMilli, closingUncostedQtyMilli, uncostedConsumedQtyMilli,
    wastage: wastageReport(pos, input.workspaceId, input.fromDate, input.toDate),
    lowStock: lowStockReport(pos, input.workspaceId, input.role),
    reorderSuggestions: lowStockReport(pos, input.workspaceId, input.role)
      .filter(r => r.suggestedOrderMilli !== null && r.suggestedOrderMilli > 0)
      .map(r => ({ ...r, advisory: true as const })) };
}

export function supplierAgeingReport(pos: PosState, input: {
  workspaceId: string; asOf: string; role: Role;
}) {
  assertProfitabilityRole(input.role); assertValidDate(input.asOf, "as-of date");
  const rows = pos.suppliers.filter(s => s.workspaceId === input.workspaceId && !s.archivedAt)
    .map(s => {
      const ageing = supplierAgeing(pos, input.workspaceId, s.id, input.asOf);
      const receipts = (pos.goodsReceipts ?? [])
        .filter(r => r.workspaceId === input.workspaceId && r.supplierId === s.id && r.status === "posted")
        .map(r => {
          const { paymentAllocatedPaise, returnedPaise, outstandingPaise } =
            receiptAgeingComponents(pos, r);
          const daysOverdue = Math.floor((Date.parse(input.asOf) - Date.parse(r.dueOn)) / 86_400_000);
          const bucket = outstandingPaise <= 0 ? "settled" : daysOverdue <= 0 ? "current"
            : daysOverdue <= 30 ? "1-30" : daysOverdue <= 60 ? "31-60" : "over-60";
          // ORB-022: payment allocations and linked returns separated;
          // allocatedPaise now means payment allocations ONLY.
          return { receiptId: r.id, receivedOn: r.receivedOn, dueOn: r.dueOn,
            totalPayablePaise: r.totalPayablePaise,
            paymentAllocatedPaise, allocatedPaise: paymentAllocatedPaise,
            returnedPaise, outstandingPaise, daysOverdue, bucket };
        });
      return { supplierId: s.id, supplierName: s.name, ...ageing,
        totalOutstandingPaise: ageing.outstandingPaise, receipts };
    })
    .filter(r => r.totalOutstandingPaise !== 0 || r.receipts.length > 0);
  return { asOf: input.asOf, rows,
    totalGrossOpenPaise: rows.reduce((s, r) => s + r.grossOpenPaise, 0),
    totalUnallocatedAdvancePaise: rows.reduce((s, r) => s + r.unallocatedAdvancePaise, 0),
    totalUnlinkedReturnsPaise: rows.reduce((s, r) => s + r.unlinkedReturnsPaise, 0),
    totalOutstandingPaise: rows.reduce((s, r) => s + r.totalOutstandingPaise, 0) };
}
export function supplierAgeingCsv(pos: PosState, input: { workspaceId: string; asOf: string; role: Role }): string {
  const r = supplierAgeingReport(pos, input);
  const head = "supplier,receipt_id,received_on,due_on,total_payable_paise,payment_allocated_paise,returned_paise,outstanding_paise,days_overdue,bucket";
  const lines: string[] = [head];
  for (const s of r.rows) for (const rec of s.receipts) {
    lines.push([s.supplierName, rec.receiptId, rec.receivedOn, rec.dueOn, rec.totalPayablePaise,
      rec.paymentAllocatedPaise, rec.returnedPaise, rec.outstandingPaise,
      rec.daysOverdue, rec.bucket].map(csvCell).join(","));
  }
  return lines.join("\n") + "\n";
}

/** Orbis One management P&L (owner only, Directive 014C). Cash flow & balance items separate. */
export function managementPnl(pos: PosState, ledger: LedgerState, input: {
  businessWorkspaceId: string; fromDate: string; toDate: string; role: Role; timezone?: string;
}) {
  assertBusinessPnlRole(input.role);
  const prof = profitabilityReport(pos, { workspaceId: input.businessWorkspaceId,
    fromDate: input.fromDate, toDate: input.toDate, role: input.role, timezone: input.timezone });
  const t = prof.total;
  const wastage = wastageReport(pos, input.businessWorkspaceId, input.fromDate, input.toDate);
  // Operating expenses: business_expense/expense ledger txns in period,
  // net of reversals/refunds. Supplier payments & owner flows excluded.
  const txnById = new Map(ledger.transactions.map(x => [x.id, x]));
  let opex = 0, supplierPaymentsCash = 0, ownerNetCash = 0, saleCash = 0, refundCash = 0;
  for (const e of ledger.entries) {
    const tx = txnById.get(e.transactionId);
    if (!tx || tx.workspaceId !== input.businessWorkspaceId
      || tx.occurredOn < input.fromDate || tx.occurredOn > input.toDate) continue;
    const orig = tx.type === "reversal" && tx.reversalOfId ? txnById.get(tx.reversalOfId) : tx;
    if (!orig) continue;
    if (orig.type === "business_expense" || orig.type === "expense") opex += -e.amountPaise;
    else if (orig.type === "refund") opex -= e.amountPaise;
    else if (orig.type === "supplier_payment") supplierPaymentsCash += -e.amountPaise;
    else if (orig.type.startsWith("owner_")) ownerNetCash += e.amountPaise;
    else if (orig.type === "sale") saleCash += e.amountPaise;
    else if (orig.type === "sale_refund") refundCash += -e.amountPaise;
  }
  const ageing = supplierAgeingReport(pos, { workspaceId: input.businessWorkspaceId,
    asOf: input.toDate, role: input.role });
  const valuation = inventoryValuation(pos, input.businessWorkspaceId, input.role);
  const fullyGross = t.fullyCostedGrossProfitPaise;
  return {
    workspaceId: input.businessWorkspaceId, fromDate: input.fromDate, toDate: input.toDate,
    timezone: prof.timezone,
    revenuePaise: t.grossRevenuePaise, salesRefundsPaise: t.refundRevenuePaise,
    netRevenuePaise: t.totalNetRevenuePaise,
    fullyCostedNetRevenuePaise: t.fullyCostedNetRevenuePaise,
    partiallyCostedNetRevenuePaise: t.partiallyCostedNetRevenuePaise,
    uncostedNetRevenuePaise: t.uncostedNetRevenuePaise,
    knownCogsPaise: t.knownCogsPaise, fullyCostedCogsPaise: t.fullyCostedCogsPaise,
    grossProfitFullyCostedPaise: fullyGross,
    grossMarginFullyCostedBps: t.fullyCostedGrossMarginBps,
    completeness: t.completeness,
    warnings: (t.completeness === "incomplete" || wastage.totalUncostedQtyMilli > 0)
      ? [...prof.warnings, "Net operating profit N/A: incomplete costing (see netOperatingProfitBasis)."]
      : prof.warnings,
    wastageKnownCostPaise: wastage.totalKnownCostPaise,
    wastageUncostedQtyMilli: wastage.totalUncostedQtyMilli,
    operatingExpensesPaise: opex,
    // Directive 008 (ORB-021): net operating profit is N/A (null) when
    // cost coverage is incomplete or wastage has uncosted quantity —
    // business-wide opex/wastage cannot be netted against a partial
    // fully-costed gross profit to present a profit figure. Fully-costed
    // gross profit above remains, labelled as its own population.
    netOperatingProfitFullyCostedBasisPaise:
      (t.completeness === "incomplete" || wastage.totalUncostedQtyMilli > 0)
        ? null
        : fullyGross - wastage.totalKnownCostPaise - opex,
    netOperatingProfitBasis:
      t.completeness === "incomplete"
        ? "N/A: incomplete cost coverage — net operating profit cannot be stated; fully-costed gross profit covers fully-costed sales only"
        : wastage.totalUncostedQtyMilli > 0
          ? "N/A: uncosted wastage in period — net operating profit cannot be stated"
          : "Fully-costed gross profit - known wastage - operating expenses (complete cost coverage)",
    cashFlow: { saleCashPaise: saleCash, refundCashPaise: refundCash,
      supplierPaymentsPaise: supplierPaymentsCash, ownerNetPaise: ownerNetCash,
      operatingExpensesCashPaise: opex },
    balanceSheetItems: { inventoryKnownValuePaise: valuation.totalKnownValuePaise,
      inventoryUncostedQtyMilli: valuation.totalUncostedQtyMilli,
      supplierLiabilitiesPaise: ageing.totalOutstandingPaise },
    statutoryClaim: "Management reporting only — not statutory accounting or GST compliance.",
  };
}
