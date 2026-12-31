/**
 * @orbis/business — POS + owner-transfer domain logic shared by Orbis POS and Orbis One.
 * Pricing modes (007B.1): tax-exclusive adds tax on discounted taxable value;
 * tax-inclusive extracts tax from the discounted customer total. Discount is
 * allocated proportionally on gross line amounts (largest remainder), then
 * per-line taxable/tax are derived and rounded half-up once per line.
 * Percentages are integer basis points (5% = 500). Money is integer paise.
 * Finalized invoices are immutable snapshots. Checkout is idempotent and posts
 * a ledger entry to the business workspace (sale) so Orbis One can consolidate.
 */
export * from "./authorization";
export * from "./pdf";
export * from "./inventory";
export * from "./recipes";
export * from "./profitability";
import { percentOf, assertPaise, allocateProportional, mulQty, add, type Paise } from "@orbis/money";
import {
  uid, payloadFingerprint, assertWorkspaceWritable, assertValidDate,
  isEligibleOwnerTransferAccount, monthlyFlows, netWorth, monthOf,
  type LedgerState, type Transaction,
} from "@orbis/personal";
import { planConsumption } from "./recipes";
import { sanitizeCustomerSnapshot } from "./authorization";
import { postStockMovement, wacCostPaise, cumulativeSharePaise, costCoverageBps } from "./inventory";

/**
 * Exact largest-remainder split of a movement cost across contributing
 * order lines, proportional to demand quantity. allocateProportional
 * rejects total > sum(weights), so weights are scaled up uniformly
 * (proportions and remainder ordering are preserved exactly); a BigInt
 * fallback covers quantities too large to scale safely.
 */
function allocateCostExact(totalPaise: Paise, weights: number[]): Paise[] {
  if (!weights.length) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  if (totalPaise === 0 || sum === 0) return weights.map(() => 0);
  const scale = Math.max(1, Math.ceil(totalPaise / sum));
  const scaled = weights.map((w) => w * scale);
  if (scaled.every((w) => Number.isSafeInteger(w))) {
    return allocateProportional(totalPaise, scaled);
  }
  const total = BigInt(totalPaise), denom = BigInt(sum);
  const parts = weights.map((w, i) => {
    const num = total * BigInt(w);
    return { i, base: num / denom, rem: num % denom, w };
  });
  const alloc = parts.map((x) => x.base);
  let remainder = total - alloc.reduce((a, b) => a + b, 0n);
  const order = [...parts].sort((a, b) =>
    a.rem !== b.rem ? (a.rem > b.rem ? -1 : 1) : b.w - a.w || a.i - b.i);
  for (const o of order) { if (remainder <= 0n) break; alloc[o.i] += 1n; remainder -= 1n; }
  return alloc.map((v) => Number(v));
}

export type Role = "owner" | "admin" | "manager" | "cashier";
export type PricingMode = "tax_exclusive" | "tax_inclusive";
export interface BusinessProfile {
  workspaceId: string; name: string; address: string; phone: string; email: string;
  taxId: string; currency: "INR"; timezone: string; receiptFooter: string;
  invoicePrefix: string; defaultTaxBps: number;
  defaultPricingMode?: PricingMode;
  /** Business-day cutoff "HH:MM" (ORB-104/110); owner-only to change. */
  businessDayCutoff?: string;
}
export interface PosCategory { id: string; workspaceId: string; name: string; archivedAt: string | null; }
/** Stage B costing: direct finished-good stock, recipe ingredients, or untracked. */
export type CostingMode = "direct" | "recipe" | "untracked";
export interface PosProduct {
  id: string; workspaceId: string; categoryId: string | null; name: string; sku: string;
  pricePaise: Paise; taxBps: number; stockQty: number | null; // null = not tracked (legacy)
  pricingMode?: PricingMode; // absent = business default / tax_exclusive (legacy)
  /** Absent = legacy: stockQty tracked, or untracked when stockQty is null. */
  costingMode?: CostingMode;
  /** Linked finished_good inventory item for costingMode "direct". */
  inventoryItemId?: string | null;
  /** ORB-018 cutover timestamp; set exactly once by the migration. */
  stockMigratedAt?: string | null;
  isAvailable: boolean; archivedAt: string | null;
  /**
   * Server-computed stock status for cashier catalogue rows (ORB-103):
   * present when stockQty is deliberately withheld (null) by
   * pos_catalogue. Manager+ rows carry the exact stockQty instead.
   */
  stockStatus?: "untracked" | "out_of_stock" | "low_stock" | "in_stock";
}
export interface CartLine { productId: string; quantity: number; }
export interface OrderItemSnapshot {
  /** Stable order-item id (DB pos_order_items.id); absent in pre-006 demo data. */
  id?: string;
  productId: string; productName: string; unitPricePaise: Paise; quantity: number;
  lineSubtotalPaise: Paise; discountAllocatedPaise: Paise; taxBps: number;
  taxPaise: Paise; lineTotalPaise: Paise;
  /** Immutable pricing snapshot (007B.1); absent in pre-007B data = exclusive. */
  pricingMode?: PricingMode; taxablePaise?: Paise;
  /**
   * Stage B COGS snapshot. Contains cost data — UI must hide these fields
   * from cashiers (checkout itself is cashier-allowed).
   * "legacy" = pre-cutover stockQty tracking (no inventory cost known).
   */
  costingMode?: CostingMode | "legacy";
  recipeId?: string | null; recipeVersion?: number | null;
  /**
   * KNOWN COGS (Stage B closure): known inventory value consumed.
   * Uncosted-pool quantity contributes 0, so when uncostedQtyMilli > 0
   * this is a floor, not the exact COGS. knownCogsPaise is the same
   * value named explicitly.
   */
  cogsPaise?: Paise; knownCogsPaise?: Paise;
  /**
   * Uncosted-pool quantity consumed (milli-units summed across
   * ingredient base units for recipe lines — consumptionLines carry the
   * authoritative per-item values). Legacy lines: quantity × 1000.
   */
  uncostedQtyMilli?: number;
  /** Costed share in bps (10000 = fully costed); null when not applicable (untracked). */
  costCoverageBps?: number | null;
  uncosted?: boolean;
  consumptionLines?: {
    itemId: string; itemName: string; qtyMilli: number;
    costPaise: Paise; knownCostPaise?: Paise;
    uncostedQtyMilli?: number; costCoverageBps?: number | null;
    movementId: string;
  }[];
}
export interface PosOrder {
  id: string; workspaceId: string; status: "completed" | "partially_refunded" | "refunded";
  orderType: "dine_in" | "takeaway"; items: OrderItemSnapshot[];
  subtotalPaise: Paise; discountPaise: Paise; taxablePaise: Paise;
  taxPaise: Paise; totalPaise: Paise; idempotencyKey: string;
  createdBy: string; businessDate: string; createdAt: string;
  refundReason: string | null;
  /** Actual refund business date (ORB-007); original businessDate is preserved. */
  refundBusinessDate?: string | null; refundedPaise?: Paise;
  refundedDiscountPaise?: Paise; refundedTaxPaise?: Paise;
  payloadHash?: string;
  /** Directive 007A optional customer attachment + historical snapshot. */
  customerId?: string | null;
  customerSnapshot?: { name: string; phone: string; email: string } | null;
}
export interface PosCustomer {
  id: string; workspaceId: string; name: string;
  phone: string; email: string; notes: string;
  archivedAt: string | null; anonymizedAt?: string | null;
  createdAt: string; updatedAt: string;
}
export type CreditNoteReversalMode = "document_only" | "payout_never_made" | "repayment_received";
export interface PosRefundReversal {
  id: string; workspaceId: string; refundId: string; creditNoteId: string;
  creditNoteNumber: string; orderId: string; mode: CreditNoteReversalMode;
  reason: string; authorizedBy: string; businessDate: string;
  settlementAccountId: string | null; settlementMethod: string | null;
  amountPaise: Paise; /** ledger amount actually posted (+), 0 for document_only */
  ledgerAmountPaise: Paise; ledgerTransactionId: string | null;
  stockRemovedQuantity: number; idempotencyKey: string; payloadHash: string;
  createdAt: string;
}
export type RefundCondition = "resellable" | "damaged" | "consumed" | "not_returned";
export interface RefundSelection {
  orderItemId?: string; productId?: string; quantity: number;
  /** Units confirmed reusable/resellable. Default 0 — Directive 006: no restock by default. */
  restockQuantity?: number; restock?: boolean; condition?: RefundCondition;
}
export interface PosRefundItem {
  id: string; refundId: string; orderItemId: string | null; productId: string;
  productName: string; quantity: number; restockedQuantity: number;
  condition: RefundCondition; unitPricePaise: Paise; subtotalPaise: Paise;
  discountPaise: Paise; taxBps: number; taxPaise: Paise; totalPaise: Paise;
  inventoryAdjustmentId: string | null;
  /** Stage B: COGS value restored to inventory by a resellable direct restock. */
  cogsRestoredPaise?: Paise;
  /** Stage B closure: uncosted-pool quantity restored by a direct restock. */
  uncostedRestoredQtyMilli?: number;
  /** Stage B: refund_restock stock movement id, when one was posted. */
  stockMovementId?: string | null;
}
export interface PosRefund {
  id: string; workspaceId: string; orderId: string; invoiceNumber: string | null;
  creditNoteId: string; creditNoteNumber: string; businessDate: string;
  reason: string; authorizedBy: string; settlementMethod: "cash" | "upi" | "card" | "bank";
  settlementAccountId: string; subtotalPaise: Paise; discountPaise: Paise;
  taxPaise: Paise; totalPaise: Paise; remainingAfterPaise: Paise;
  ledgerTransactionId: string | null; idempotencyKey: string; payloadHash: string;
  status: "posted"; createdAt: string; items: PosRefundItem[];
}
export interface CreditNote {
  id: string; workspaceId: string; refundId: string; orderId: string;
  creditNoteNumber: string; series: string; periodKey: string; sequenceValue: number;
  issuedAt: string; status: "issued";
  snapshot: {
    businessName: string; address: string; phone: string; email: string; taxId: string;
    invoiceNumber: string | null; refundDate: string; reason: string;
    settlementMethod: string; authorizedBy: string; items: PosRefundItem[];
    subtotalPaise: Paise; discountPaise: Paise; taxPaise: Paise; totalPaise: Paise;
  };
}
export interface PosPayment {
  id: string; orderId: string; method: "cash" | "upi" | "card";
  amountPaise: Paise; tenderedPaise: Paise | null; changePaise: Paise | null;
  referenceNote: string; status: "recorded" | "partially_refunded" | "refunded";
}
export interface PosInvoice {
  id: string; workspaceId: string; orderId: string; invoiceNumber: string;
  sequenceValue: number; issuedAt: string; status: "issued" | "partially_credited" | "credited";
  snapshot: { businessName: string; address: string; taxId: string; receiptFooter: string; items: OrderItemSnapshot[]; subtotalPaise: Paise; discountPaise: Paise; taxPaise: Paise; totalPaise: Paise; paymentMethod: string };
}
export interface Supplier {
  id: string; workspaceId: string; name: string; phone: string; archivedAt: string | null;
  contactPerson?: string; email?: string; address?: string; category?: string;
  notes?: string; createdBy?: string; createdAt?: string; updatedAt?: string;
  paymentTermsDays?: number; // 007B.2 supplier terms (snapshot on receipt)
}
export interface StaffMember { userId: string; email: string; role: Role; joinedAt: string; }
export interface StaffInvitation {
  id: string; workspaceId: string; email: string; role: Exclude<Role, "owner">;
  tokenHash: string; invitedBy: string; expiresAt: string;
  status: "pending" | "accepted" | "cancelled" | "expired";
  acceptedBy?: string | null; createdAt: string;
}
export interface HeldOrder { id: string; label: string; lines: CartLine[]; orderType: "dine_in" | "takeaway"; createdAt: string; /** Creator (014C): cashiers only see/resume their own held orders. Absent in legacy demo data. */ createdBy?: string; /** Scope stamps (014C.1): cashier held orders clear on workspace/day change. Absent in legacy demo data (manager-only). */ workspaceId?: string; businessDate?: string; }

export interface InventoryAdjustment {
  id: string; workspaceId: string; productId: string;
  deltaQty: number; resultingQty: number; reason: string;
  actorId: string; idempotencyKey: string; createdAt: string;
}
export interface PosState {
  profile: BusinessProfile; categories: PosCategory[]; products: PosProduct[];
  orders: PosOrder[]; payments: PosPayment[]; invoices: PosInvoice[];
  suppliers: Supplier[]; held: HeldOrder[]; nextInvoiceSeq: number;
  inventoryAdjustments?: InventoryAdjustment[];
  refunds?: PosRefund[]; creditNotes?: CreditNote[]; nextCreditNoteSeq?: number;
  customers?: PosCustomer[]; refundReversals?: PosRefundReversal[];
  staffMembers?: StaffMember[]; staffInvitations?: StaffInvitation[];
  // Directive 007B.2 Stage A inventory subledger (optional for legacy state).
  inventoryItems?: import("./inventory").InventoryItem[];
  stockMovements?: import("./inventory").StockMovement[];
  purchaseOrders?: import("./inventory").PurchaseOrder[];
  goodsReceipts?: import("./inventory").GoodsReceipt[];
  supplierPayments?: import("./inventory").SupplierPayment[];
  supplierReturns?: import("./inventory").SupplierReturn[];
  nextPurchaseOrderSeq?: number;
  // Directive 007B.2 Stage B (optional for legacy state).
  recipes?: import("./recipes").Recipe[];
  stockCounts?: import("./inventory").StockCountSession[];
}

