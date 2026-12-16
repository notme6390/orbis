/**
 * @orbis/business — POS + owner-transfer domain logic shared by Orbis POS and Orbis One.
 * Tax-exclusive pricing: tax is added on the discounted taxable amount.
 * Percentages are integer basis points (5% = 500). Money is integer paise.
 * Finalized invoices are immutable snapshots. Checkout is idempotent and posts
 * a ledger entry to the business workspace (sale) so Orbis One can consolidate.
 */
import { percentOf, type Paise } from "@orbis/money";
import {
  uid, type LedgerState, type Transaction,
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

export interface PosState {
  profile: BusinessProfile; categories: PosCategory[]; products: PosProduct[];
  orders: PosOrder[]; payments: PosPayment[]; invoices: PosInvoice[];
  suppliers: Supplier[]; held: HeldOrder[]; nextInvoiceSeq: number;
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
  if (discountPaise < 0) throw new Error("Discount cannot be negative");
  const resolved = lines.map((l) => {
    const p = products.find((x) => x.id === l.productId);
    if (!p) throw new Error("Product not found");
    if (p.archivedAt || !p.isAvailable) throw new Error(`${p.name} is not available`);
    if (!Number.isSafeInteger(l.quantity) || l.quantity <= 0) throw new Error("Quantity must be a positive integer");
    return { p, quantity: l.quantity, lineSubtotal: p.pricePaise * l.quantity };
  });
  const subtotal = resolved.reduce((s, r) => s + r.lineSubtotal, 0);
  if (discountPaise > subtotal) throw new Error("Discount exceeds subtotal");
  // Largest-remainder allocation
  const raw = resolved.map((r) => (subtotal === 0 ? 0 : (discountPaise * r.lineSubtotal) / subtotal));
  const alloc = raw.map((v) => Math.floor(v));
  let remainder = discountPaise - alloc.reduce((a, b) => a + b, 0);
  const order = raw.map((v, i) => ({ i, frac: v - Math.floor(v) })).sort((a, b) => b.frac - a.frac);
  for (const o of order) { if (remainder <= 0) break; alloc[o.i]++; remainder--; }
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
  const taxPaise = items.reduce((s, i) => s + i.taxPaise, 0);
  const taxablePaise = subtotal - discountPaise;
  return { items, subtotalPaise: subtotal, discountPaise, taxablePaise, taxPaise, totalPaise: taxablePaise + taxPaise };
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
  const dupOrder = pos.orders.find((o) => o.workspaceId === input.workspaceId && o.idempotencyKey === input.idempotencyKey);
  if (dupOrder) {
    const invoice = pos.invoices.find((i) => i.orderId === dupOrder.id);
    if (!invoice) throw new Error("Duplicate order without invoice — data integrity error");
    return { pos, ledger, order: dupOrder, invoice, duplicate: true };
  }
  // Role cap: cashiers may discount at most 10% of subtotal; owner/admin/manager uncapped (still <= subtotal).
  const totals = computeCheckout(pos.products, input.lines, input.discountPaise);
  if (input.role === "cashier" && input.discountPaise > percentOf(totals.subtotalPaise, 1000)) {
    throw new Error("Cashier discount limit is 10% — ask the owner/manager");
  }
  for (const item of totals.items) {
    const p = pos.products.find((x) => x.id === item.productId);
    if (p && p.stockQty !== null && p.stockQty < item.quantity) {
      throw new Error(`Insufficient stock for ${p.name} (${p.stockQty} left)`);
    }
  }
  let change: Paise | null = null;
  if (input.paymentMethod === "cash") {
    const tendered = input.tenderedPaise ?? totals.totalPaise;
    if (tendered < totals.totalPaise) throw new Error("Tendered amount is less than the total");
    change = tendered - totals.totalPaise;
  }
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const order: PosOrder = {
    id: uid("ord"), workspaceId: input.workspaceId, status: "completed",
    orderType: input.orderType, items: totals.items,
    subtotalPaise: totals.subtotalPaise, discountPaise: totals.discountPaise,
    taxablePaise: totals.taxablePaise, taxPaise: totals.taxPaise, totalPaise: totals.totalPaise,
    idempotencyKey: input.idempotencyKey, createdBy: input.actorId,
    businessDate: input.businessDate, createdAt: new Date().toISOString(), refundReason: null,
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
  if (input.role === "cashier") throw new Error("Cashiers cannot refund — owner/manager only");
  const order = pos.orders.find((o) => o.id === input.orderId);
  if (!order) throw new Error("Order not found");
  if (order.status === "refunded") throw new Error("Order already refunded");
  const nextPos: PosState = JSON.parse(JSON.stringify(pos));
  const nextLedger: LedgerState = JSON.parse(JSON.stringify(ledger));
  const o = nextPos.orders.find((x) => x.id === input.orderId)!;
  o.status = "refunded"; o.refundReason = input.reason;
  const inv = nextPos.invoices.find((i) => i.orderId === o.id);
  if (inv) inv.status = "credited";
  const pay = nextPos.payments.find((p) => p.orderId === o.id);
  if (pay) pay.status = "refunded";
  for (const item of o.items) {
    const p = nextPos.products.find((x) => x.id === item.productId);
    if (p && p.stockQty !== null) p.stockQty += item.quantity;
  }
  const saleTxn = nextLedger.transactions.find((t) => t.idempotencyKey === `sale:${o.idempotencyKey}`);
  const txn: Transaction = {
    id: uid("txn"), workspaceId: o.workspaceId, type: "reversal", categoryId: null,
    occurredOn: input.businessDate, description: `Refund ${inv?.invoiceNumber ?? o.id}`,
    notes: input.reason, status: "posted", reversalOfId: saleTxn?.id ?? null,
    refundOfId: null, transferGroupId: null, idempotencyKey: `refund:${o.id}`,
    createdBy: input.actorId, createdAt: new Date().toISOString(),
  };
  nextLedger.transactions.push(txn);
  nextLedger.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: input.ledgerAccountId, amountPaise: -o.totalPaise });
  if (saleTxn) saleTxn.status = "reversed";
  return { pos: nextPos, ledger: nextLedger };
}

