/**
 * @orbis/business — POS + owner-transfer domain logic shared by Orbis POS and Orbis One.
 * Tax-exclusive pricing: tax is added on the discounted taxable amount.
 * Percentages are integer basis points (5% = 500). Money is integer paise.
 * Finalized invoices are immutable snapshots. Checkout is idempotent and posts
 * a ledger entry to the business workspace (sale) so Orbis One can consolidate.
 */
import { percentOf, assertPaise, allocateProportional, mulQty, add, type Paise } from "@orbis/money";
import {
  uid, payloadFingerprint, assertWorkspaceWritable, assertValidDate,
  type LedgerState, type Transaction,
} from "@orbis/personal";

export type Role = "owner" | "admin" | "manager" | "cashier";
export interface BusinessProfile {
  workspaceId: string; name: string; address: string; phone: string; email: string;
  taxId: string; currency: "INR"; timezone: string; receiptFooter: string;
  invoicePrefix: string; defaultTaxBps: number;
}
export interface PosCategory { id: string; workspaceId: string; name: string; archivedAt: string | null; }
export interface PosProduct {
  id: string; workspaceId: string; categoryId: string | null; name: string; sku: string;
  pricePaise: Paise; taxBps: number; stockQty: number | null; // null = not tracked
  isAvailable: boolean; archivedAt: string | null;
}
export interface CartLine { productId: string; quantity: number; }
export interface OrderItemSnapshot {
  productId: string; productName: string; unitPricePaise: Paise; quantity: number;
  lineSubtotalPaise: Paise; discountAllocatedPaise: Paise; taxBps: number;
  taxPaise: Paise; lineTotalPaise: Paise;
}
export interface PosOrder {
  id: string; workspaceId: string; status: "completed" | "refunded";
  orderType: "dine_in" | "takeaway"; items: OrderItemSnapshot[];
  subtotalPaise: Paise; discountPaise: Paise; taxablePaise: Paise;
  taxPaise: Paise; totalPaise: Paise; idempotencyKey: string;
  createdBy: string; businessDate: string; createdAt: string;
  refundReason: string | null;
  /** Actual refund business date (ORB-007); original businessDate is preserved. */
  refundBusinessDate?: string | null; refundedPaise?: Paise;
  payloadHash?: string;
}
export interface PosPayment {
  id: string; orderId: string; method: "cash" | "upi" | "card";
  amountPaise: Paise; tenderedPaise: Paise | null; changePaise: Paise | null;
  referenceNote: string; status: "recorded" | "refunded";
}
export interface PosInvoice {
  id: string; workspaceId: string; orderId: string; invoiceNumber: string;
  sequenceValue: number; issuedAt: string; status: "issued" | "credited";
  snapshot: { businessName: string; address: string; taxId: string; receiptFooter: string; items: OrderItemSnapshot[]; subtotalPaise: Paise; discountPaise: Paise; taxPaise: Paise; totalPaise: Paise; paymentMethod: string };
}
export interface Supplier { id: string; workspaceId: string; name: string; phone: string; archivedAt: string | null; }
export interface HeldOrder { id: string; label: string; lines: CartLine[]; orderType: "dine_in" | "takeaway"; createdAt: string; }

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
export function computeCheckout(products: PosProduct[], lines: CartLine[], discountPaise: Paise): CheckoutTotals {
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
    const taxable = r.lineSubtotal - alloc[i];
    const tax = percentOf(taxable, r.p.taxBps);
    return {
      productId: r.p.id, productName: r.p.name, unitPricePaise: r.p.pricePaise,
      quantity: r.quantity, lineSubtotalPaise: r.lineSubtotal,
      discountAllocatedPaise: alloc[i], taxBps: r.p.taxBps, taxPaise: tax,
      lineTotalPaise: taxable + tax,
    };
  });
  const taxPaise = add(...items.map((i) => i.taxPaise));
  const taxablePaise = subtotal - discountPaise;
  return { items, subtotalPaise: subtotal, discountPaise, taxablePaise, taxPaise, totalPaise: add(taxablePaise, taxPaise) };
}

export interface CheckoutInput {
  workspaceId: string; lines: CartLine[]; discountPaise: Paise;
  orderType: "dine_in" | "takeaway"; paymentMethod: "cash" | "upi" | "card";
  tenderedPaise?: Paise | null; referenceNote?: string;
  businessDate: string; actorId: string; role: Role; idempotencyKey: string;
  ledgerAccountId: string; // business cash/bank account receiving the sale entry
}