export interface CheckoutTotals {
  items: OrderItemSnapshot[]; subtotalPaise: Paise; discountPaise: Paise;
  taxablePaise: Paise; taxPaise: Paise; totalPaise: Paise;
}

/**
 * Server-authoritative totals: prices/tax come from product records, never the client.
 * Discount is allocated proportionally per line (largest-remainder so lines sum exactly),
 * tax computed per line on the discounted amount, rounded half-up to paise.
 * Fixture: ₹350 − ₹20 discount + 5% tax = ₹346.50.
 */
export function computeCheckout(products: PosProduct[], lines: CartLine[], discountPaise: Paise, defaultPricingMode: PricingMode = "tax_exclusive"): CheckoutTotals {
  if (!lines.length) throw new Error("Cart is empty");
  assertPaise(discountPaise, "discount");
  if (discountPaise < 0) throw new Error("Discount cannot be negative");
  // ORB-002: aggregate duplicate product lines BEFORE stock validation/tax,
  // matching the SQL pos_checkout merge. Each raw line is validated first.
  const aggregated = new Map<string, number>();
  for (const l of lines) {
    if (!Number.isSafeInteger(l.quantity) || l.quantity <= 0) throw new Error("Quantity must be a positive integer");
    const total = (aggregated.get(l.productId) ?? 0) + l.quantity;
    if (!Number.isSafeInteger(total)) throw new Error("Quantity exceeds safe integer range");
    aggregated.set(l.productId, total);
  }
  const resolved = [...aggregated.entries()].map(([productId, quantity]) => {
    const p = products.find((x) => x.id === productId);
    if (!p) throw new Error("Product not found");
    if (p.archivedAt || !p.isAvailable) throw new Error(`${p.name} is not available`);
    assertPaise(p.pricePaise, "product price");
    if (p.pricePaise < 0) throw new Error(`${p.name} has a negative price`);
    if (!Number.isSafeInteger(p.taxBps) || p.taxBps < 0 || p.taxBps > 10000) {
      throw new Error(`${p.name} tax rate must be between 0% and 100%`);
    }
    if (p.stockQty !== null && (!Number.isSafeInteger(p.stockQty) || p.stockQty < 0)) {
      throw new Error(`${p.name} has invalid stock quantity`);
    }
    return { p, quantity, lineSubtotal: mulQty(p.pricePaise, quantity) };
  });
  const subtotal = add(...resolved.map((r) => r.lineSubtotal));
  if (discountPaise > subtotal) throw new Error("Discount exceeds subtotal");
  // ORB-006: exact BigInt largest-remainder allocation, no float intermediates.
  const alloc = allocateProportional(discountPaise, resolved.map((r) => r.lineSubtotal));
  const items: OrderItemSnapshot[] = resolved.map((r, i) => {
    const mode: PricingMode = r.p.pricingMode ?? defaultPricingMode;
    if (mode !== "tax_exclusive" && mode !== "tax_inclusive") throw new Error(`${r.p.name} has invalid pricing mode`);
    const net = r.lineSubtotal - alloc[i]; // customer amount before exclusive tax / incl. tax
    let taxable: Paise; let tax: Paise; let total: Paise;
    if (mode === "tax_inclusive") {
      total = net;
      // taxable = round-half-up(total * 10000 / (10000 + bps)), exact BigInt.
      taxable = r.p.taxBps === 0 ? total
        : Number((2n * BigInt(total) * 10000n + BigInt(10000 + r.p.taxBps)) / (2n * BigInt(10000 + r.p.taxBps)));
      tax = total - taxable;
    } else {
      taxable = net; tax = percentOf(taxable, r.p.taxBps); total = taxable + tax;
    }
    return {
      productId: r.p.id, productName: r.p.name, unitPricePaise: r.p.pricePaise,
      quantity: r.quantity, lineSubtotalPaise: r.lineSubtotal,
      discountAllocatedPaise: alloc[i], taxBps: r.p.taxBps, taxPaise: tax,
      lineTotalPaise: total, pricingMode: mode, taxablePaise: taxable,
    };
  });
  const taxPaise = add(...items.map((i) => i.taxPaise));
  const taxablePaise = add(...items.map((i) => i.taxablePaise ?? (i.lineSubtotalPaise - i.discountAllocatedPaise)));
  return { items, subtotalPaise: subtotal, discountPaise, taxablePaise, taxPaise, totalPaise: add(taxablePaise, taxPaise) };
}

export interface CheckoutInput {
  workspaceId: string; lines: CartLine[]; discountPaise: Paise;
  orderType: "dine_in" | "takeaway"; paymentMethod: "cash" | "upi" | "card";
  tenderedPaise?: Paise | null; referenceNote?: string;
  businessDate: string; actorId: string; role: Role; idempotencyKey: string;
  ledgerAccountId: string; // business cash/bank account receiving the sale entry
  customerId?: string | null;
}

/**
 * Atomic checkout over (PosState, LedgerState): order + payment + invoice +
 * stock deduction + ledger sale entry, or nothing. Idempotent by key.
 * In Supabase mode this is the pos_checkout RPC; prices are re-read in the DB.
 */
export function checkout(
  pos: PosState, ledger: LedgerState, input: CheckoutInput,
): { pos: PosState; ledger: LedgerState; order: PosOrder; invoice: PosInvoice; duplicate: boolean } {
  // Replay contract (ORB-105, mirrors pos_checkout): the payload hash
  // covers the sale payload only — not actor/role/business date — so an
  // authorized retry (same cashier same day, or manager+) replays, while
  // a cashier replaying another cashier's or a previous-day order is
  // denied generically before any payload comparison or result leak.
  const fingerprint = payloadFingerprint("pos_checkout", {
    workspaceId: input.workspaceId,
    lines: [...input.lines].sort((a, b) => a.productId.localeCompare(b.productId)),
    discountPaise: input.discountPaise, orderType: input.orderType,
    paymentMethod: input.paymentMethod, tenderedPaise: input.tenderedPaise ?? null,
    ledgerAccountId: input.ledgerAccountId,
  });
  const legacyFingerprint = payloadFingerprint("pos_checkout", {
    ...input, idempotencyKey: undefined,
    lines: [...input.lines].sort((a, b) => a.productId.localeCompare(b.productId)),
  });
  const dupOrder = pos.orders.find((o) => o.workspaceId === input.workspaceId && o.idempotencyKey === input.idempotencyKey);
  if (dupOrder) {
    if (input.role === "cashier"
        && (dupOrder.createdBy !== input.actorId || dupOrder.businessDate !== input.businessDate)) {
      throw new Error("Checkout could not be completed with this idempotency key");
    }
    if (dupOrder.payloadHash && dupOrder.payloadHash !== fingerprint
        && dupOrder.payloadHash !== legacyFingerprint) {
      throw new Error("Idempotency key reused with a different payload");
    }
    if (!dupOrder.payloadHash) {
      // Decision 06.6: legacy order without fingerprint — verify every field
      // recoverable from the order/payment; mismatch fails closed.
      const pay = pos.payments.find((x) => x.orderId === dupOrder.id);
      const agg = new Map<string, number>();
      for (const l of input.lines) agg.set(l.productId, (agg.get(l.productId) ?? 0) + l.quantity);
      const sameLines = dupOrder.items.length === agg.size
        && dupOrder.items.every((i) => agg.get(i.productId) === i.quantity);
      const same = sameLines
        && dupOrder.discountPaise === input.discountPaise
        && dupOrder.orderType === input.orderType
        && dupOrder.businessDate === input.businessDate
        && dupOrder.createdBy === input.actorId
        && (!pay || pay.method === input.paymentMethod);
      if (!same) throw new Error("Idempotency key reused with a different payload (legacy order)");
    }
    const invoice = pos.invoices.find((i) => i.orderId === dupOrder.id);
    if (!invoice) throw new Error("Duplicate order without invoice — data integrity error");
    return { pos, ledger, order: dupOrder, invoice, duplicate: true };
  }
  assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.businessDate, "business date");
  if (pos.profile.workspaceId !== input.workspaceId) {
    throw new Error("POS profile belongs to another workspace");
  }
  // Role cap: cashiers may discount at most 10% of subtotal, exact
  // cross-multiplication (no rounding up of the cap — ORB-006).
  const totals = computeCheckout(pos.products, input.lines, input.discountPaise, pos.profile.defaultPricingMode ?? "tax_exclusive");
  if (input.role === "cashier" && BigInt(input.discountPaise) * 10000n > BigInt(totals.subtotalPaise) * 1000n) {
    throw new Error("Cashier discount limit is 10% — ask the owner/manager");
  }
  for (const item of totals.items) {
    const p = pos.products.find((x) => x.id === item.productId);
    if (p && p.stockQty !== null && p.stockQty < item.quantity) {
      throw new Error(`Insufficient stock for ${p.name} (${p.stockQty} left)`);
    }
  }
  // Stage B: aggregate direct/recipe demand across the cart and validate
  // availability BEFORE posting anything (Fixture B atomic rejection).
  // Free / 100%-discount lines consume exactly like paid lines.
  const consumption = planConsumption(pos, input.workspaceId, totals.items.map((item) => ({
    product: pos.products.find((x) => x.id === item.productId)!,
    quantity: item.quantity,
  })));
  let change: Paise | null = null;
  if (input.tenderedPaise != null) assertPaise(input.tenderedPaise, "tendered amount");
  if (input.paymentMethod === "cash") {
    const tendered = input.tenderedPaise ?? totals.totalPaise;
    if (tendered < totals.totalPaise) throw new Error("Tendered amount is less than the total");
    change = tendered - totals.totalPaise;
  }
  let customer: PosCustomer | null = null;
  if (input.customerId) {
    customer = (pos.customers ?? []).find((c) => c.id === input.customerId && c.workspaceId === input.workspaceId) ?? null;
    if (!customer || customer.archivedAt) throw new Error("Customer not found in this workspace");
  }
  const settleAccount = ledger.accounts.find((a) => a.id === input.ledgerAccountId && a.workspaceId === input.workspaceId);
  if (!settleAccount || settleAccount.archivedAt) throw new Error("Settlement account not found in this workspace");
  for (const item of totals.items) item.id = uid("oitem");
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const order: PosOrder = {
    id: uid("ord"), workspaceId: input.workspaceId, status: "completed",
    orderType: input.orderType, items: totals.items,
    subtotalPaise: totals.subtotalPaise, discountPaise: totals.discountPaise,
    taxablePaise: totals.taxablePaise, taxPaise: totals.taxPaise, totalPaise: totals.totalPaise,
    idempotencyKey: input.idempotencyKey, createdBy: input.actorId,
    businessDate: input.businessDate, createdAt: new Date().toISOString(), refundReason: null,
    refundBusinessDate: null, refundedPaise: 0, refundedDiscountPaise: 0, refundedTaxPaise: 0, payloadHash: fingerprint,
    customerId: customer?.id ?? null,
    customerSnapshot: customer
      ? sanitizeCustomerSnapshot(
          { name: customer.name, phone: customer.phone, email: customer.email }, input.role)
      : null,
  };
  const seq = nextPos.nextInvoiceSeq;
  const invoice: PosInvoice = {
    id: uid("inv"), workspaceId: input.workspaceId, orderId: order.id,
    invoiceNumber: `${nextPos.profile.invoicePrefix}${String(seq).padStart(4, "0")}`,
    sequenceValue: seq, issuedAt: new Date().toISOString(), status: "issued",
    snapshot: {
      businessName: nextPos.profile.name, address: nextPos.profile.address,
      taxId: nextPos.profile.taxId, receiptFooter: nextPos.profile.receiptFooter,
      items: totals.items, subtotalPaise: totals.subtotalPaise,
      discountPaise: totals.discountPaise, taxPaise: totals.taxPaise,
      totalPaise: totals.totalPaise, paymentMethod: input.paymentMethod,
    },
  };
  nextPos.nextInvoiceSeq = seq + 1;
  nextPos.orders.push(order);
  nextPos.invoices.push(invoice);
  nextPos.payments.push({
    id: uid("pay"), orderId: order.id, method: input.paymentMethod,
    amountPaise: totals.totalPaise,
    tenderedPaise: input.paymentMethod === "cash" ? (input.tenderedPaise ?? totals.totalPaise) : null,
    changePaise: change, referenceNote: input.referenceNote ?? "", status: "recorded",
  });
  for (const item of totals.items) {
    const p = nextPos.products.find((x) => x.id === item.productId);
    if (p && p.stockQty !== null) p.stockQty -= item.quantity;
  }
  // Stage B consumption: one movement per inventory item at aggregated
  // WAC; cost allocated back to contributing order lines exactly
  // (largest remainder) so per-item COGS sums to the movement cost.
  // Snapshot cost fields must be hidden from cashiers by the UI.
  totals.items.forEach((item, i) => {
    const linePlan = consumption.lines[i];
    item.costingMode = linePlan.costingMode;
    item.recipeId = linePlan.recipeId;
    item.recipeVersion = linePlan.recipeVersion;
    item.cogsPaise = 0; item.knownCogsPaise = 0;
    // Legacy tracked stock has no known cost: fully uncosted.
    item.uncostedQtyMilli = linePlan.costingMode === "legacy" ? item.quantity * 1000 : 0;
    item.costCoverageBps = linePlan.costingMode === "legacy" ? 0
      : linePlan.costingMode === "untracked" ? null : 10000;
    item.uncosted = linePlan.costingMode === "legacy";
    item.consumptionLines = [];
  });
  for (const d of consumption.demand) {
    const item = (nextPos.inventoryItems ?? []).find((x) => x.id === d.item.id)!;
    const cost = wacCostPaise(item, d.qtyMilli);
    const movement = postStockMovement(nextPos, item, {
      type: "consumption", qtyMilli: -d.qtyMilli, valuePaise: -cost,
      businessDate: input.businessDate, reason: `Sale ${invoice.invoiceNumber}`,
      actorId: input.actorId, sourceType: "pos_order", sourceId: order.id,
      reversalOfId: null,
      idempotencyKey: `${input.idempotencyKey}:consumption:${item.id}`,
    });
    const allocations = allocateCostExact(cost, d.contributions.map((c) => c.qtyMilli));
    // Uncosted-pool quantity that left with this demand, allocated to
    // contributing lines by the same exact largest-remainder method.
    const poolOut = -(movement.uncostedQtyMilli ?? 0);
    const poolAllocations = allocateCostExact(poolOut, d.contributions.map((c) => c.qtyMilli));
    d.contributions.forEach((c, ci) => {
      const orderItem = totals.items[c.lineIndex];
      orderItem.cogsPaise = (orderItem.cogsPaise ?? 0) + allocations[ci];
      orderItem.knownCogsPaise = orderItem.cogsPaise;
      orderItem.uncostedQtyMilli = (orderItem.uncostedQtyMilli ?? 0) + poolAllocations[ci];
      orderItem.uncosted = (orderItem.uncostedQtyMilli ?? 0) > 0;
      orderItem.consumptionLines!.push({
        itemId: item.id, itemName: item.name, qtyMilli: c.qtyMilli,
        costPaise: allocations[ci], knownCostPaise: allocations[ci],
        uncostedQtyMilli: poolAllocations[ci],
        costCoverageBps: costCoverageBps(c.qtyMilli, poolAllocations[ci]),
        movementId: movement.id,
      });
    });
  }
  // Line coverage: quantity-weighted across its consumption lines
  // (milli-units; per-item coverage above is authoritative for recipes).
  for (const item of totals.items) {
    if (item.costingMode === "direct" || item.costingMode === "recipe") {
      const qty = (item.consumptionLines ?? []).reduce((sum, c) => sum + c.qtyMilli, 0);
      item.costCoverageBps = costCoverageBps(qty, item.uncostedQtyMilli ?? 0);
    }
  }
  // Ledger posting: sale income into the business account (gross total received).
  const txn: Transaction = {
    id: uid("txn"), workspaceId: input.workspaceId, type: "sale", categoryId: null,
    occurredOn: input.businessDate, description: `Sale ${invoice.invoiceNumber}`,
    notes: `Recorded ${input.paymentMethod} payment — recording only, not payment processing.`,
    status: "posted", reversalOfId: null, refundOfId: null, transferGroupId: null,
    idempotencyKey: `sale:${input.idempotencyKey}`, createdBy: input.actorId,
    createdAt: new Date().toISOString(),
  };
  nextLedger.transactions.push(txn);
  nextLedger.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: input.ledgerAccountId, amountPaise: totals.totalPaise });
  nextLedger.audit.push({
    id: uid("aud"), workspaceId: input.workspaceId, actorId: input.actorId,
    action: "pos.checkout", entityType: "order", entityId: order.id,
    detail: invoice.invoiceNumber, createdAt: new Date().toISOString(),
  });
  return { pos: nextPos, ledger: nextLedger, order, invoice, duplicate: false };
}