export function dailySales(pos: PosState, workspaceId: string, date: string) {
  const orders = pos.orders.filter((o) => o.workspaceId === workspaceId && o.businessDate === date && o.status === "completed");
  const byMethod = { cash: 0, upi: 0, card: 0 } as Record<string, Paise>;
  for (const o of orders) {
    const pay = pos.payments.find((p) => p.orderId === o.id && p.status === "recorded");
    if (pay) byMethod[pay.method] += pay.amountPaise;
  }
  return {
    orderCount: orders.length,
    grossPaise: orders.reduce((s, o) => s + o.totalPaise, 0),
    taxPaise: orders.reduce((s, o) => s + o.taxPaise, 0),
    discountPaise: orders.reduce((s, o) => s + o.discountPaise, 0),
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
  input: { kind: "draw" | "contribution"; businessWorkspaceId: string; personalWorkspaceId: string; businessAccountId: string; personalAccountId: string; amountPaise: Paise; occurredOn: string; actorId: string; idempotencyKey: string },
): { ledger: LedgerState; groups: OwnerTransferGroup[]; group: OwnerTransferGroup; duplicate: boolean } {
  const dup = groups.find((g) => g.actorId === input.actorId && g.idempotencyKey === input.idempotencyKey);
  if (dup) return { ledger, groups, group: dup, duplicate: true };
  if (input.amountPaise <= 0) throw new Error("Amount must be greater than zero");
  const bizAcc = ledger.accounts.find((a) => a.id === input.businessAccountId && a.workspaceId === input.businessWorkspaceId);
  const perAcc = ledger.accounts.find((a) => a.id === input.personalAccountId && a.workspaceId === input.personalWorkspaceId);
  if (!bizAcc || !perAcc) throw new Error("Account does not belong to the stated workspace");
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