/**
 * Atomic checkout over (PosState, LedgerState): order + payment + invoice +
 * stock deduction + ledger sale entry, or nothing. Idempotent by key.
 * In Supabase mode this is the pos_checkout RPC; prices are re-read in the DB.
 */
export function checkout(
  pos: PosState, ledger: LedgerState, input: CheckoutInput,
): { pos: PosState; ledger: LedgerState; order: PosOrder; invoice: PosInvoice; duplicate: boolean } {
  const fingerprint = payloadFingerprint("pos_checkout", {
    ...input, idempotencyKey: undefined,
    lines: [...input.lines].sort((a, b) => a.productId.localeCompare(b.productId)),
  });
  const dupOrder = pos.orders.find((o) => o.workspaceId === input.workspaceId && o.idempotencyKey === input.idempotencyKey);
  if (dupOrder) {
    if (dupOrder.payloadHash && dupOrder.payloadHash !== fingerprint) {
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
  const totals = computeCheckout(pos.products, input.lines, input.discountPaise);
  if (input.role === "cashier" && BigInt(input.discountPaise) * 10000n > BigInt(totals.subtotalPaise) * 1000n) {
    throw new Error("Cashier discount limit is 10% — ask the owner/manager");
  }
  for (const item of totals.items) {
    const p = pos.products.find((x) => x.id === item.productId);
    if (p && p.stockQty !== null && p.stockQty < item.quantity) {
      throw new Error(`Insufficient stock for ${p.name} (${p.stockQty} left)`);
    }
  }
  let change: Paise | null = null;
  if (input.tenderedPaise != null) assertPaise(input.tenderedPaise, "tendered amount");
  if (input.paymentMethod === "cash") {
    const tendered = input.tenderedPaise ?? totals.totalPaise;
    if (tendered < totals.totalPaise) throw new Error("Tendered amount is less than the total");
    change = tendered - totals.totalPaise;
  }
  const settleAccount = ledger.accounts.find((a) => a.id === input.ledgerAccountId && a.workspaceId === input.workspaceId);
  if (!settleAccount || settleAccount.archivedAt) throw new Error("Settlement account not found in this workspace");
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const order: PosOrder = {
    id: uid("ord"), workspaceId: input.workspaceId, status: "completed",
    orderType: input.orderType, items: totals.items,
    subtotalPaise: totals.subtotalPaise, discountPaise: totals.discountPaise,
    taxablePaise: totals.taxablePaise, taxPaise: totals.taxPaise, totalPaise: totals.totalPaise,
    idempotencyKey: input.idempotencyKey, createdBy: input.actorId,
    businessDate: input.businessDate, createdAt: new Date().toISOString(), refundReason: null,
    refundBusinessDate: null, refundedPaise: 0, payloadHash: fingerprint,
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

/** Owner-authorized refund: original invoice stays; order marked refunded, stock restored, ledger reversal posted. */
export function refundOrder(
  pos: PosState, ledger: LedgerState,
  input: { orderId: string; reason: string; actorId: string; role: Role; businessDate: string; ledgerAccountId: string },
): { pos: PosState; ledger: LedgerState } {
  if (input.role === "cashier") throw new Error("Cashiers cannot refund — owner/admin/manager only");
  if (!input.reason.trim()) throw new Error("Refund reason is required");
  assertValidDate(input.businessDate, "refund date");
  const order = pos.orders.find((o) => o.id === input.orderId);
  if (!order) throw new Error("Order not found");
  assertWorkspaceWritable(ledger, order.workspaceId);
  if (order.status === "refunded") throw new Error("Order already refunded");
  if (input.businessDate < order.businessDate) throw new Error("Refund date cannot be before the sale date");
  const settle = ledger.accounts.find((a) => a.id === input.ledgerAccountId && a.workspaceId === order.workspaceId);
  if (!settle || settle.archivedAt) throw new Error("Refund account not found in the order workspace");
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const o = nextPos.orders.find((x) => x.id === input.orderId)!;
  o.status = "refunded"; o.refundReason = input.reason;
  o.refundBusinessDate = input.businessDate; o.refundedPaise = o.totalPaise; // ORB-007: original businessDate preserved
  const inv = nextPos.invoices.find((i) => i.orderId === o.id);
  if (inv) inv.status = "credited";
  const pay = nextPos.payments.find((p) => p.orderId === o.id);
  if (pay) pay.status = "refunded";
  for (const item of o.items) {
    const p = nextPos.products.find((x) => x.id === item.productId);
    if (p && p.stockQty !== null) p.stockQty += item.quantity;
  }
  const saleTxn = nextLedger.transactions.find((t) => t.idempotencyKey === `sale:${o.idempotencyKey}`);
  // ORB-007: refund is its own dated ledger event; the original sale stays
  // posted on its sale date so historical reports are never restated.
  const txn: Transaction = {
    id: uid("txn"), workspaceId: o.workspaceId, type: "sale_refund", categoryId: null,
    occurredOn: input.businessDate, description: `Refund ${inv?.invoiceNumber ?? o.id}`,
    notes: input.reason, status: "posted", reversalOfId: null,
    refundOfId: saleTxn?.id ?? null, transferGroupId: null, idempotencyKey: `refund:${o.id}`,
    createdBy: input.actorId, createdAt: new Date().toISOString(),
  };
  nextLedger.transactions.push(txn);
  if (o.totalPaise !== 0) {
    nextLedger.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: input.ledgerAccountId, amountPaise: -o.totalPaise });
  }
  nextLedger.audit.push({
    id: uid("aud"), workspaceId: o.workspaceId, actorId: input.actorId,
    action: "pos.refund", entityType: "order", entityId: o.id,
    detail: `${inv?.invoiceNumber ?? o.id}: ${input.reason}`, createdAt: new Date().toISOString(),
  });
  return { pos: nextPos, ledger: nextLedger };
}

/**
 * Daily sales with period integrity (ORB-007): gross sales stay on the sale
 * date even if later refunded; refunds are negative on the refund date.
 * netPaise reconciles with the ledger sale/sale_refund entries for the day.
 */
export function dailySales(pos: PosState, workspaceId: string, date: string) {
  const sold = pos.orders.filter((o) => o.workspaceId === workspaceId && o.businessDate === date);
  const refunded = pos.orders.filter(
    (o) => o.workspaceId === workspaceId && o.status === "refunded" && o.refundBusinessDate === date);
  const byMethod = { cash: 0, upi: 0, card: 0 } as Record<string, Paise>;
  for (const o of sold) {
    const pay = pos.payments.find((p) => p.orderId === o.id);
    if (pay) byMethod[pay.method] += pay.amountPaise;
  }
  for (const o of refunded) {
    const pay = pos.payments.find((p) => p.orderId === o.id);
    if (pay) byMethod[pay.method] -= o.refundedPaise ?? o.totalPaise;
  }
  const grossPaise = add(...sold.map((o) => assertPaise(o.totalPaise, "order total")));
  const refundsPaise = add(...refunded.map((o) => assertPaise(o.refundedPaise ?? o.totalPaise, "refunded amount")));
  return {
    orderCount: sold.length,
    refundCount: refunded.length,
    grossPaise,
    refundsPaise,
    netPaise: grossPaise - refundsPaise,
    taxPaise: sold.reduce((s, o) => s + o.taxPaise, 0)
      - refunded.reduce((s, o) => s + o.taxPaise, 0),
    discountPaise: sold.reduce((s, o) => s + o.discountPaise, 0)
      - refunded.reduce((s, o) => s + o.discountPaise, 0),
    byMethod,
  };
}

// ---------- Orbis One: owner transfers ----------
export interface OwnerTransferGroup {
  id: string; kind: "draw" | "contribution";
  classification: "drawings" | "capital_introduced";
  actorId: string; businessWorkspaceId: string; personalWorkspaceId: string;
  businessAccountId: string; personalAccountId: string;
  amountPaise: Paise; occurredOn: string; status: "posted" | "reversed";
  reversalOfGroupId: string | null; idempotencyKey: string; createdAt: string;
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
  const fingerprint = payloadFingerprint("owner_transfer", { ...input, idempotencyKey: undefined });
  const dup = groups.find((g) => g.actorId === input.actorId && g.idempotencyKey === input.idempotencyKey);
  if (dup) {
    const same = dup.kind === input.kind && dup.businessWorkspaceId === input.businessWorkspaceId
      && dup.personalWorkspaceId === input.personalWorkspaceId
      && dup.businessAccountId === input.businessAccountId
      && dup.personalAccountId === input.personalAccountId
      && dup.amountPaise === input.amountPaise && dup.occurredOn === input.occurredOn;
    if (!same) throw new Error("Idempotency key reused with a different payload");
    return { ledger, groups, group: dup, duplicate: true };
  }
  void fingerprint;
  // Decision 04: owner transfers are owner-only — admin/manager/cashier can
  // never post one, even if a UI mistakenly offers the form.
  if (input.actorRole && input.actorRole !== "owner") {
    throw new Error("Owner transfers are owner-only");
  }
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
  if (bizAcc.kind !== "asset" || perAcc.kind !== "asset") {
    throw new Error("Owner transfer accounts must be asset accounts");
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