// ---------- Directive 006: partial POS refunds & credit notes ----------
/**
 * Exact refund allocation from the ORIGINAL line snapshots (never current
 * product prices). Cumulative method: for a line of quantity Q with snapshot
 * components (subtotal S, allocated discount D, tax T), the cumulative
 * refunded component after q units is round-half-up(component × q / Q) in
 * BigInt; each refund posts cumulative-minus-previously-refunded. The final
 * eligible refund (q = Q) therefore takes the exact remaining paise, so any
 * sequence of partial refunds sums exactly to the line total, and cumulative
 * discount/tax never exceed the original line's. SQL parity:
 * pos_refund_partial in 20261218000100_pos_partial_refunds.sql.
 */
function cumulativeComponent(componentPaise: Paise, cumQty: number, totalQty: number): Paise {
  assertPaise(componentPaise, "line component");
  if (componentPaise < 0) throw new Error("Line component cannot be negative");
  if (cumQty === totalQty) return componentPaise;
  const num = BigInt(componentPaise) * BigInt(cumQty);
  const den = BigInt(totalQty);
  return Number((2n * num + den) / (2n * den)); // round half-up, exact
}

const refundItemKey = (orderItemId: string | null | undefined, productId: string) =>
  orderItemId ? `item:${orderItemId}` : `product:${productId}`;

export interface RefundLineCalc {
  item: OrderItemSnapshot; quantity: number; restockedQuantity: number;
  condition: RefundCondition; subtotalPaise: Paise; discountPaise: Paise;
  taxPaise: Paise; totalPaise: Paise; remainingQuantityAfter: number;
}
export interface RefundCalc {
  lines: RefundLineCalc[]; subtotalPaise: Paise; discountPaise: Paise;
  taxPaise: Paise; totalPaise: Paise; previouslyRefundedPaise: Paise;
  remainingAfterPaise: Paise; fullyRefundedAfter: boolean;
}

/** Prior posted refunds for an order, plus legacy full-refund compatibility. */
export function reversedRefundIds(pos: PosState): Set<string> {
  return new Set((pos.refundReversals ?? [])
    .filter((r) => r.mode !== "document_only").map((r) => r.refundId));
}
export function priorRefundsFor(pos: PosState, orderId: string): PosRefund[] {
  const reversed = reversedRefundIds(pos);
  return (pos.refunds ?? []).filter(
    (r) => r.orderId === orderId && r.status === "posted" && !reversed.has(r.id));
}

export function remainingRefundable(pos: PosState, order: PosOrder) {
  const priors = priorRefundsFor(pos, order.id);
  const legacyFull = order.status === "refunded" && priors.length === 0;
  const perItem = order.items.map((item) => {
    const key = refundItemKey(item.id, item.productId);
    const refundedQty = legacyFull ? item.quantity : priors.reduce((s, r) =>
      s + r.items.filter((i) => refundItemKey(i.orderItemId, i.productId) === key)
        .reduce((a, i) => a + i.quantity, 0), 0);
    const refundedPaise = legacyFull ? item.lineTotalPaise : priors.reduce((s, r) =>
      s + r.items.filter((i) => refundItemKey(i.orderItemId, i.productId) === key)
        .reduce((a, i) => a + i.totalPaise, 0), 0);
    return { item, refundedQuantity: refundedQty,
      remainingQuantity: item.quantity - refundedQty,
      refundedPaise, remainingPaise: item.lineTotalPaise - refundedPaise };
  });
  const refundedPaise = legacyFull ? order.totalPaise
    : priors.reduce((s, r) => s + r.totalPaise, 0);
  return { perItem, refundedPaise, remainingPaise: order.totalPaise - refundedPaise,
    refundCount: priors.length, legacyFull };
}

export function computePartialRefund(
  order: PosOrder, priorRefunds: PosRefund[], selections: RefundSelection[],
): RefundCalc {
  if (!selections.length) throw new Error("Select at least one item to refund");
  const priors = priorRefunds.filter((r) => r.orderId === order.id && r.status === "posted");
  const legacyFull = order.status === "refunded" && priors.length === 0;
  if (legacyFull) throw new Error("Order already refunded");
  // Aggregate duplicate selections for the same line (ORB-002 parity).
  const agg = new Map<string, { sel: RefundSelection; quantity: number; restockQuantity: number }>();
  for (const sel of selections) {
    if (!Number.isSafeInteger(sel.quantity) || sel.quantity <= 0) {
      throw new Error("Refund quantity must be a positive integer");
    }
    const item = order.items.find((i) =>
      (sel.orderItemId && i.id === sel.orderItemId) ||
      (!sel.orderItemId && sel.productId && i.productId === sel.productId));
    if (!item) throw new Error("Refund item does not belong to this order");
    const restockQty = sel.restockQuantity ?? (sel.restock ? sel.quantity : 0);
    if (!Number.isSafeInteger(restockQty) || restockQty < 0 || restockQty > sel.quantity) {
      throw new Error("Restocked quantity must be between 0 and the refunded quantity");
    }
    const condition: RefundCondition = sel.condition ?? (restockQty > 0 ? "resellable" : "not_returned");
    if (!["resellable", "damaged", "consumed", "not_returned"].includes(condition)) {
      throw new Error("Invalid return condition");
    }
    if (restockQty > 0 && condition !== "resellable") {
      throw new Error("Only resellable returns can be restocked");
    }
    // Stage B closure (SQL parity): prepared recipe items cannot be
    // restocked — ingredients cannot be un-made. Refund with
    // restockQuantity 0; the original COGS snapshot is preserved.
    if (restockQty > 0 && item.costingMode === "recipe") {
      throw new Error(
        `Prepared (recipe) items cannot be restocked into inventory (${item.productName}) `
        + "— refund without restock; COGS is preserved");
    }
    const key = refundItemKey(item.id, item.productId);
    const existing = agg.get(key);
    if (existing) {
      existing.quantity += sel.quantity;
      existing.restockQuantity += restockQty;
      if (existing.restockQuantity > existing.quantity) {
        throw new Error("Restocked quantity exceeds refunded quantity");
      }
      // Mixed conditions: resellable wins only for the restocked portion;
      // record the non-restocked condition if any unit is not restocked.
      if (existing.restockQuantity < existing.quantity && condition !== "resellable") {
        existing.sel = { ...existing.sel, condition };
      }
    } else {
      agg.set(key, { sel: { ...sel, condition }, quantity: sel.quantity, restockQuantity: restockQty });
    }
  }
  const lines: RefundLineCalc[] = [];
  for (const { sel, quantity, restockQuantity } of agg.values()) {
    const item = order.items.find((i) =>
      (sel.orderItemId && i.id === sel.orderItemId) ||
      (!sel.orderItemId && sel.productId && i.productId === sel.productId))!;
    const key = refundItemKey(item.id, item.productId);
    const priorItems = priors.flatMap((r) => r.items)
      .filter((i) => refundItemKey(i.orderItemId, i.productId) === key);
    const priorQty = priorItems.reduce((s, i) => s + i.quantity, 0);
    const remainingQty = item.quantity - priorQty;
    if (quantity > remainingQty) {
      throw new Error(`Cannot refund ${quantity} × ${item.productName}: only ${remainingQty} refundable`);
    }
    const cumQty = priorQty + quantity;
    const priorSub = priorItems.reduce((s, i) => s + i.subtotalPaise, 0);
    const priorDisc = priorItems.reduce((s, i) => s + i.discountPaise, 0);
    const priorTax = priorItems.reduce((s, i) => s + i.taxPaise, 0);
    const subtotalPaise = cumulativeComponent(item.lineSubtotalPaise, cumQty, item.quantity) - priorSub;
    const discountPaise = cumulativeComponent(item.discountAllocatedPaise, cumQty, item.quantity) - priorDisc;
    const taxPaise = cumulativeComponent(item.taxPaise, cumQty, item.quantity) - priorTax;
    // Total from cumulative line total (exact for inclusive lines, where
    // subtotal - discount already contains tax; also avoids 1p drift).
    const priorTotal = priorItems.reduce((s2, i) => s2 + i.totalPaise, 0);
    const totalPaise = cumulativeComponent(item.lineTotalPaise, cumQty, item.quantity) - priorTotal;
    if (subtotalPaise < 0 || discountPaise < 0 || taxPaise < 0 || totalPaise < 0) {
      throw new Error("Refund allocation would be negative — data integrity error");
    }
    lines.push({ item, quantity, restockedQuantity: restockQuantity,
      condition: sel.condition ?? "not_returned",
      subtotalPaise, discountPaise, taxPaise, totalPaise,
      remainingQuantityAfter: remainingQty - quantity });
  }
  const subtotalPaise = add(...lines.map((l) => l.subtotalPaise));
  const discountPaise = add(...lines.map((l) => l.discountPaise));
  const taxPaise = add(...lines.map((l) => l.taxPaise));
  const totalPaise = add(...lines.map((l) => l.totalPaise));
  const previouslyRefundedPaise = priors.reduce((s, r) => s + r.totalPaise, 0);
  const remainingAfterPaise = order.totalPaise - previouslyRefundedPaise - totalPaise;
  if (remainingAfterPaise < 0) throw new Error("Refund exceeds the remaining refundable amount");
  const fullyRefundedAfter = order.items.every((item) => {
    const key = refundItemKey(item.id, item.productId);
    const line = lines.find((l) => refundItemKey(l.item.id, l.item.productId) === key);
    if (line) return line.remainingQuantityAfter === 0;
    const priorQty = priors.flatMap((r) => r.items)
      .filter((i) => refundItemKey(i.orderItemId, i.productId) === key)
      .reduce((s, i) => s + i.quantity, 0);
    return priorQty === item.quantity;
  });
  if (fullyRefundedAfter && remainingAfterPaise !== 0) {
    throw new Error("Final refund does not reconcile to the invoice total — data integrity error");
  }
  return { lines, subtotalPaise, discountPaise, taxPaise, totalPaise,
    previouslyRefundedPaise, remainingAfterPaise, fullyRefundedAfter };
}

export interface PartialRefundInput {
  orderId: string; selections: RefundSelection[]; reason: string;
  actorId: string; role: Role; businessDate: string; ledgerAccountId: string;
  settlementMethod?: "cash" | "upi" | "card" | "bank"; idempotencyKey: string;
}

/**
 * Atomic partial/full refund: refund header + items + credit note + ledger
 * sale_refund entry (refund date) + optional restock + audit, or nothing.
 * Default NO restock (Directive 006 §7); restock only resellable-confirmed
 * units. Original invoice snapshot is never modified. Idempotent by key:
 * exact replay returns the existing refund (Test D), same key with a
 * different payload is rejected (Test E). SQL parity: pos_refund_partial.
 */
export function refundPartial(
  pos: PosState, ledger: LedgerState, input: PartialRefundInput,
): { pos: PosState; ledger: LedgerState; refund: PosRefund; creditNote: CreditNote; duplicate: boolean } {
  if (input.role === "cashier") throw new Error("Cashiers cannot refund — owner/admin/manager only");
  if (!input.reason.trim()) throw new Error("Refund reason is required");
  if (!input.idempotencyKey?.trim()) throw new Error("Idempotency key is required");
  assertValidDate(input.businessDate, "refund date");
  const order = pos.orders.find((o) => o.id === input.orderId);
  if (!order) throw new Error("Order not found");
  const fingerprint = payloadFingerprint("pos_refund_partial", {
    orderId: input.orderId, reason: input.reason.trim(), actorId: input.actorId,
    businessDate: input.businessDate, ledgerAccountId: input.ledgerAccountId,
    settlementMethod: input.settlementMethod ?? null,
    selections: [...input.selections]
      .map((s) => ({ orderItemId: s.orderItemId ?? null, productId: s.productId ?? null,
        quantity: s.quantity, restockQuantity: s.restockQuantity ?? (s.restock ? s.quantity : 0),
        condition: s.condition ?? null }))
      .sort((a, b) => `${a.orderItemId}|${a.productId}`.localeCompare(`${b.orderItemId}|${b.productId}`)),
  });
  const existing = (pos.refunds ?? []).find(
    (r) => r.workspaceId === order.workspaceId && r.idempotencyKey === input.idempotencyKey);
  if (existing) {
    if (existing.payloadHash !== fingerprint) {
      throw new Error("Idempotency key reused with a different payload");
    }
    const cn = (pos.creditNotes ?? []).find((c) => c.id === existing.creditNoteId);
    if (!cn) throw new Error("Duplicate refund without credit note — data integrity error");
    return { pos, ledger, refund: existing, creditNote: cn, duplicate: true };
  }
  assertWorkspaceWritable(ledger, order.workspaceId);
  if (order.status === "refunded") throw new Error("Order already refunded");
  if (input.businessDate < order.businessDate) throw new Error("Refund date cannot be before the sale date");
  const settle = ledger.accounts.find((a) => a.id === input.ledgerAccountId && a.workspaceId === order.workspaceId);
  if (!settle || settle.archivedAt || settle.kind !== "asset") {
    throw new Error("Refund account must be an active asset account in the order workspace");
  }
  const calc = computePartialRefund(order, priorRefundsFor(pos, order.id), input.selections);
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const o = nextPos.orders.find((x) => x.id === input.orderId)!;
  const inv = nextPos.invoices.find((i) => i.orderId === o.id);
  const pay = nextPos.payments.find((p) => p.orderId === o.id);
  const settlementMethod = input.settlementMethod ?? pay?.method ?? "cash";
  const seq = nextPos.nextCreditNoteSeq ?? ((nextPos.creditNotes ?? []).length + 1);
  const creditNoteNumber = `CN-${String(seq).padStart(6, "0")}`;
  nextPos.nextCreditNoteSeq = seq + 1;
  const refundId = uid("ref");
  const creditNoteId = uid("cn");
  const items: PosRefundItem[] = calc.lines.map((l) => ({
    id: uid("refitem"), refundId, orderItemId: l.item.id ?? null,
    productId: l.item.productId, productName: l.item.productName,
    quantity: l.quantity, restockedQuantity: l.restockedQuantity,
    condition: l.condition, unitPricePaise: l.item.unitPricePaise,
    subtotalPaise: l.subtotalPaise, discountPaise: l.discountPaise,
    taxBps: l.item.taxBps, taxPaise: l.taxPaise, totalPaise: l.totalPaise,
    inventoryAdjustmentId: null,
  }));
  // Restock only confirmed resellable units; record inventory movement.
  // Stage B COGS rules: direct-costed resellable returns restore quantity,
  // a cumulative-exact share of the original snapshot known COGS, and the
  // matching cumulative-exact share of its uncosted-pool quantity, via a
  // refund_restock movement (cumulative restored never exceeds the
  // original consumption). Recipe restock is rejected earlier
  // (computePartialRefund, SQL parity) — COGS is preserved. Untracked:
  // nothing.
  nextPos.inventoryAdjustments = nextPos.inventoryAdjustments ?? [];
  const priorEffective = priorRefundsFor(pos, order.id);
  for (const [idx, ri] of items.entries()) {
    ri.cogsRestoredPaise = 0; ri.uncostedRestoredQtyMilli = 0; ri.stockMovementId = null;
    if (ri.restockedQuantity <= 0) continue;
    const snapshot = calc.lines[idx].item;
    if (snapshot.costingMode === "direct" && snapshot.consumptionLines?.length) {
      const line = snapshot.consumptionLines[0];
      const invItem = (nextPos.inventoryItems ?? []).find((x) => x.id === line.itemId);
      if (!invItem) throw new Error(`Inventory item for ${ri.productName} not found — cannot restock`);
      const key = refundItemKey(snapshot.id, snapshot.productId);
      const priorItems = priorEffective.flatMap((r) => r.items)
        .filter((i) => refundItemKey(i.orderItemId, i.productId) === key);
      const priorRestocked = priorItems.reduce((sum, i) => sum + i.restockedQuantity, 0);
      const priorRestored = priorItems.reduce((sum, i) => sum + (i.cogsRestoredPaise ?? 0), 0);
      const cumRestocked = Math.min(snapshot.quantity, priorRestocked + ri.restockedQuantity);
      const restoredValue = cumulativeSharePaise(snapshot.cogsPaise ?? 0, cumRestocked, snapshot.quantity)
        - priorRestored;
      if (restoredValue < 0) throw new Error("Refund COGS restore would be negative — data integrity error");
      const snapshotUncosted = snapshot.uncostedQtyMilli
        ?? (snapshot.uncosted ? snapshot.quantity * 1000 : 0);
      const priorUncostedRestored = priorItems
        .reduce((sum, i) => sum + (i.uncostedRestoredQtyMilli ?? 0), 0);
      const restoredUncosted = cumulativeSharePaise(snapshotUncosted, cumRestocked, snapshot.quantity)
        - priorUncostedRestored;
      if (restoredUncosted < 0) throw new Error("Refund uncosted restore would be negative — data integrity error");
      const movement = postStockMovement(nextPos, invItem, {
        type: "refund_restock", qtyMilli: ri.restockedQuantity * 1000, valuePaise: restoredValue,
        uncostedQtyMilli: restoredUncosted,
        businessDate: input.businessDate,
        reason: `Refund ${creditNoteNumber} restock (resellable): ${input.reason.trim()}`,
        actorId: input.actorId, sourceType: "pos_refund", sourceId: refundId,
        reversalOfId: null,
        idempotencyKey: `${input.idempotencyKey}:restock:${ri.productId}`,
      });
      ri.cogsRestoredPaise = restoredValue;
      ri.uncostedRestoredQtyMilli = movement.uncostedQtyMilli ?? restoredUncosted;
      ri.stockMovementId = movement.id;
      continue;
    }
    // Recipe restock never reaches here (rejected in computePartialRefund).
    if (snapshot.costingMode === "untracked") continue;
    const p = nextPos.products.find((x) => x.id === ri.productId);
    if (p && p.stockQty !== null) {
      p.stockQty += ri.restockedQuantity;
      const adj: InventoryAdjustment = {
        id: uid("adj"), workspaceId: o.workspaceId, productId: ri.productId,
        deltaQty: ri.restockedQuantity, resultingQty: p.stockQty,
        reason: `Refund ${creditNoteNumber} restock (resellable): ${input.reason.trim()}`,
        actorId: input.actorId,
        idempotencyKey: `${input.idempotencyKey}:restock:${ri.productId}`,
        createdAt: new Date().toISOString(),
      };
      nextPos.inventoryAdjustments.push(adj);
      ri.inventoryAdjustmentId = adj.id;
    }
  }
  const saleTxn = nextLedger.transactions.find((t) => t.idempotencyKey === `sale:${o.idempotencyKey}`);
  const txn: Transaction = {
    id: uid("txn"), workspaceId: o.workspaceId, type: "sale_refund", categoryId: null,
    occurredOn: input.businessDate,
    description: `Refund ${creditNoteNumber} for ${inv?.invoiceNumber ?? o.id}`,
    notes: input.reason.trim(), status: "posted", reversalOfId: null,
    refundOfId: saleTxn?.id ?? null, transferGroupId: null,
    idempotencyKey: `refund:${refundId}`, createdBy: input.actorId,
    createdAt: new Date().toISOString(),
  };
  nextLedger.transactions.push(txn);
  if (calc.totalPaise !== 0) {
    nextLedger.entries.push({ id: uid("ent"), transactionId: txn.id,
      accountId: input.ledgerAccountId, amountPaise: -calc.totalPaise });
  }
  const refund: PosRefund = {
    id: refundId, workspaceId: o.workspaceId, orderId: o.id,
    invoiceNumber: inv?.invoiceNumber ?? null, creditNoteId, creditNoteNumber,
    businessDate: input.businessDate, reason: input.reason.trim(),
    authorizedBy: input.actorId, settlementMethod,
    settlementAccountId: input.ledgerAccountId,
    subtotalPaise: calc.subtotalPaise, discountPaise: calc.discountPaise,
    taxPaise: calc.taxPaise, totalPaise: calc.totalPaise,
    remainingAfterPaise: calc.remainingAfterPaise,
    ledgerTransactionId: txn.id, idempotencyKey: input.idempotencyKey,
    payloadHash: fingerprint, status: "posted",
    createdAt: new Date().toISOString(), items,
  };
  const creditNote: CreditNote = {
    id: creditNoteId, workspaceId: o.workspaceId, refundId, orderId: o.id,
    creditNoteNumber, series: "CN", periodKey: "", sequenceValue: seq,
    issuedAt: new Date().toISOString(), status: "issued",
    snapshot: {
      businessName: nextPos.profile.name, address: nextPos.profile.address,
      phone: nextPos.profile.phone, email: nextPos.profile.email,
      taxId: nextPos.profile.taxId, invoiceNumber: inv?.invoiceNumber ?? null,
      refundDate: input.businessDate, reason: input.reason.trim(),
      settlementMethod, authorizedBy: input.actorId, items,
      subtotalPaise: calc.subtotalPaise, discountPaise: calc.discountPaise,
      taxPaise: calc.taxPaise, totalPaise: calc.totalPaise,
    },
  };
  nextPos.refunds = [...(nextPos.refunds ?? []), refund];
  nextPos.creditNotes = [...(nextPos.creditNotes ?? []), creditNote];
  o.refundedPaise = calc.previouslyRefundedPaise + calc.totalPaise;
  o.refundedDiscountPaise = (o.refundedDiscountPaise ?? 0) + calc.discountPaise;
  o.refundedTaxPaise = (o.refundedTaxPaise ?? 0) + calc.taxPaise;
  o.refundReason = input.reason.trim();
  o.refundBusinessDate = input.businessDate;
  o.status = calc.fullyRefundedAfter ? "refunded" : "partially_refunded";
  if (inv) inv.status = calc.fullyRefundedAfter ? "credited" : "partially_credited";
  if (pay) pay.status = calc.fullyRefundedAfter ? "refunded" : "partially_refunded";
  nextLedger.audit.push({
    id: uid("aud"), workspaceId: o.workspaceId, actorId: input.actorId,
    action: "pos.refund_partial", entityType: "pos_refund", entityId: refundId,
    detail: `${creditNoteNumber} ${inv?.invoiceNumber ?? o.id} ${calc.totalPaise} paise: ${input.reason.trim()}`,
    createdAt: new Date().toISOString(),
  });
  return { pos: nextPos, ledger: nextLedger, refund, creditNote, duplicate: false };
}

/**
 * Full-order refund (compatibility wrapper): refunds every remaining unit.
 * Directive 006 §7: NO restock by default even for full refunds — pass
 * restock:true only when every returned unit is confirmed resellable.
 */
export function refundOrder(
  pos: PosState, ledger: LedgerState,
  input: { orderId: string; reason: string; actorId: string; role: Role; businessDate: string;
    ledgerAccountId: string; restock?: boolean;
    settlementMethod?: "cash" | "upi" | "card" | "bank"; idempotencyKey?: string },
): { pos: PosState; ledger: LedgerState; refund: PosRefund; creditNote: CreditNote; duplicate: boolean } {
  const order = pos.orders.find((o) => o.id === input.orderId);
  if (!order) throw new Error("Order not found");
  const { perItem } = remainingRefundable(pos, order);
  const selections: RefundSelection[] = perItem
    .filter((x) => x.remainingQuantity > 0)
    .map((x) => ({ orderItemId: x.item.id, productId: x.item.productId,
      quantity: x.remainingQuantity,
      restockQuantity: input.restock ? x.remainingQuantity : 0,
      condition: input.restock ? "resellable" as const : "not_returned" as const }));
  if (!selections.length) throw new Error("Order already refunded");
  return refundPartial(pos, ledger, { ...input, selections,
    idempotencyKey: input.idempotencyKey ?? `refund-full:${input.orderId}:${order.refundedPaise ?? 0}` });
}

/**
 * Daily sales with period integrity (ORB-007 + Directive 006): gross sales
 * stay on the sale date; each refund (full or partial) is negative on its
 * refund date, by its settlement method, with its own tax/discount portion.
 * Legacy full refunds without refund records count once from the order row.
 * netPaise reconciles with ledger sale/sale_refund entries for the day.
 */
export function dailySales(pos: PosState, workspaceId: string, date: string) {
  const sold = pos.orders.filter((o) => o.workspaceId === workspaceId && o.businessDate === date);
  const reversedIds = reversedRefundIds(pos);
  const refundEvents = (pos.refunds ?? []).filter(
    (r) => r.workspaceId === workspaceId && r.businessDate === date && r.status === "posted" && !reversedIds.has(r.id));
  const ordersWithRefunds = new Set((pos.refunds ?? []).map((r) => r.orderId));
  const legacyRefunded = pos.orders.filter(
    (o) => o.workspaceId === workspaceId && o.status === "refunded"
      && o.refundBusinessDate === date && !ordersWithRefunds.has(o.id));
  const byMethod = { cash: 0, upi: 0, card: 0, bank: 0 } as Record<string, Paise>;
  for (const o of sold) {
    const pay = pos.payments.find((p) => p.orderId === o.id);
    if (pay) byMethod[pay.method] += pay.amountPaise;
  }
  for (const r of refundEvents) byMethod[r.settlementMethod] -= r.totalPaise;
  for (const o of legacyRefunded) {
    const pay = pos.payments.find((p) => p.orderId === o.id);
    if (pay) byMethod[pay.method] -= o.refundedPaise ?? o.totalPaise;
  }
  const grossPaise = add(...sold.map((o) => assertPaise(o.totalPaise, "order total")));
  const refundsPaise = add(
    ...refundEvents.map((r) => assertPaise(r.totalPaise, "refund total")),
    ...legacyRefunded.map((o) => assertPaise(o.refundedPaise ?? o.totalPaise, "refunded amount")));
  return {
    orderCount: sold.length,
    refundCount: refundEvents.length + legacyRefunded.length,
    grossPaise,
    refundsPaise,
    netPaise: grossPaise - refundsPaise,
    taxPaise: sold.reduce((s, o) => s + o.taxPaise, 0)
      - refundEvents.reduce((s, r) => s + r.taxPaise, 0)
      - legacyRefunded.reduce((s, o) => s + o.taxPaise, 0),
    discountPaise: sold.reduce((s, o) => s + o.discountPaise, 0)
      - refundEvents.reduce((s, r) => s + r.discountPaise, 0)
      - legacyRefunded.reduce((s, o) => s + o.discountPaise, 0),
    byMethod,
  };
}

/** Period sales/refund report (daily/monthly/custom): sums dailySales. */
export function posSalesReport(pos: PosState, workspaceId: string, fromDate: string, toDate: string) {
  assertValidDate(fromDate, "report from date"); assertValidDate(toDate, "report to date");
  if (fromDate > toDate) throw new Error("Report from date is after to date");
  const dates = new Set<string>();
  for (const o of pos.orders) {
    if (o.workspaceId === workspaceId && o.businessDate >= fromDate && o.businessDate <= toDate) dates.add(o.businessDate);
    if (o.workspaceId === workspaceId && o.refundBusinessDate
      && o.refundBusinessDate >= fromDate && o.refundBusinessDate <= toDate) dates.add(o.refundBusinessDate);
  }
  for (const r of pos.refunds ?? []) {
    if (r.workspaceId === workspaceId && r.businessDate >= fromDate && r.businessDate <= toDate) dates.add(r.businessDate);
  }
  const byMethod = { cash: 0, upi: 0, card: 0, bank: 0 } as Record<string, Paise>;
  let orderCount = 0, refundCount = 0, grossPaise = 0, refundsPaise = 0, taxPaise = 0, discountPaise = 0;
  for (const d of [...dates].sort()) {
    const s = dailySales(pos, workspaceId, d);
    orderCount += s.orderCount; refundCount += s.refundCount;
    grossPaise += s.grossPaise; refundsPaise += s.refundsPaise;
    taxPaise += s.taxPaise; discountPaise += s.discountPaise;
    for (const k of Object.keys(byMethod)) byMethod[k] += s.byMethod[k] ?? 0;
  }
  return { fromDate, toDate, orderCount, refundCount, grossPaise, refundsPaise,
    netPaise: grossPaise - refundsPaise, taxPaise, discountPaise, byMethod };
}

export interface RefundReportEntry {
  id: string; orderId: string; creditNoteNumber: string | null;
  invoiceNumber: string | null; businessDate: string; reason: string;
  settlementMethod: string; authorizedBy: string;
  subtotalPaise: Paise; discountPaise: Paise; taxPaise: Paise; totalPaise: Paise;
  items: { productName: string; quantity: number }[]; legacy: boolean;
}

/**
 * Refund report rows for a period: posted refund records PLUS legacy
 * full refunds (pre-Directive-006 orders with no refund record), matching
 * posSalesReport/dailySales refundCount and refundsPaise exactly. Listing
 * only pos_refunds understated the list vs the headline count/amount.
 */
export function refundReportEntries(
  pos: PosState, workspaceId: string, fromDate: string, toDate: string,
): RefundReportEntry[] {
  assertValidDate(fromDate, "report from date"); assertValidDate(toDate, "report to date");
  const invoiceOf = (orderId: string) =>
    pos.invoices.find((i) => i.orderId === orderId)?.invoiceNumber ?? null;
  const reversedIds = reversedRefundIds(pos);
  const entries: RefundReportEntry[] = (pos.refunds ?? [])
    .filter((r) => r.workspaceId === workspaceId && r.status === "posted" && !reversedIds.has(r.id)
      && r.businessDate >= fromDate && r.businessDate <= toDate)
    .map((r) => ({
      id: r.id, orderId: r.orderId, creditNoteNumber: r.creditNoteNumber,
      invoiceNumber: r.invoiceNumber ?? invoiceOf(r.orderId),
      businessDate: r.businessDate, reason: r.reason,
      settlementMethod: r.settlementMethod, authorizedBy: r.authorizedBy,
      subtotalPaise: r.subtotalPaise, discountPaise: r.discountPaise,
      taxPaise: r.taxPaise, totalPaise: r.totalPaise,
      items: r.items.map((i) => ({ productName: i.productName, quantity: i.quantity })),
      legacy: false,
    }));
  const ordersWithRefunds = new Set((pos.refunds ?? []).map((r) => r.orderId));
  for (const o of pos.orders) {
    if (o.workspaceId !== workspaceId || o.status !== "refunded" || ordersWithRefunds.has(o.id)
      || !o.refundBusinessDate || o.refundBusinessDate < fromDate || o.refundBusinessDate > toDate) continue;
    const pay = pos.payments.find((p) => p.orderId === o.id);
    entries.push({
      id: `legacy:${o.id}`, orderId: o.id, creditNoteNumber: null,
      invoiceNumber: invoiceOf(o.id), businessDate: o.refundBusinessDate,
      reason: o.refundReason ?? "", settlementMethod: pay?.method ?? "cash",
      authorizedBy: "", subtotalPaise: o.subtotalPaise,
      discountPaise: o.discountPaise, taxPaise: o.taxPaise,
      totalPaise: o.refundedPaise ?? o.totalPaise,
      items: o.items.map((i) => ({ productName: i.productName, quantity: i.quantity })),
      legacy: true,
    });
  }
  return entries.sort((a, b) =>
    b.businessDate.localeCompare(a.businessDate) || b.id.localeCompare(a.id));
}

/** Tax summary by rate: sale tax on sale date minus refund tax on refund date. */
export function posTaxSummary(pos: PosState, workspaceId: string, fromDate: string, toDate: string) {
  const byRate = new Map<number, { taxBps: number; grossTaxPaise: Paise; refundTaxPaise: Paise; netTaxPaise: Paise }>();
  const row = (bps: number) => {
    let r = byRate.get(bps);
    if (!r) { r = { taxBps: bps, grossTaxPaise: 0, refundTaxPaise: 0, netTaxPaise: 0 }; byRate.set(bps, r); }
    return r;
  };
  for (const o of pos.orders) {
    if (o.workspaceId !== workspaceId || o.businessDate < fromDate || o.businessDate > toDate) continue;
    for (const i of o.items) row(i.taxBps).grossTaxPaise += i.taxPaise;
  }
  const ordersWithRefunds = new Set((pos.refunds ?? []).map((r) => r.orderId));
  const reversedTaxIds = reversedRefundIds(pos);
  for (const r of pos.refunds ?? []) {
    if (r.workspaceId !== workspaceId || reversedTaxIds.has(r.id) || r.businessDate < fromDate || r.businessDate > toDate) continue;
    for (const i of r.items) row(i.taxBps).refundTaxPaise += i.taxPaise;
  }
  for (const o of pos.orders) {
    if (o.workspaceId !== workspaceId || o.status !== "refunded" || ordersWithRefunds.has(o.id)
      || !o.refundBusinessDate || o.refundBusinessDate < fromDate || o.refundBusinessDate > toDate) continue;
    for (const i of o.items) row(i.taxBps).refundTaxPaise += i.taxPaise;
  }
  for (const r of byRate.values()) r.netTaxPaise = r.grossTaxPaise - r.refundTaxPaise;
  return [...byRate.values()].sort((a, b) => a.taxBps - b.taxBps);
}

// ---------- Orbis One: owner transfers ----------
export interface OwnerTransferGroup {
  id: string; kind: "draw" | "contribution";
  classification: "drawings" | "capital_introduced";
  actorId: string; businessWorkspaceId: string; personalWorkspaceId: string;
  businessAccountId: string; personalAccountId: string;
  amountPaise: Paise; occurredOn: string; status: "posted" | "reversed";
  reversalOfGroupId: string | null; idempotencyKey: string; createdAt: string;
  /** Set on a reversal group: why the original group was reversed. */
  reversalReason?: string;
}

/**
 * Atomic owner draw/contribution: group + two workspace-scoped headers + two
 * entries in one state transition (one RPC in Supabase mode). Owner-only is
 * enforced by caller role checks + RLS; here we validate accounts/workspaces.
 * Draw: business −, personal +. Contribution: personal −, business +.
 * Neither side is income/expense — consolidated external flows eliminate them.
 */
export function postOwnerTransfer(
  ledger: LedgerState, groups: OwnerTransferGroup[],
  input: { kind: "draw" | "contribution"; businessWorkspaceId: string; personalWorkspaceId: string; businessAccountId: string; personalAccountId: string; amountPaise: Paise; occurredOn: string; actorId: string; idempotencyKey: string; actorRole?: Role },
): { ledger: LedgerState; groups: OwnerTransferGroup[]; group: OwnerTransferGroup; duplicate: boolean } {
  // Decision 04: owner-only, checked before idempotent replay so a staff
  // actor cannot replay (or probe) an owner's key.
  if (input.actorRole && input.actorRole !== "owner") {
    throw new Error("Owner transfers are owner-only");
  }
  const fingerprint = payloadFingerprint("owner_transfer", { ...input, idempotencyKey: undefined });
  const dup = groups.find((g) => g.actorId === input.actorId && g.idempotencyKey === input.idempotencyKey);
  if (dup) {
    const same = !dup.reversalOfGroupId && dup.kind === input.kind && dup.businessWorkspaceId === input.businessWorkspaceId
      && dup.personalWorkspaceId === input.personalWorkspaceId
      && dup.businessAccountId === input.businessAccountId
      && dup.personalAccountId === input.personalAccountId
      && dup.amountPaise === input.amountPaise && dup.occurredOn === input.occurredOn;
    if (!same) throw new Error("Idempotency key reused with a different payload");
    return { ledger, groups, group: dup, duplicate: true };
  }
  void fingerprint;
  assertWorkspaceWritable(ledger, input.businessWorkspaceId);
  assertWorkspaceWritable(ledger, input.personalWorkspaceId);
  assertValidDate(input.occurredOn);
  if (input.businessWorkspaceId === input.personalWorkspaceId) {
    throw new Error("Business and personal workspaces must differ");
  }
  assertPaise(input.amountPaise);
  if (input.amountPaise <= 0) throw new Error("Amount must be greater than zero");
  const bizAcc = ledger.accounts.find((a) => a.id === input.businessAccountId && a.workspaceId === input.businessWorkspaceId);
  const perAcc = ledger.accounts.find((a) => a.id === input.personalAccountId && a.workspaceId === input.personalWorkspaceId);
  if (!bizAcc || !perAcc) throw new Error("Account does not belong to the stated workspace");
  if (bizAcc.archivedAt || perAcc.archivedAt) throw new Error("Owner transfer accounts must be active");
  if (!isEligibleOwnerTransferAccount(ledger, input.businessWorkspaceId, bizAcc)
      || !isEligibleOwnerTransferAccount(ledger, input.personalWorkspaceId, perAcc)) {
    throw new Error("Owner transfer accounts must be active cash, bank, wallet, or savings accounts (not receivable, loan, credit card, managed debt, Financial Intelligence counterparty, or unresolved accounts)");
  }
  const next: LedgerState = JSON.parse(JSON.stringify(ledger));
  const group: OwnerTransferGroup = {
    id: uid("otg"), kind: input.kind,
    classification: input.kind === "draw" ? "drawings" : "capital_introduced",
    actorId: input.actorId, businessWorkspaceId: input.businessWorkspaceId,
    personalWorkspaceId: input.personalWorkspaceId,
    businessAccountId: input.businessAccountId, personalAccountId: input.personalAccountId,
    amountPaise: input.amountPaise, occurredOn: input.occurredOn, status: "posted",
    reversalOfGroupId: null, idempotencyKey: input.idempotencyKey, createdAt: new Date().toISOString(),
  };
  const bizSign = input.kind === "draw" ? -input.amountPaise : input.amountPaise;
  const mk = (workspaceId: string, type: Transaction["type"], accountId: string, amount: Paise, desc: string): Transaction => {
    const txn: Transaction = {
      id: uid("txn"), workspaceId, type, categoryId: null, occurredOn: input.occurredOn,
      description: desc, notes: "Owner transfer — recorded movement, not a bank transfer. Not income/expense.",
      status: "posted", reversalOfId: null, refundOfId: null, transferGroupId: group.id,
      idempotencyKey: `${input.idempotencyKey}:${workspaceId}`, createdBy: input.actorId,
      createdAt: new Date().toISOString(),
    };
    next.transactions.push(txn);
    next.entries.push({ id: uid("ent"), transactionId: txn.id, accountId, amountPaise: amount });
    return txn;
  };
  mk(input.businessWorkspaceId, input.kind === "draw" ? "owner_draw_out" : "owner_contribution_in",
    input.businessAccountId, bizSign, input.kind === "draw" ? "Owner draw (drawings)" : "Owner contribution (capital introduced)");
  mk(input.personalWorkspaceId, input.kind === "draw" ? "owner_draw_in" : "owner_contribution_out",
    input.personalAccountId, -bizSign, input.kind === "draw" ? "Owner draw received" : "Owner contribution paid");
  next.audit.push({
    id: uid("aud"), workspaceId: input.businessWorkspaceId, actorId: input.actorId,
    action: `owner_transfer.${input.kind}`, entityType: "owner_transfer_group",
    entityId: group.id, detail: `${input.amountPaise} paise`, createdAt: new Date().toISOString(),
  });
  return { ledger: next, groups: [...groups, group], group, duplicate: false };
}


/**
 * Atomic owner-transfer reversal (Orbis One): negating reversal headers in
 * BOTH workspaces + original group/transactions marked reversed, in one
 * state transition. The reversal keeps the original kind/classification —
 * reversing a draw is not capital introduced. Owner-only, reason required,
 * idempotent by key (exact replay duplicates; a second reversal under a
 * new key, or reversing a reversal, is rejected). Accounts archived since
 * the original transfer do not block unwinding it.
 */
export function reverseOwnerTransfer(
  ledger: LedgerState, groups: OwnerTransferGroup[],
  input: { groupId: string; occurredOn: string; reason: string;
    actorId: string; actorRole: Role; idempotencyKey: string },
): { ledger: LedgerState; groups: OwnerTransferGroup[]; group: OwnerTransferGroup; duplicate: boolean } {
  if (input.actorRole !== "owner") throw new Error("Owner transfers are owner-only");
  const reason = input.reason.trim();
  if (!reason) throw new Error("Reversal reason is required");
  if (!input.idempotencyKey?.trim()) throw new Error("Idempotency key is required");
  assertValidDate(input.occurredOn, "reversal date");
  const dup = groups.find((g) => g.actorId === input.actorId && g.idempotencyKey === input.idempotencyKey);
  if (dup) {
    const same = dup.reversalOfGroupId === input.groupId
      && dup.occurredOn === input.occurredOn && dup.reversalReason === reason;
    if (!same) throw new Error("Idempotency key reused with a different payload");
    return { ledger, groups, group: dup, duplicate: true };
  }
  const original = groups.find((g) => g.id === input.groupId);
  if (!original) throw new Error("Owner transfer group not found");
  if (original.reversalOfGroupId) throw new Error("A reversal group cannot be reversed; post a new owner transfer instead");
  if (original.status === "reversed") throw new Error("Owner transfer is already reversed");
  if (input.occurredOn < original.occurredOn) throw new Error("Reversal date cannot be before the original transfer date");
  assertWorkspaceWritable(ledger, original.businessWorkspaceId);
  assertWorkspaceWritable(ledger, original.personalWorkspaceId);
  const originalTxns = ledger.transactions.filter((t) => t.transferGroupId === original.id);
  const bizTxn = originalTxns.find((t) => t.workspaceId === original.businessWorkspaceId);
  const perTxn = originalTxns.find((t) => t.workspaceId === original.personalWorkspaceId);
  if (originalTxns.length !== 2 || !bizTxn || !perTxn) {
    throw new Error("Owner transfer group does not have exactly two transaction headers — data integrity error");
  }
  for (const [accountId, ws] of [[original.businessAccountId, original.businessWorkspaceId],
      [original.personalAccountId, original.personalWorkspaceId]] as const) {
    const acc = ledger.accounts.find((a) => a.id === accountId && a.workspaceId === ws);
    if (!acc || acc.kind !== "asset") throw new Error("Owner transfer account is missing or not an asset in its workspace");
  }
  const next: LedgerState = JSON.parse(JSON.stringify(ledger));
  const group: OwnerTransferGroup = {
    ...original, id: uid("otg"), actorId: input.actorId,
    occurredOn: input.occurredOn, status: "posted",
    reversalOfGroupId: original.id, idempotencyKey: input.idempotencyKey,
    createdAt: new Date().toISOString(), reversalReason: reason,
  };
  for (const orig of [bizTxn, perTxn]) {
    const reversal: Transaction = {
      id: uid("txn"), workspaceId: orig.workspaceId, type: "reversal",
      categoryId: null, occurredOn: input.occurredOn,
      description: `Reversal: ${orig.description}`, notes: reason,
      status: "posted", reversalOfId: orig.id, refundOfId: null,
      transferGroupId: group.id,
      idempotencyKey: `${input.idempotencyKey}:${orig.workspaceId}`,
      createdBy: input.actorId, createdAt: new Date().toISOString(),
    };
    next.transactions.push(reversal);
    for (const e of ledger.entries.filter((x) => x.transactionId === orig.id)) {
      next.entries.push({ id: uid("ent"), transactionId: reversal.id, accountId: e.accountId, amountPaise: -e.amountPaise });
    }
    const stored = next.transactions.find((t) => t.id === orig.id);
    if (stored) stored.status = "reversed";
  }
  next.audit.push({
    id: uid("aud"), workspaceId: original.businessWorkspaceId, actorId: input.actorId,
    action: "owner_transfer.reverse", entityType: "owner_transfer_group",
    entityId: original.id, detail: reason, createdAt: new Date().toISOString(),
  });
  const nextGroups = groups.map((g) => g.id === original.id ? { ...g, status: "reversed" as const } : g);
  nextGroups.push(group);
  return { ledger: next, groups: nextGroups, group, duplicate: false };
}

/** Consolidated external flows for a month: owner transfers eliminated. */
export function consolidatedExternalFlows(
  ledger: LedgerState, businessWorkspaceId: string, personalWorkspaceId: string, month: string,
) {
  const business = monthlyFlows(ledger, businessWorkspaceId, month);
  const personal = monthlyFlows(ledger, personalWorkspaceId, month);
  const incomePaise = add(business.incomePaise, personal.incomePaise);
  const expensePaise = add(business.expensePaise, personal.expensePaise);
  return { business, personal, incomePaise, expensePaise, netPaise: add(incomePaise, -expensePaise) };
}

export interface ReconciliationSummary {
  workspaceId: string; openingPaise: Paise;
  externalInPaise: Paise; externalOutPaise: Paise;
  ownerNetPaise: Paise; unlinkedDebtPaise: Paise;
  closingNetWorthPaise: Paise; balanced: boolean;
}
/**
 * All-time reconciliation identity for one workspace:
 * opening + external in − external out + owner-transfer net
 * − unlinked-debt outstanding = closing net worth.
 * (Monthly flows against an all-time closing balance do not reconcile;
 * this is the all-time form, with every term derived from the ledger.)
 */
export function reconciliationSummary(ledger: LedgerState, workspaceId: string): ReconciliationSummary {
  const txnById = new Map(ledger.transactions.map((t) => [t.id, t]));
  let opening = 0, ownerNet = 0;
  for (const e of ledger.entries) {
    const t = txnById.get(e.transactionId);
    if (!t || t.workspaceId !== workspaceId) continue;
    if (t.type === "opening") opening += e.amountPaise;
    else if (t.type.startsWith("owner_")) ownerNet += e.amountPaise;
    else if (t.type === "reversal" && t.reversalOfId) {
      const orig = txnById.get(t.reversalOfId);
      if (orig?.type === "opening") opening += e.amountPaise;
      else if (orig?.type.startsWith("owner_")) ownerNet += e.amountPaise;
    }
  }
  const months = new Set(ledger.transactions
    .filter((t) => t.workspaceId === workspaceId).map((t) => monthOf(t.occurredOn)));
  let externalIn = 0, externalOut = 0;
  for (const m of months) {
    const f = monthlyFlows(ledger, workspaceId, m);
    externalIn += f.incomePaise; externalOut += f.expensePaise;
  }
  const unlinkedDebtPaise = add(...ledger.debts
    .filter((d) => d.workspaceId === workspaceId && !d.accountId)
    .map((d) => assertPaise(d.outstandingPaise, "outstanding")));
  const closingNetWorthPaise = netWorth(ledger, workspaceId);
  const expected = add(opening, externalIn, -externalOut, ownerNet, -unlinkedDebtPaise);
  return {
    workspaceId, openingPaise: opening, externalInPaise: externalIn,
    externalOutPaise: externalOut, ownerNetPaise: ownerNet,
    unlinkedDebtPaise, closingNetWorthPaise,
    balanced: expected === closingNetWorthPaise,
  };
}

/**
 * Atomic inventory adjustment (Decision 06.3): stock change + adjustment
 * record + audit in one state transition, idempotent by key, role-gated to
 * owner/admin/manager. Resulting stock can never go negative; untracked
 * products must be given an explicit resulting quantity to start tracking.
 * SQL parity: adjust_pos_inventory RPC (row lock + idempotency registry).
 */
export function adjustInventory(
  pos: PosState, ledger: LedgerState,
  input: { workspaceId: string; productId: string; deltaQty?: number; resultingQty?: number;
    reason: string; actorId: string; role: Role; idempotencyKey: string },
): { pos: PosState; ledger: LedgerState; adjustment: InventoryAdjustment; duplicate: boolean } {
  if (input.role === "cashier") throw new Error("Cashiers cannot adjust inventory — owner/admin/manager only");
  if (!input.reason.trim()) throw new Error("Inventory adjustment reason is required");
  const fingerprint = payloadFingerprint("inventory_adjustment", {
    workspaceId: input.workspaceId, productId: input.productId,
    deltaQty: input.deltaQty, resultingQty: input.resultingQty,
    reason: input.reason.trim(), actorId: input.actorId,
  });
  const existing = (pos.inventoryAdjustments ?? []).find(
    (a) => a.workspaceId === input.workspaceId && a.idempotencyKey === input.idempotencyKey);
  if (existing) {
    const same = existing.productId === input.productId
      && existing.reason === input.reason.trim() && existing.actorId === input.actorId
      && (input.resultingQty === undefined || existing.resultingQty === input.resultingQty)
      && (input.deltaQty === undefined || existing.deltaQty === input.deltaQty);
    if (!same) throw new Error("Idempotency key reused with a different payload");
    return { pos, ledger, adjustment: existing, duplicate: true };
  }
  assertWorkspaceWritable(ledger, input.workspaceId);
  const product = pos.products.find((x) => x.id === input.productId && x.workspaceId === input.workspaceId);
  if (!product || product.archivedAt) throw new Error("Product not found in this workspace");
  const hasDelta = input.deltaQty !== undefined;
  const hasResulting = input.resultingQty !== undefined;
  if (hasDelta === hasResulting) throw new Error("Provide exactly one of deltaQty or resultingQty");
  let resultingQty: number; let deltaQty: number;
  if (hasResulting) {
    if (!Number.isSafeInteger(input.resultingQty) || (input.resultingQty as number) < 0) {
      throw new Error("Resulting stock must be a non-negative integer");
    }
    resultingQty = input.resultingQty as number;
    deltaQty = resultingQty - (product.stockQty ?? 0);
  } else {
    if (!Number.isSafeInteger(input.deltaQty) || input.deltaQty === 0) {
      throw new Error("Stock delta must be a non-zero integer");
    }
    if (product.stockQty === null) {
      throw new Error("Product stock is untracked — set an explicit resulting quantity to start tracking");
    }
    deltaQty = input.deltaQty as number;
    resultingQty = product.stockQty + deltaQty;
    if (!Number.isSafeInteger(resultingQty)) throw new Error("Stock quantity exceeds safe integer range");
    if (resultingQty < 0) throw new Error(`Adjustment would make stock negative (${product.stockQty} on hand)`);
  }
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const p = nextPos.products.find((x) => x.id === input.productId)!;
  p.stockQty = resultingQty;
  const adjustment: InventoryAdjustment = {
    id: uid("adj"), workspaceId: input.workspaceId, productId: input.productId,
    deltaQty, resultingQty, reason: input.reason.trim(), actorId: input.actorId,
    idempotencyKey: input.idempotencyKey, createdAt: new Date().toISOString(),
  };
  nextPos.inventoryAdjustments = [...(nextPos.inventoryAdjustments ?? []), adjustment];
  nextLedger.idempotencyRecords = [...(nextLedger.idempotencyRecords ?? []),
    { workspaceId: input.workspaceId, key: input.idempotencyKey, operation: "inventory_adjustment", payloadHash: fingerprint, resultId: adjustment.id }];
  nextLedger.audit.push({
    id: uid("aud"), workspaceId: input.workspaceId, actorId: input.actorId,
    action: "pos.inventory_adjusted", entityType: "pos_product", entityId: input.productId,
    detail: `${product.name}: ${deltaQty >= 0 ? "+" : ""}${deltaQty} -> ${resultingQty} (${input.reason.trim()})`,
    createdAt: new Date().toISOString(),
  });
  return { pos: nextPos, ledger: nextLedger, adjustment, duplicate: false };
}

// ---------- Directive 007A: customers ----------
const cleanContact = (v: string | undefined, label: string, max: number) => {
  const t = (v ?? "").trim();
  if (t.length > max) throw new Error(`${label} is too long`);
  return t;
};
export function createCustomer(pos: PosState, ledger: LedgerState,
  input: { workspaceId: string; name: string; phone?: string; email?: string; notes?: string; actorId: string; role?: Role },
): { pos: PosState; ledger: LedgerState; customer: PosCustomer } {
  assertWorkspaceWritable(ledger, input.workspaceId);
  const name = cleanContact(input.name, "Customer name", 120);
  if (!name) throw new Error("Customer name is required");
  const phone = cleanContact(input.phone, "Phone", 32);
  // Cashier-created customers are minimised to name + phone (ORB-106).
  const email = input.role === "cashier" ? "" : cleanContact(input.email, "Email", 160);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Customer email is invalid");
  if (phone && !/^[+\d][\d\s-]{5,30}$/.test(phone)) throw new Error("Customer phone is invalid");
  const dup = (pos.customers ?? []).find((c) => c.workspaceId === input.workspaceId && !c.archivedAt
    && ((phone && c.phone === phone) || (email && c.email.toLowerCase() === email.toLowerCase())));
  if (dup) throw new Error(`Customer already exists in this workspace: ${dup.name}`);
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const now = new Date().toISOString();
  const customer: PosCustomer = { id: uid("cust"), workspaceId: input.workspaceId, name,
    phone, email, notes: input.role === "cashier" ? "" : cleanContact(input.notes, "Notes", 500),
    archivedAt: null, anonymizedAt: null, createdAt: now, updatedAt: now };
  nextPos.customers = [...(nextPos.customers ?? []), customer];
  nextLedger.audit.push({ id: uid("aud"), workspaceId: input.workspaceId, actorId: input.actorId,
    action: "pos.customer_created", entityType: "pos_customer", entityId: customer.id,
    detail: name, createdAt: now });
  return { pos: nextPos, ledger: nextLedger, customer };
}
export function searchCustomers(pos: PosState, workspaceId: string, query: string): PosCustomer[] {
  const q = query.trim().toLowerCase();
  return (pos.customers ?? []).filter((c) => c.workspaceId === workspaceId && !c.archivedAt
    && (!q || c.name.toLowerCase().includes(q) || c.phone.includes(q) || c.email.toLowerCase().includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name));
}
export function customerHistory(pos: PosState, workspaceId: string, customerId: string, role?: Role) {
  // Directive 014C: cashiers get minimum/masked lookup only — no history/totals.
  if (role === "cashier") throw new Error("Cashiers cannot view customer history or totals");
  const customer = (pos.customers ?? []).find((c) => c.id === customerId && c.workspaceId === workspaceId);
  if (!customer) throw new Error("Customer not found in this workspace");
  const orders = pos.orders.filter((o) => o.workspaceId === workspaceId && o.customerId === customerId)
    .sort((a, b) => b.businessDate.localeCompare(a.businessDate));
  const reversed = reversedRefundIds(pos);
  const refunds = (pos.refunds ?? []).filter((r) => !reversed.has(r.id)
    && orders.some((o) => o.id === r.orderId));
  return { customer, orders, refunds,
    totalSpentPaise: orders.reduce((s, o) => s + o.totalPaise, 0),
    totalRefundedPaise: refunds.reduce((s, r) => s + r.totalPaise, 0) };
}
/** Deletion = anonymize when history exists (invoices keep their snapshot);
 *  hard-remove only when the customer has no orders. Owner/admin only. */
export function deleteCustomer(pos: PosState, ledger: LedgerState,
  input: { workspaceId: string; customerId: string; actorId: string; role: Role },
): { pos: PosState; ledger: LedgerState; anonymized: boolean } {
  if (input.role !== "owner" && input.role !== "admin") {
    throw new Error("Only owner/admin can delete customer records");
  }
  assertWorkspaceWritable(ledger, input.workspaceId);
  const customer = (pos.customers ?? []).find(
    (c) => c.id === input.customerId && c.workspaceId === input.workspaceId);
  if (!customer) throw new Error("Customer not found in this workspace");
  const hasHistory = pos.orders.some((o) => o.customerId === input.customerId);
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const now = new Date().toISOString();
  if (hasHistory) {
    const c = nextPos.customers!.find((x) => x.id === input.customerId)!;
    c.name = "Deleted customer"; c.phone = ""; c.email = ""; c.notes = "";
    c.archivedAt = now; c.anonymizedAt = now; c.updatedAt = now;
  } else {
    nextPos.customers = (nextPos.customers ?? []).filter((c) => c.id !== input.customerId);
  }
  nextLedger.audit.push({ id: uid("aud"), workspaceId: input.workspaceId, actorId: input.actorId,
    action: hasHistory ? "pos.customer_anonymized" : "pos.customer_deleted",
    entityType: "pos_customer", entityId: input.customerId, detail: "", createdAt: now });
  return { pos: nextPos, ledger: nextLedger, anonymized: hasHistory };
}
export function exportCustomersCsv(pos: PosState, workspaceId: string, role?: Role): string {
  // Directive 014C: no CSV exports for cashiers.
  if (role === "cashier") throw new Error("Cashiers cannot export CSV data");
  const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
  const rows = [["name", "phone", "email", "orders", "total_spent_paise", "total_refunded_paise"]];
  for (const c of searchCustomers(pos, workspaceId, "")) {
    const h = customerHistory(pos, workspaceId, c.id);
    rows.push([c.name, c.phone, c.email, String(h.orders.length),
      String(h.totalSpentPaise), String(h.totalRefundedPaise)]);
  }
  return rows.map((r) => r.map(esc).join(",")).join("\n");
}

// ---------- Directive 007A: credit-note reversal ----------
/**
 * Controlled reversal; original refund/credit-note rows are never edited.
 * Accounting modes (documented in docs/audit/CREDIT_NOTE_SPECIFICATION.md):
 * - document_only: void the document (e.g. for reissue); NO ledger/stock
 *   movement and no inventory/COGS change, and the refund stays effective
 *   for refundable limits, so the customer cannot be refunded twice.
 * - payout_never_made: attested erroneous record — payout never left the
 *   business. Correcting ledger entry +total to the ORIGINAL settlement
 *   account restores book balance to physical cash; refund becomes
 *   non-effective (a correct refund may be issued). Restocked units that
 *   were never physically returned are removed from stock when
 *   stockPhysicallyReturned=false is attested via removeRestockedStock.
 * - repayment_received: customer actually repaid; entry +total to the
 *   stated account/method on the repayment date. Stock removed only when
 *   the customer took the goods back (removeRestockedStock attested).
 * Reversing a document alone never increases a cash balance.
 */
export function reverseCreditNote(pos: PosState, ledger: LedgerState,
  input: { refundId: string; mode: CreditNoteReversalMode; reason: string;
    actorId: string; role: Role; businessDate: string; idempotencyKey: string;
    settlementAccountId?: string; settlementMethod?: string;
    removeRestockedStock?: boolean },
): { pos: PosState; ledger: LedgerState; reversal: PosRefundReversal; duplicate: boolean } {
  if (input.role === "cashier") throw new Error("Cashiers cannot reverse credit notes — owner/admin/manager only");
  if (!input.reason.trim()) throw new Error("Reversal reason is required");
  if (!input.idempotencyKey?.trim()) throw new Error("Idempotency key is required");
  assertValidDate(input.businessDate, "reversal date");
  const refund = (pos.refunds ?? []).find((r) => r.id === input.refundId);
  if (!refund) throw new Error("Refund not found");
  const fingerprint = payloadFingerprint("pos_refund_reversal", {
    refundId: input.refundId, mode: input.mode, reason: input.reason.trim(),
    actorId: input.actorId, businessDate: input.businessDate,
    settlementAccountId: input.settlementAccountId ?? null,
    settlementMethod: input.settlementMethod ?? null,
    removeRestockedStock: !!input.removeRestockedStock,
  });
  const existing = (pos.refundReversals ?? []).find(
    (r) => r.workspaceId === refund.workspaceId && r.idempotencyKey === input.idempotencyKey);
  if (existing) {
    if (existing.payloadHash !== fingerprint) throw new Error("Idempotency key reused with a different payload");
    return { pos, ledger, reversal: existing, duplicate: true };
  }
  if ((pos.refundReversals ?? []).some((r) => r.refundId === refund.id)) {
    throw new Error("Credit note already reversed");
  }
  assertWorkspaceWritable(ledger, refund.workspaceId);
  if (input.businessDate < refund.businessDate) throw new Error("Reversal date cannot be before the refund date");
  const order = pos.orders.find((o) => o.id === refund.orderId);
  if (!order) throw new Error("Original order not found");
  let accountId: string | null = null;
  if (input.mode === "payout_never_made") accountId = refund.settlementAccountId;
  if (input.mode === "repayment_received") {
    if (!input.settlementAccountId) throw new Error("Repayment account is required");
    accountId = input.settlementAccountId;
  }
  if (accountId) {
    const acc = ledger.accounts.find((a) => a.id === accountId && a.workspaceId === refund.workspaceId);
    if (!acc || acc.archivedAt || acc.kind !== "asset") {
      throw new Error("Settlement account must be an active asset account in the refund workspace");
    }
  }
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const now = new Date().toISOString();
  let txnId: string | null = null;
  let ledgerAmount = 0;
  if (input.mode !== "document_only" && refund.totalPaise !== 0) {
    const txn: Transaction = {
      id: uid("txn"), workspaceId: refund.workspaceId, type: "reversal", categoryId: null,
      occurredOn: input.businessDate,
      description: input.mode === "repayment_received"
        ? `Repayment received for reversed credit note ${refund.creditNoteNumber}`
        : `Correction: refund ${refund.creditNoteNumber} payout never made`,
      notes: input.reason.trim(), status: "posted",
      reversalOfId: refund.ledgerTransactionId, refundOfId: null, transferGroupId: null,
      idempotencyKey: `refund-reversal:${input.idempotencyKey}`,
      createdBy: input.actorId, createdAt: now,
    };
    nextLedger.transactions.push(txn);
    nextLedger.entries.push({ id: uid("ent"), transactionId: txn.id,
      accountId: accountId!, amountPaise: refund.totalPaise });
    txnId = txn.id; ledgerAmount = refund.totalPaise;
  }
  let stockRemoved = 0;
  if (input.mode !== "document_only" && input.removeRestockedStock) {
    nextPos.inventoryAdjustments = nextPos.inventoryAdjustments ?? [];
    for (const item of refund.items) {
      if (item.restockedQuantity <= 0) continue;
      // Stage B: mirror a refund_restock movement with a reversing
      // consumption movement at the restored value, never driving qty or
      // value negative (error if the stock is no longer there). If the
      // removal zeroes the item, the full remaining value is removed so
      // zero quantity never retains value.
      if (item.stockMovementId) {
        const restock = (nextPos.stockMovements ?? []).find((m) => m.id === item.stockMovementId);
        const invItem = restock
          ? (nextPos.inventoryItems ?? []).find((x) => x.id === restock.itemId) : undefined;
        if (!restock || !invItem) throw new Error(`Restock movement for ${item.productName} not found`);
        if (invItem.onHandMilli < restock.qtyMilli) {
          throw new Error(`Cannot remove restocked ${invItem.name}: only ${invItem.onHandMilli} milli on hand`);
        }
        const removeValue = restock.qtyMilli === invItem.onHandMilli
          ? invItem.valuePaise
          : Math.min(invItem.valuePaise, restock.valuePaise);
        postStockMovement(nextPos, invItem, {
          type: "consumption", qtyMilli: -restock.qtyMilli, valuePaise: -removeValue,
          ...(restock.uncostedQtyMilli !== undefined
            ? { uncostedQtyMilli: -restock.uncostedQtyMilli } : {}),
          businessDate: input.businessDate,
          reason: `Credit note ${refund.creditNoteNumber} reversal: goods not retained`,
          actorId: input.actorId, sourceType: "credit_note_reversal", sourceId: refund.id,
          reversalOfId: restock.id,
          idempotencyKey: `${input.idempotencyKey}:stock:${item.productId}`,
        });
        stockRemoved += item.restockedQuantity;
        continue;
      }
      const p = nextPos.products.find((x) => x.id === item.productId);
      if (!p || p.stockQty === null) continue;
      if (p.stockQty < item.restockedQuantity) {
        throw new Error(`Cannot remove restocked ${p.name}: only ${p.stockQty} on hand`);
      }
      p.stockQty -= item.restockedQuantity;
      stockRemoved += item.restockedQuantity;
      nextPos.inventoryAdjustments.push({
        id: uid("adj"), workspaceId: refund.workspaceId, productId: item.productId,
        deltaQty: -item.restockedQuantity, resultingQty: p.stockQty,
        reason: `Credit note ${refund.creditNoteNumber} reversal: goods not retained`,
        actorId: input.actorId,
        idempotencyKey: `${input.idempotencyKey}:stock:${item.productId}`, createdAt: now,
      });
    }
  }
  const reversal: PosRefundReversal = {
    id: uid("refrev"), workspaceId: refund.workspaceId, refundId: refund.id,
    creditNoteId: refund.creditNoteId, creditNoteNumber: refund.creditNoteNumber,
    orderId: refund.orderId, mode: input.mode, reason: input.reason.trim(),
    authorizedBy: input.actorId, businessDate: input.businessDate,
    settlementAccountId: accountId,
    // document_only has no settlement: account/method are always null,
    // whatever the caller passed (SQL parity: pos_reverse_credit_note).
    settlementMethod: input.mode === "document_only" ? null
      : (input.settlementMethod ?? refund.settlementMethod),
    amountPaise: refund.totalPaise, ledgerAmountPaise: ledgerAmount,
    ledgerTransactionId: txnId, stockRemovedQuantity: stockRemoved,
    idempotencyKey: input.idempotencyKey, payloadHash: fingerprint, createdAt: now,
  };
  nextPos.refundReversals = [...(nextPos.refundReversals ?? []), reversal];
  if (input.mode !== "document_only") {
    // Recompute order refunded totals/status from effective refunds.
    const o = nextPos.orders.find((x) => x.id === order.id)!;
    const effective = priorRefundsFor(nextPos, o.id);
    o.refundedPaise = effective.reduce((s, r) => s + r.totalPaise, 0);
    o.refundedDiscountPaise = effective.reduce((s, r) => s + r.discountPaise, 0);
    o.refundedTaxPaise = effective.reduce((s, r) => s + r.taxPaise, 0);
    const remaining = remainingRefundable(nextPos, o);
    o.status = remaining.remainingPaise === 0 ? "refunded"
      : effective.length ? "partially_refunded" : "completed";
    const inv = nextPos.invoices.find((i) => i.orderId === o.id);
    if (inv) inv.status = o.status === "refunded" ? "credited"
      : o.status === "partially_refunded" ? "partially_credited" : "issued";
    const pay = nextPos.payments.find((p) => p.orderId === o.id);
    if (pay) pay.status = o.status === "refunded" ? "refunded"
      : o.status === "partially_refunded" ? "partially_refunded" : "recorded";
  }
  nextLedger.audit.push({ id: uid("aud"), workspaceId: refund.workspaceId, actorId: input.actorId,
    action: "pos.credit_note_reversed", entityType: "pos_refund", entityId: refund.id,
    detail: `${refund.creditNoteNumber} ${input.mode} ${refund.totalPaise} paise: ${input.reason.trim()}`,
    createdAt: now });
  return { pos: nextPos, ledger: nextLedger, reversal, duplicate: false };
}

// ---------- Directive 007B.1: suppliers ----------
function assertSupplierRole(role: Role) {
  if (role === "cashier") throw new Error("Cashiers cannot access supplier information");
}
export interface SupplierInput {
  workspaceId: string; name: string; contactPerson?: string; phone?: string;
  email?: string; address?: string; category?: string; notes?: string;
  actorId: string; role: Role;
}
function cleanSupplier(input: SupplierInput) {
  const name = input.name.trim();
  if (!name || name.length > 160) throw new Error("Supplier name is required (max 160 chars)");
  const email = (input.email ?? "").trim();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Supplier email is invalid");
  return { name, contactPerson: (input.contactPerson ?? "").trim(), phone: (input.phone ?? "").trim(),
    email, address: (input.address ?? "").trim(), category: (input.category ?? "").trim(),
    notes: (input.notes ?? "").trim() };
}
export function createSupplier(pos: PosState, ledger: LedgerState, input: SupplierInput) {
  assertSupplierRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  const c = cleanSupplier(input); const now = new Date().toISOString();
  if (pos.suppliers.some((s) => s.workspaceId === input.workspaceId && !s.archivedAt
      && s.name.trim().toLowerCase() === c.name.toLowerCase())) {
    throw new Error("An active supplier with this name already exists");
  }
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const supplier: Supplier = { id: uid("sup"), workspaceId: input.workspaceId, ...c,
    archivedAt: null, createdBy: input.actorId, createdAt: now, updatedAt: now };
  nextPos.suppliers.push(supplier);
  nextLedger.audit.push({ id: uid("aud"), workspaceId: input.workspaceId, actorId: input.actorId,
    action: "pos.supplier_created", entityType: "pos_supplier", entityId: supplier.id,
    detail: c.name, createdAt: now });
  return { pos: nextPos, ledger: nextLedger, supplier };
}
export function updateSupplier(pos: PosState, ledger: LedgerState,
  input: SupplierInput & { supplierId: string }) {
  assertSupplierRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  const c = cleanSupplier(input); const now = new Date().toISOString();
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const s = nextPos.suppliers.find((x) => x.id === input.supplierId && x.workspaceId === input.workspaceId);
  if (!s) throw new Error("Supplier not found in this workspace");
  Object.assign(s, c, { updatedAt: now });
  nextLedger.audit.push({ id: uid("aud"), workspaceId: input.workspaceId, actorId: input.actorId,
    action: "pos.supplier_updated", entityType: "pos_supplier", entityId: s.id,
    detail: c.name, createdAt: now });
  return { pos: nextPos, ledger: nextLedger, supplier: s };
}
export function setSupplierArchived(pos: PosState, ledger: LedgerState,
  input: { workspaceId: string; supplierId: string; archived: boolean; actorId: string; role: Role }) {
  assertSupplierRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  const now = new Date().toISOString();
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const s = nextPos.suppliers.find((x) => x.id === input.supplierId && x.workspaceId === input.workspaceId);
  if (!s) throw new Error("Supplier not found in this workspace");
  s.archivedAt = input.archived ? now : null; s.updatedAt = now;
  nextLedger.audit.push({ id: uid("aud"), workspaceId: input.workspaceId, actorId: input.actorId,
    action: input.archived ? "pos.supplier_archived" : "pos.supplier_restored",
    entityType: "pos_supplier", entityId: s.id, detail: s.name, createdAt: now });
  return { pos: nextPos, ledger: nextLedger, supplier: s };
}
export function searchSuppliers(pos: PosState, workspaceId: string, query: string,
  opts: { includeArchived?: boolean; category?: string } = {}): Supplier[] {
  const q = query.trim().toLowerCase();
  return pos.suppliers.filter((s) => s.workspaceId === workspaceId
    && (opts.includeArchived || !s.archivedAt)
    && (!opts.category || (s.category ?? "") === opts.category)
    && (!q || [s.name, s.contactPerson ?? "", s.phone, s.email ?? "", s.category ?? ""]
      .some((f) => f.toLowerCase().includes(q))));
}
/** Expense history linked by supplier_id snapshot in notes marker or vendor name.
 *  No fabricated balances: only recorded business_expense transactions. */
export function supplierHistory(pos: PosState, ledger: LedgerState, workspaceId: string, supplierId: string) {
  const s = pos.suppliers.find((x) => x.id === supplierId && x.workspaceId === workspaceId);
  if (!s) throw new Error("Supplier not found in this workspace");
  const txns = ledger.transactions.filter((t) => t.workspaceId === workspaceId
    && t.type === "business_expense" && t.status === "posted"
    && ((t.notes ?? "").includes(`supplier:${supplierId}`)
      || t.description.toLowerCase().includes(s.name.toLowerCase())));
  const totalPaise = txns.reduce((sum, t) => sum + Math.abs(
    ledger.entries.filter((e) => e.transactionId === t.id)
      .reduce((a, e) => a + e.amountPaise, 0)), 0);
  return { supplier: s, transactions: txns, recordedExpensePaise: totalPaise };
}
export function exportSuppliersCsv(pos: PosState, workspaceId: string, role: Role): string {
  assertSupplierRole(role);
  const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
  const rows = [["name", "contact_person", "phone", "email", "address", "category", "status"].join(",")];
  for (const s of pos.suppliers.filter((x) => x.workspaceId === workspaceId)) {
    rows.push([s.name, s.contactPerson ?? "", s.phone, s.email ?? "", s.address ?? "",
      s.category ?? "", s.archivedAt ? "archived" : "active"].map(esc).join(","));
  }
  return rows.join("\n");
}

// ---------- Directive 007B.1: staff invitations (demo domain; SQL parity) ----------
/** Who may invite whom. Owner role is never grantable by invitation. */
export function canInvite(inviterRole: Role, targetRole: Role): boolean {
  if (targetRole === "owner") return false;
  if (inviterRole === "owner") return ["admin", "manager", "cashier"].includes(targetRole);
  if (inviterRole === "admin") return ["manager", "cashier"].includes(targetRole);
  return false;
}
export async function hashInvitationToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function createStaffInvitation(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; email: string; role: Exclude<Role, "owner">;
  tokenHash: string; actorId: string; actorRole: Role; expiresInDays?: number;
}) {
  if (!canInvite(input.actorRole, input.role)) {
    throw new Error(`${input.actorRole} cannot invite a ${input.role}`);
  }
  assertWorkspaceWritable(ledger, input.workspaceId);
  const email = input.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Invitation email is invalid");
  if (!/^[0-9a-f]{64}$/.test(input.tokenHash)) throw new Error("Invitation token hash required (never store raw tokens)");
  const now = new Date();
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  nextPos.staffInvitations = nextPos.staffInvitations ?? [];
  if (nextPos.staffInvitations.some((i) => i.workspaceId === input.workspaceId
      && i.email === email && i.status === "pending" && i.expiresAt > now.toISOString())) {
    throw new Error("A pending invitation already exists for this email");
  }
  if ((nextPos.staffMembers ?? []).some((m) => m.email.toLowerCase() === email)) {
    throw new Error("This person is already a staff member");
  }
  const invitation: StaffInvitation = {
    id: uid("inv"), workspaceId: input.workspaceId, email, role: input.role,
    tokenHash: input.tokenHash, invitedBy: input.actorId,
    expiresAt: new Date(now.getTime() + (input.expiresInDays ?? 7) * 86400000).toISOString(),
    status: "pending", acceptedBy: null, createdAt: now.toISOString(),
  };
  nextPos.staffInvitations.push(invitation);
  nextLedger.audit.push({ id: uid("aud"), workspaceId: input.workspaceId, actorId: input.actorId,
    action: "staff.invited", entityType: "staff_invitation", entityId: invitation.id,
    detail: `${email} as ${input.role}`, createdAt: now.toISOString() });
  return { pos: nextPos, ledger: nextLedger, invitation };
}
export function acceptStaffInvitation(pos: PosState, ledger: LedgerState, input: {
  tokenHash: string; userId: string; email: string;
}) {
  const now = new Date().toISOString();
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const inv = (nextPos.staffInvitations ?? []).find((i) => i.tokenHash === input.tokenHash);
  if (!inv || inv.status !== "pending") throw new Error("Invitation is invalid or already used");
  if (inv.expiresAt <= now) { inv.status = "expired"; throw new Error("Invitation has expired"); }
  if (inv.email !== input.email.trim().toLowerCase()) {
    throw new Error("Invitation was issued to a different email");
  }
  assertWorkspaceWritable(ledger, inv.workspaceId);
  inv.status = "accepted"; inv.acceptedBy = input.userId;
  nextPos.staffMembers = [...(nextPos.staffMembers ?? []),
    { userId: input.userId, email: inv.email, role: inv.role, joinedAt: now }];
  nextLedger.audit.push({ id: uid("aud"), workspaceId: inv.workspaceId, actorId: input.userId,
    action: "staff.invitation_accepted", entityType: "staff_invitation", entityId: inv.id,
    detail: `${inv.email} as ${inv.role}`, createdAt: now });
  return { pos: nextPos, ledger: nextLedger, invitation: inv };
}
export function cancelStaffInvitation(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; invitationId: string; actorId: string; actorRole: Role;
}) {
  if (!["owner", "admin"].includes(input.actorRole)) throw new Error("Only owner/admin can cancel invitations");
  const now = new Date().toISOString();
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const inv = (nextPos.staffInvitations ?? []).find(
    (i) => i.id === input.invitationId && i.workspaceId === input.workspaceId);
  if (!inv || inv.status !== "pending") throw new Error("Pending invitation not found");
  inv.status = "cancelled";
  nextLedger.audit.push({ id: uid("aud"), workspaceId: input.workspaceId, actorId: input.actorId,
    action: "staff.invitation_cancelled", entityType: "staff_invitation", entityId: inv.id,
    detail: inv.email, createdAt: now });
  return { pos: nextPos, ledger: nextLedger, invitation: inv };
}
export function changeStaffRole(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; userId: string; newRole: Role; actorId: string; actorRole: Role;
}) {
  if (input.newRole === "owner") throw new Error("Owner cannot be assigned through staff management");
  if (!canInvite(input.actorRole, input.newRole)) {
    throw new Error(`${input.actorRole} cannot assign ${input.newRole}`);
  }
  const now = new Date().toISOString();
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const m = (nextPos.staffMembers ?? []).find((x) => x.userId === input.userId);
  if (!m) throw new Error("Staff member not found");
  if (m.role === "owner") throw new Error("Owner role cannot be changed here");
  const from = m.role; m.role = input.newRole;
  nextLedger.audit.push({ id: uid("aud"), workspaceId: input.workspaceId, actorId: input.actorId,
    action: "staff.role_changed", entityType: "workspace_membership", entityId: input.userId,
    detail: `${from} -> ${input.newRole}`, createdAt: now });
  return { pos: nextPos, ledger: nextLedger, member: m };
}
export function revokeStaffMember(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; userId: string; actorId: string; actorRole: Role;
}) {
  if (!["owner", "admin"].includes(input.actorRole)) throw new Error("Only owner/admin can revoke staff");
  const now = new Date().toISOString();
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const members = nextPos.staffMembers ?? [];
  const m = members.find((x) => x.userId === input.userId);
  if (!m) throw new Error("Staff member not found");
  if (m.role === "owner" && members.filter((x) => x.role === "owner").length <= 1) {
    throw new Error("Cannot remove the last owner");
  }
  if (input.actorRole === "admin" && ["owner", "admin"].includes(m.role)) {
    throw new Error("Admins cannot revoke owners or admins");
  }
  nextPos.staffMembers = members.filter((x) => x.userId !== input.userId);
  nextLedger.audit.push({ id: uid("aud"), workspaceId: input.workspaceId, actorId: input.actorId,
    action: "staff.revoked", entityType: "workspace_membership", entityId: input.userId,
    detail: `${m.email} (${m.role})`, createdAt: now });
  return { pos: nextPos, ledger: nextLedger };
}
