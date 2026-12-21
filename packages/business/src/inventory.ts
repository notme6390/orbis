/**
 * Directive 007B.2 Stage A — inventory foundation, procurement, payables,
 * perpetual weighted-average costing (WAC). Domain (demo) parity for
 * supabase/migrations/20261219000100_directive_007b2_stage_a.sql.
 *
 * Rules (normative, design §10): purchase orders are commitments only;
 * goods receipts capitalise inventory + supplier payable (no expense, no
 * cash entry); supplier payments settle payables and post ONE external
 * cash outflow (`supplier_payment`, never `business_expense`); cost hits
 * profit only via consumption/wastage (Stage B checkout integration).
 * Quantities are integer milli-base-units (1 g/ml/pc = 1000). Money is
 * integer paise. Negative inventory is rejected in this version.
 * GST/input-credit compliance is NOT claimed; purchase-tax treatment is a
 * documented configuration (`taxTreatment`), default included in cost.
 */
import { allocateProportional, assertPaise, percentOf, type Paise } from "@orbis/money";
import {
  uid, payloadFingerprint, assertWorkspaceWritable, assertValidDate,
  type LedgerState,
} from "@orbis/personal";
import type { PosState, Role } from "./index";

export type BaseUnit = "g" | "ml" | "pcs";
export type Dimension = "mass" | "volume" | "count";
export type InventoryKind = "ingredient" | "finished_good" | "packaging" | "consumable";
export const BASE_DIMENSION: Record<BaseUnit, Dimension> = { g: "mass", ml: "volume", pcs: "count" };

export interface UnitConversion {
  unitLabel: string; dimension: Dimension;
  /** 1 purchase unit = numerator/denominator base units (exact rational). */
  numerator: number; denominator: number;
}
export interface InventoryItem {
  id: string; workspaceId: string; name: string; sku: string | null;
  kind: InventoryKind; baseUnit: BaseUnit;
  onHandMilli: number; valuePaise: Paise;
  reorderLevelMilli: number | null; parLevelMilli: number | null;
  allowFractionalPieces: boolean;
  /** Direct-stock link (Stage B checkout switch-over); null otherwise. */
  productId: string | null;
  /**
   * Stage B closure uncosted pool: milli-units on hand whose cost basis is
   * unknown (entered at zero value, e.g. cutover opening / free samples).
   * `valuePaise` is the KNOWN value of the costed portion only. A valued
   * receipt does NOT clear the pool — it only dilutes coverage. The pool
   * grows on zero-value in-movements and depletes PROPORTIONALLY (WAC
   * blending, residual on final depletion) on out-movements, unless a
   * caller supplies an exact delta (receipt-linked reversal/return,
   * movement reversal, refund restock). Optional only so legacy/demo
   * state without the field still loads; domain code always writes it
   * (see uncostedQtyMilliOf for the legacy derivation).
   */
  uncostedQtyMilli?: number;
  /** Derived flag, maintained by postMovement: exactly `uncostedQtyMilli > 0`. */
  uncosted?: boolean;
  conversions: UnitConversion[];
  archivedAt: string | null; createdBy: string; createdAt: string; updatedAt: string;
}
export type StockMovementType =
  | "opening" | "receipt" | "receipt_reversal" | "supplier_return"
  | "adjustment" | "count_variance" | "value_adjustment" | "consumption"
  | "wastage" | "refund_restock";
export interface StockMovement {
  id: string; workspaceId: string; itemId: string; type: StockMovementType;
  qtyMilli: number; valuePaise: Paise; // signed
  /**
   * Signed delta this movement applied to the item's uncosted pool
   * (Stage B closure). Positive = zero-value quantity entered the pool;
   * negative = pool quantity left stock. Optional only for legacy
   * movements written before the pool existed; new movements always set it.
   */
  uncostedQtyMilli?: number;
  businessDate: string; reason: string; actorId: string;
  sourceType: string; sourceId: string | null;
  reversalOfId: string | null; idempotencyKey: string; createdAt: string;
}
export type PurchaseOrderStatus =
  | "draft" | "sent" | "partially_received" | "received" | "closed" | "cancelled";
export interface PurchaseOrderItem {
  id: string; itemId: string; descriptionSnapshot: string;
  orderedQtyMilli: number; // base units
  purchaseQtyMilli: number; purchaseUnit: string;
  unitPricePaisePerPurchaseUnit: Paise; taxBps: number; lineTotalPaise: Paise;
  receivedQtyMilli: number;
}
export interface PurchaseOrder {
  id: string; workspaceId: string; supplierId: string; poNumber: string;
  status: PurchaseOrderStatus; orderedOn: string; expectedOn: string | null;
  notes: string; items: PurchaseOrderItem[]; createdBy: string;
  idempotencyKey: string; payloadHash: string; createdAt: string;
  closeReason?: string | null;
}
export type PurchaseTaxTreatment = "included_in_cost" | "excluded_from_cost";
export interface GoodsReceiptItem {
  id: string; itemId: string; poItemId: string | null;
  receivedQtyMilli: number; purchaseQtyMilli: number; purchaseUnit: string;
  unitPricePaisePerPurchaseUnit: Paise; taxBps: number;
  goodsPaise: Paise; discountAllocatedPaise: Paise; deliveryAllocatedPaise: Paise;
  taxPaise: Paise; inventoryValuePaise: Paise; payablePaise: Paise;
  movementId: string;
}
export interface GoodsReceipt {
  id: string; workspaceId: string; supplierId: string;
  purchaseOrderId: string | null; supplierInvoiceRef: string;
  receivedOn: string; dueOn: string; paymentTermsDaysSnapshot: number;
  taxTreatment: PurchaseTaxTreatment;
  discountPaise: Paise; deliveryChargePaise: Paise;
  goodsPaise: Paise; taxPaise: Paise; totalPayablePaise: Paise;
  status: "posted" | "reversed"; reversalReason?: string | null;
  /**
   * ORB-015 controlled-correction variance: original inventory value that
   * could not be removed from stock because part of the receipt was already
   * consumed (positive), or extra current value written off when zeroing
   * the item (negative). 0 for a clean full reversal. Auditable, never
   * posted as invented inventory value.
   */
  variancePaise?: Paise;
  overReceiptOverrideReason?: string | null;
  items: GoodsReceiptItem[]; receivedBy: string;
  idempotencyKey: string; payloadHash: string; createdAt: string;
}
export interface SupplierPaymentAllocation { receiptId: string; amountPaise: Paise; }
export interface SupplierPayment {
  id: string; workspaceId: string; supplierId: string; paidOn: string;
  amountPaise: Paise; method: "cash" | "upi" | "card" | "bank";
  accountId: string; referenceNote: string;
  allocations: SupplierPaymentAllocation[]; unallocatedPaise: Paise;
  advanceApprovedByOwner: boolean;
  status: "posted" | "reversed"; reversalReason?: string | null;
  ledgerTransactionId: string; reversalTransactionId?: string | null;
  createdBy: string; idempotencyKey: string; payloadHash: string; createdAt: string;
}
export interface SupplierReturn {
  id: string; workspaceId: string; supplierId: string;
  receiptId: string | null; itemId: string; qtyMilli: number;
  /** Payable leg (reduces supplier outstanding). */
  valuePaise: Paise;
  /** Inventory leg actually removed from stock value (ORB-014 cumulative). */
  inventoryValuePaise?: Paise;
  returnedOn: string; reason: string; movementId: string; actorId: string;
  idempotencyKey: string; payloadHash: string; createdAt: string;
}

// ---------------------------------------------------------------- helpers
const now = () => new Date().toISOString();
function clone<T>(v: T): T { return JSON.parse(JSON.stringify(v)) as T; }
export function assertInventoryRole(role: Role) {
  if (role === "cashier") throw new Error("Cashiers cannot access inventory costs or supplier procurement");
}
function assertQtyMilli(v: number, label: string, allowZero = false) {
  if (!Number.isSafeInteger(v) || v < (allowZero ? 0 : 1)) {
    throw new Error(`${label} must be a ${allowZero ? "non-negative" : "positive"} integer milli-unit quantity`);
  }
}
function assertPieceRule(item: InventoryItem, qtyMilli: number) {
  if (item.baseUnit === "pcs" && !item.allowFractionalPieces && qtyMilli % 1000 !== 0) {
    throw new Error(`Fractional pieces are not allowed for ${item.name}`);
  }
}
function items(pos: PosState): InventoryItem[] { return (pos.inventoryItems ??= []); }
function movements(pos: PosState): StockMovement[] { return (pos.stockMovements ??= []); }
function findItem(pos: PosState, workspaceId: string, itemId: string): InventoryItem {
  const it = items(pos).find((x) => x.id === itemId && x.workspaceId === workspaceId);
  if (!it) throw new Error("Inventory item not found in this workspace");
  return it;
}
function findSupplier(pos: PosState, workspaceId: string, supplierId: string) {
  const s = pos.suppliers.find((x) => x.id === supplierId && x.workspaceId === workspaceId);
  if (!s) throw new Error("Supplier not found in this workspace");
  if (s.archivedAt) throw new Error("Supplier is archived");
  return s;
}
function audit(ledger: LedgerState, workspaceId: string, actorId: string,
  action: string, entityType: string, entityId: string, detail: string) {
  ledger.audit.push({ id: uid("aud"), workspaceId, actorId, action, entityType, entityId, detail, createdAt: now() });
}
/** Idempotency registry shared with ledger (ORB-005 pattern). Returns existing resultId. */
function idempotentReplay(ledger: LedgerState, workspaceId: string, key: string,
  operation: string, payload: unknown): string | null {
  if (!key.trim()) throw new Error("Idempotency key is required");
  const hash = payloadFingerprint("inventory", payload as Record<string, unknown>);
  const prior = (ledger.idempotencyRecords ?? []).find(
    (r) => r.workspaceId === workspaceId && r.key === key && r.operation === operation);
  if (prior) {
    if (prior.payloadHash !== hash) throw new Error("Idempotency key reused with a different payload");
    return prior.resultId;
  }
  return null;
}
function recordIdempotent(ledger: LedgerState, workspaceId: string, key: string,
  operation: string, payload: unknown, resultId: string) {
  (ledger.idempotencyRecords ??= []).push(
    { workspaceId, key, operation, payloadHash: payloadFingerprint("inventory", payload as Record<string, unknown>), resultId });
}

/** Standard same-dimension units. Cross-dimension needs an explicit item conversion. */
const STANDARD: Record<string, { dimension: Dimension; num: number; den: number }> = {
  g: { dimension: "mass", num: 1, den: 1 }, kg: { dimension: "mass", num: 1000, den: 1 },
  ml: { dimension: "volume", num: 1, den: 1 }, l: { dimension: "volume", num: 1000, den: 1 },
  litre: { dimension: "volume", num: 1000, den: 1 }, liter: { dimension: "volume", num: 1000, den: 1 },
  pcs: { dimension: "count", num: 1, den: 1 }, pc: { dimension: "count", num: 1, den: 1 },
  dozen: { dimension: "count", num: 12, den: 1 },
};
/**
 * Convert a purchase quantity (milli purchase-units) to milli base-units,
 * exact rational arithmetic (BigInt). Rejects inexact conversions and
 * incompatible dimensions without an explicit item-specific conversion.
 */
export function convertToBaseMilli(item: InventoryItem, purchaseQtyMilli: number, unitLabel: string): number {
  assertQtyMilli(purchaseQtyMilli, "purchase quantity");
  const label = unitLabel.trim().toLowerCase();
  const explicit = item.conversions.find((c) => c.unitLabel.toLowerCase() === label);
  let num: number, den: number;
  if (explicit) { num = explicit.numerator; den = explicit.denominator; }
  else {
    const std = STANDARD[label];
    if (!std) throw new Error(`Unknown unit "${unitLabel}" for ${item.name}; add an item-specific conversion`);
    if (std.dimension !== BASE_DIMENSION[item.baseUnit]) {
      throw new Error(`Unit "${unitLabel}" (${std.dimension}) is incompatible with ${item.baseUnit} (${BASE_DIMENSION[item.baseUnit]}) without an explicit conversion`);
    }
    num = std.num; den = std.den;
  }
  const base = BigInt(purchaseQtyMilli) * BigInt(num);
  if (base % BigInt(den) !== 0n) throw new Error("Conversion is not exact in milli-base-units");
  const out = Number(base / BigInt(den));
  if (!Number.isSafeInteger(out)) throw new Error("Converted quantity overflow");
  assertPieceRule(item, out);
  return out;
}
/** Exact line goods value: purchaseQtyMilli/1000 units × price per unit, half-up once. */
function lineGoodsPaise(purchaseQtyMilli: number, unitPricePaise: Paise): Paise {
  assertPaise(unitPricePaise, "unit price");
  if (unitPricePaise < 0) throw new Error("Unit price cannot be negative");
  const num = BigInt(purchaseQtyMilli) * BigInt(unitPricePaise);
  const q = num / 1000n, r = num % 1000n;
  return Number(q + (r * 2n >= 1000n ? 1n : 0n));
}
/** WAC consumption cost: round_half_up(value × qty / onHand); final unit takes residual. */
export function wacCostPaise(item: Pick<InventoryItem, "onHandMilli" | "valuePaise">, qtyMilli: number): Paise {
  assertQtyMilli(qtyMilli, "quantity");
  if (qtyMilli > item.onHandMilli) throw new Error("Insufficient stock (negative inventory is not permitted)");
  if (qtyMilli === item.onHandMilli) return item.valuePaise; // residual rule: zero qty ⇒ zero value
  const num = BigInt(item.valuePaise) * BigInt(qtyMilli);
  const den = BigInt(item.onHandMilli);
  const q = num / den, r = num % den;
  return Number(q + (r * 2n >= den ? 1n : 0n));
}
/** Round-half-up(a × b / den) in exact BigInt arithmetic; inputs non-negative. */
function proportionalMilli(a: number, b: number, den: number): number {
  if (a === 0 || b === 0) return 0;
  const num = BigInt(a) * BigInt(b), d = BigInt(den);
  return Number(num / d + ((num % d) * 2n >= d ? 1n : 0n));
}
/**
 * Uncosted pool of an item. Legacy state without the field derives it:
 * a flagged item, or zero known value with stock on hand, is treated as
 * fully uncosted (conservative — margins stay honest); otherwise 0.
 */
export function uncostedQtyMilliOf(
  item: Pick<InventoryItem, "onHandMilli" | "valuePaise" | "uncosted" | "uncostedQtyMilli">,
): number {
  if (item.uncostedQtyMilli !== undefined) {
    return Math.min(Math.max(0, item.uncostedQtyMilli), Math.max(0, item.onHandMilli));
  }
  if (item.onHandMilli <= 0) return 0;
  return item.uncosted || item.valuePaise === 0 ? item.onHandMilli : 0;
}
/** Costed share of a quantity in basis points (10000 = fully costed); null when qty is 0. */
export function costCoverageBps(qtyMilli: number, uncostedQtyMilli: number): number | null {
  if (qtyMilli <= 0) return null;
  const costed = Math.min(qtyMilli, Math.max(0, qtyMilli - uncostedQtyMilli));
  return proportionalMilli(costed, 10000, qtyMilli);
}
function postMovement(pos: PosState, item: InventoryItem, m: Omit<StockMovement, "id" | "createdAt" | "workspaceId" | "itemId">): StockMovement {
  const nextQty = item.onHandMilli + m.qtyMilli;
  const nextValue = item.valuePaise + m.valuePaise;
  if (nextQty < 0) throw new Error(`Negative inventory is not permitted for ${item.name}`);
  if (nextValue < 0) throw new Error(`Negative inventory value is not permitted for ${item.name}`);
  if (nextQty === 0 && nextValue !== 0) throw new Error(`Zero quantity cannot retain inventory value for ${item.name}`);
  assertPieceRule(item, Math.abs(m.qtyMilli));
  // Uncosted-pool transition (Stage B closure). Default rules:
  //  in  (qty > 0, value <= 0): zero-value stock joins the pool in full;
  //  in  (qty > 0, value > 0):  valued stock NEVER clears the pool;
  //  out (qty < 0):             pool depletes proportionally to the share
  //                             of on-hand leaving (WAC blending; the
  //                             final depletion takes the whole residual);
  //  value-only (qty = 0):      pool unchanged (a value correction does
  //                             not reclassify quantity coverage).
  // Callers with an exact pool delta (receipt-linked reversal/return,
  // movement reversal, refund restock, credit-note stock removal) pass
  // uncostedQtyMilli explicitly; it is clamped so the pool always stays
  // within [0, onHand].
  const poolBefore = uncostedQtyMilliOf(item);
  let poolDelta: number;
  if (m.uncostedQtyMilli !== undefined) {
    if (!Number.isSafeInteger(m.uncostedQtyMilli)) {
      throw new Error("Uncosted quantity delta must be an integer milli-unit quantity");
    }
    poolDelta = m.uncostedQtyMilli;
  } else if (m.qtyMilli > 0) {
    poolDelta = m.valuePaise > 0 ? 0 : m.qtyMilli;
  } else if (m.qtyMilli < 0) {
    const outQty = -m.qtyMilli;
    poolDelta = -(outQty >= item.onHandMilli
      ? poolBefore
      : Math.min(poolBefore, proportionalMilli(poolBefore, outQty, item.onHandMilli)));
  } else {
    poolDelta = 0;
  }
  const poolAfter = Math.min(nextQty, Math.max(0, poolBefore + poolDelta));
  poolDelta = poolAfter - poolBefore;
  const movement: StockMovement = { ...m, uncostedQtyMilli: poolDelta,
    id: uid("mov"), workspaceId: item.workspaceId, itemId: item.id, createdAt: now() };
  item.onHandMilli = nextQty; item.valuePaise = nextValue; item.updatedAt = now();
  item.uncostedQtyMilli = poolAfter;
  item.uncosted = poolAfter > 0;
  movements(pos).push(movement);
  return movement;
}
/**
 * Stage B internal posting primitive shared with checkout/refund wiring in
 * index.ts. Callers must operate on a cloned PosState (atomicity) and have
 * already validated role/availability; invariants are enforced here.
 */
export const postStockMovement = postMovement;
export const findInventoryItem = findItem;
/**
 * Cumulative exact share: round-half-up(component × cumQty / totalQty) in
 * BigInt; cumQty = totalQty returns the full component (final leg takes
 * the residual). Used for ORB-014 supplier returns and refund COGS restore.
 */
export function cumulativeSharePaise(componentPaise: Paise, cumQty: number, totalQty: number): Paise {
  assertPaise(componentPaise, "component");
  if (componentPaise < 0) throw new Error("Component cannot be negative");
  if (!Number.isSafeInteger(cumQty) || !Number.isSafeInteger(totalQty)
      || cumQty < 0 || totalQty <= 0 || cumQty > totalQty) {
    throw new Error("Cumulative share quantities are invalid");
  }
  if (cumQty === totalQty) return componentPaise;
  const num = BigInt(componentPaise) * BigInt(cumQty);
  const den = BigInt(totalQty);
  return Number((2n * num + den) / (2n * den)); // round half-up, exact
}

// ---------------------------------------------------------------- items
export interface InventoryItemInput {
  workspaceId: string; name: string; sku?: string | null; kind: InventoryKind;
  baseUnit: BaseUnit; reorderLevelMilli?: number | null; parLevelMilli?: number | null;
  allowFractionalPieces?: boolean; productId?: string | null;
  /** @deprecated Ignored: the flag is derived from the uncosted pool (pool > 0). */
  uncosted?: boolean;
  conversions?: UnitConversion[]; actorId: string; role: Role;
}
export function createInventoryItem(pos: PosState, ledger: LedgerState, input: InventoryItemInput) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  const name = input.name.trim();
  if (!name || name.length > 160) throw new Error("Item name is required (max 160 chars)");
  for (const c of input.conversions ?? []) validateConversion(c);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (items(nextPos).some((x) => x.workspaceId === input.workspaceId && !x.archivedAt
      && x.name.toLowerCase() === name.toLowerCase())) {
    throw new Error("An active inventory item with this name already exists");
  }
  const item: InventoryItem = {
    id: uid("inv"), workspaceId: input.workspaceId, name, sku: input.sku ?? null,
    kind: input.kind, baseUnit: input.baseUnit, onHandMilli: 0, valuePaise: 0,
    reorderLevelMilli: input.reorderLevelMilli ?? null, parLevelMilli: input.parLevelMilli ?? null,
    allowFractionalPieces: !!input.allowFractionalPieces, productId: input.productId ?? null,
    // Pool starts empty; the flag is derived (pool > 0), so a bare
    // `uncosted: true` input with no stock does not set it. Zero-value
    // opening/receipt movements grow the pool and set the flag.
    uncostedQtyMilli: 0, uncosted: false,
    conversions: input.conversions ?? [], archivedAt: null,
    createdBy: input.actorId, createdAt: now(), updatedAt: now(),
  };
  items(nextPos).push(item);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.inventory_item_created", "inventory_item", item.id, name);
  return { pos: nextPos, ledger: nextLedger, item };
}
function validateConversion(c: UnitConversion) {
  if (!c.unitLabel.trim()) throw new Error("Conversion unit label is required");
  if (!Number.isSafeInteger(c.numerator) || c.numerator <= 0
      || !Number.isSafeInteger(c.denominator) || c.denominator <= 0) {
    throw new Error("Conversion numerator/denominator must be positive integers");
  }
}
export function addUnitConversion(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; itemId: string; conversion: UnitConversion; actorId: string; role: Role;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  validateConversion(input.conversion);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  const item = findItem(nextPos, input.workspaceId, input.itemId);
  if (item.conversions.some((c) => c.unitLabel.toLowerCase() === input.conversion.unitLabel.toLowerCase())) {
    throw new Error("Conversion already exists for this unit");
  }
  item.conversions.push(input.conversion); item.updatedAt = now();
  audit(nextLedger, input.workspaceId, input.actorId, "pos.inventory_conversion_added", "inventory_item", item.id, input.conversion.unitLabel);
  return { pos: nextPos, ledger: nextLedger, item };
}
export function setInventoryItemArchived(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; itemId: string; archived: boolean; actorId: string; role: Role;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  const item = findItem(nextPos, input.workspaceId, input.itemId);
  item.archivedAt = input.archived ? now() : null; item.updatedAt = now();
  audit(nextLedger, input.workspaceId, input.actorId,
    input.archived ? "pos.inventory_item_archived" : "pos.inventory_item_restored",
    "inventory_item", item.id, item.name);
  return { pos: nextPos, ledger: nextLedger, item };
}

/** Opening stock at manager-entered cost. No expense, no payable (cutover). */
export function postOpeningStock(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; itemId: string; qtyMilli: number; valuePaise: Paise;
  businessDate: string; reason: string; actorId: string; role: Role; idempotencyKey: string;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.businessDate, "business date");
  assertQtyMilli(input.qtyMilli, "opening quantity"); assertPaise(input.valuePaise, "opening value");
  if (input.valuePaise < 0) throw new Error("Opening value cannot be negative");
  if (!input.reason.trim()) throw new Error("Opening stock reason/source is required");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "opening_stock", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) return { pos: nextPos, ledger: nextLedger, movement: movements(nextPos).find((m) => m.id === replay)!, duplicate: true };
  const item = findItem(nextPos, input.workspaceId, input.itemId);
  const movement = postMovement(nextPos, item, {
    type: "opening", qtyMilli: input.qtyMilli, valuePaise: input.valuePaise,
    businessDate: input.businessDate, reason: input.reason.trim(), actorId: input.actorId,
    sourceType: "opening", sourceId: null, reversalOfId: null, idempotencyKey: input.idempotencyKey,
  });
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "opening_stock", payload, movement.id);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.inventory_opening", "inventory_item", item.id, input.reason.trim());
  return { pos: nextPos, ledger: nextLedger, movement, duplicate: false };
}

/** Reason-based adjustment at WAC (in: at avg or supplied unit value; out: at avg). */
export function adjustInventoryItem(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; itemId: string; deltaQtyMilli: number;
  /** Required when adding to zero stock (no average exists). */
  addedValuePaise?: Paise; businessDate: string; reason: string;
  actorId: string; role: Role; idempotencyKey: string;
  kind?: "adjustment" | "count_variance";
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.businessDate, "business date");
  if (!Number.isSafeInteger(input.deltaQtyMilli) || input.deltaQtyMilli === 0) {
    throw new Error("Adjustment quantity must be a non-zero integer");
  }
  if (!input.reason.trim()) throw new Error("Adjustment reason is required");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "inventory_adjustment", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) return { pos: nextPos, ledger: nextLedger, movement: movements(nextPos).find((m) => m.id === replay)!, duplicate: true };
  const item = findItem(nextPos, input.workspaceId, input.itemId);
  let value: Paise;
  if (input.deltaQtyMilli < 0) value = -wacCostPaise(item, -input.deltaQtyMilli);
  else if (item.onHandMilli > 0) {
    // Value-in at current average, exact rational half-up.
    const num = BigInt(item.valuePaise) * BigInt(input.deltaQtyMilli);
    const den = BigInt(item.onHandMilli);
    value = Number(num / den + ((num % den) * 2n >= den ? 1n : 0n));
  } else {
    if (input.addedValuePaise === undefined) throw new Error("addedValuePaise is required when adjusting into zero stock");
    assertPaise(input.addedValuePaise, "added value");
    if (input.addedValuePaise < 0) throw new Error("Added value cannot be negative");
    value = input.addedValuePaise;
  }
  const movement = postMovement(nextPos, item, {
    type: input.kind ?? "adjustment", qtyMilli: input.deltaQtyMilli, valuePaise: value,
    businessDate: input.businessDate, reason: input.reason.trim(), actorId: input.actorId,
    sourceType: input.kind ?? "adjustment", sourceId: null, reversalOfId: null,
    idempotencyKey: input.idempotencyKey,
  });
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "inventory_adjustment", payload, movement.id);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.inventory_adjusted", "inventory_item", item.id, input.reason.trim());
  return { pos: nextPos, ledger: nextLedger, movement, duplicate: false };
}

/**
 * Physical count (one-shot form of the stock-count session): variance =
 * counted − expectedMilliAtStart (the snapshot taken when counting
 * started; defaults to current on-hand for an immediate count). The
 * variance delta is applied to CURRENT on-hand, so sales/receipts/
 * adjustments between count start and posting are preserved rather than
 * reclassified as shrinkage/surplus. The intervening delta
 * (current − expected at start) is reported. If applying the variance
 * would drive stock negative the count is stale and is rejected —
 * recount instead of posting.
 */
export function postStockCount(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; itemId: string; countedQtyMilli: number;
  expectedMilliAtStart?: number;
  addedValuePaise?: Paise; businessDate: string; reason: string;
  actorId: string; role: Role; idempotencyKey: string;
}) {
  assertQtyMilli(input.countedQtyMilli, "counted quantity", true);
  if (input.expectedMilliAtStart !== undefined) {
    assertQtyMilli(input.expectedMilliAtStart, "expected quantity at count start", true);
  }
  const item = findItem(pos, input.workspaceId, input.itemId);
  const expected = input.expectedMilliAtStart ?? item.onHandMilli;
  const delta = input.countedQtyMilli - expected;
  const interveningDeltaMilli = item.onHandMilli - expected;
  if (item.onHandMilli + delta < 0) {
    throw new Error(
      `Stale stock count for ${item.name}: variance ${delta} milli applied to current `
      + `${item.onHandMilli} milli would go negative (intervening delta ${interveningDeltaMilli} milli) — recount`);
  }
  if (delta === 0) {
    return { pos, ledger, movement: null, varianceQtyMilli: 0, interveningDeltaMilli, duplicate: false };
  }
  const { expectedMilliAtStart: _expected, ...rest } = input;
  const r = adjustInventoryItem(pos, ledger, { ...rest, deltaQtyMilli: delta, kind: "count_variance" });
  return { ...r, varianceQtyMilli: delta, interveningDeltaMilli };
}

/** Value-only correction (e.g. purchase-price variance after consumption). */
export function postInventoryValueAdjustment(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; itemId: string; deltaValuePaise: Paise;
  businessDate: string; reason: string; actorId: string; role: Role; idempotencyKey: string;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.businessDate, "business date"); assertPaise(input.deltaValuePaise, "value adjustment");
  if (input.deltaValuePaise === 0) throw new Error("Value adjustment cannot be zero");
  if (!input.reason.trim()) throw new Error("Value adjustment reason is required");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "value_adjustment", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) return { pos: nextPos, ledger: nextLedger, movement: movements(nextPos).find((m) => m.id === replay)!, duplicate: true };
  const item = findItem(nextPos, input.workspaceId, input.itemId);
  if (item.onHandMilli === 0) throw new Error("Cannot adjust value of zero-quantity stock");
  const movement = postMovement(nextPos, item, {
    type: "value_adjustment", qtyMilli: 0, valuePaise: input.deltaValuePaise,
    businessDate: input.businessDate, reason: input.reason.trim(), actorId: input.actorId,
    sourceType: "value_adjustment", sourceId: null, reversalOfId: null, idempotencyKey: input.idempotencyKey,
  });
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "value_adjustment", payload, movement.id);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.inventory_value_adjusted", "inventory_item", item.id, input.reason.trim());
  return { pos: nextPos, ledger: nextLedger, movement, duplicate: false };
}

/**
 * WAC consumption primitive (Stage A costing proof; Stage B wires this into
 * checkout/recipes/wastage). Removes qty at current average, residual-safe.
 */
export function consumeAtWac(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; itemId: string; qtyMilli: number; businessDate: string;
  reason: string; actorId: string; role: Role; idempotencyKey: string;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.businessDate, "business date");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "consumption", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) {
    const m = movements(nextPos).find((x) => x.id === replay)!;
    return { pos: nextPos, ledger: nextLedger, movement: m, costPaise: -m.valuePaise,
      knownCostPaise: -m.valuePaise, uncostedQtyMilli: -(m.uncostedQtyMilli ?? 0), duplicate: true };
  }
  const item = findItem(nextPos, input.workspaceId, input.itemId);
  const cost = wacCostPaise(item, input.qtyMilli);
  const movement = postMovement(nextPos, item, {
    type: "consumption", qtyMilli: -input.qtyMilli, valuePaise: -cost,
    businessDate: input.businessDate, reason: input.reason, actorId: input.actorId,
    sourceType: "consumption", sourceId: null, reversalOfId: null, idempotencyKey: input.idempotencyKey,
  });
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "consumption", payload, movement.id);
  // costPaise is the KNOWN cost removed; uncostedQtyMilli is the share of
  // the quantity whose cost basis was unknown (contributes 0 known cost).
  return { pos: nextPos, ledger: nextLedger, movement, costPaise: cost,
    knownCostPaise: cost, uncostedQtyMilli: -(movement.uncostedQtyMilli ?? 0), duplicate: false };
}

// ---------------------------------------------------------------- purchase orders
export interface PurchaseOrderLineInput {
  itemId: string; purchaseQtyMilli: number; purchaseUnit: string;
  unitPricePaisePerPurchaseUnit: Paise; taxBps?: number;
}
export function createPurchaseOrder(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; supplierId: string; orderedOn: string; expectedOn?: string | null;
  notes?: string; lines: PurchaseOrderLineInput[]; send?: boolean;
  actorId: string; role: Role; idempotencyKey: string;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.orderedOn, "ordered date");
  if (!input.lines.length) throw new Error("Purchase order needs at least one line");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "purchase_order", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) return { pos: nextPos, ledger: nextLedger, order: (nextPos.purchaseOrders ?? []).find((o) => o.id === replay)!, duplicate: true };
  findSupplier(nextPos, input.workspaceId, input.supplierId);
  const poItems: PurchaseOrderItem[] = input.lines.map((l) => {
    const item = findItem(nextPos, input.workspaceId, l.itemId);
    if (item.archivedAt) throw new Error(`Item ${item.name} is archived`);
    return {
      id: uid("poi"), itemId: l.itemId, descriptionSnapshot: item.name,
      orderedQtyMilli: convertToBaseMilli(item, l.purchaseQtyMilli, l.purchaseUnit),
      purchaseQtyMilli: l.purchaseQtyMilli, purchaseUnit: l.purchaseUnit,
      unitPricePaisePerPurchaseUnit: l.unitPricePaisePerPurchaseUnit,
      taxBps: l.taxBps ?? 0,
      lineTotalPaise: lineGoodsPaise(l.purchaseQtyMilli, l.unitPricePaisePerPurchaseUnit),
      receivedQtyMilli: 0,
    };
  });
  const seq = nextPos.nextPurchaseOrderSeq ?? 1;
  nextPos.nextPurchaseOrderSeq = seq + 1;
  const order: PurchaseOrder = {
    id: uid("po"), workspaceId: input.workspaceId, supplierId: input.supplierId,
    poNumber: `PO-${String(seq).padStart(6, "0")}`,
    status: input.send ? "sent" : "draft", orderedOn: input.orderedOn,
    expectedOn: input.expectedOn ?? null, notes: input.notes ?? "",
    items: poItems, createdBy: input.actorId, idempotencyKey: input.idempotencyKey,
    payloadHash: payloadFingerprint("inventory", payload as Record<string, unknown>), createdAt: now(),
  };
  (nextPos.purchaseOrders ??= []).push(order);
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "purchase_order", payload, order.id);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.purchase_order_created", "purchase_order", order.id, order.poNumber);
  return { pos: nextPos, ledger: nextLedger, order, duplicate: false };
}
export function setPurchaseOrderStatus(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; orderId: string; status: "sent" | "cancelled" | "closed";
  reason?: string; actorId: string; role: Role;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  const order = (nextPos.purchaseOrders ?? []).find((o) => o.id === input.orderId && o.workspaceId === input.workspaceId);
  if (!order) throw new Error("Purchase order not found in this workspace");
  const anyReceived = order.items.some((i) => i.receivedQtyMilli > 0);
  if (input.status === "sent" && order.status !== "draft") throw new Error("Only a draft purchase order can be sent");
  if (input.status === "cancelled" && anyReceived) throw new Error("Cannot cancel after receipt; close with a reason instead");
  if (input.status === "closed" && !input.reason?.trim()) throw new Error("Closing a purchase order requires a reason");
  if (["cancelled", "closed"].includes(order.status)) throw new Error(`Purchase order is already ${order.status}`);
  order.status = input.status; order.closeReason = input.reason?.trim() || null;
  audit(nextLedger, input.workspaceId, input.actorId, `pos.purchase_order_${input.status}`, "purchase_order", order.id, input.reason ?? order.poNumber);
  return { pos: nextPos, ledger: nextLedger, order };
}

// ---------------------------------------------------------------- goods receipt
export interface GoodsReceiptLineInput {
  itemId: string; poItemId?: string | null;
  purchaseQtyMilli: number; purchaseUnit: string;
  unitPricePaisePerPurchaseUnit: Paise; taxBps?: number;
}
export function postGoodsReceipt(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; supplierId: string; purchaseOrderId?: string | null;
  supplierInvoiceRef?: string; receivedOn: string;
  lines: GoodsReceiptLineInput[]; discountPaise?: Paise; deliveryChargePaise?: Paise;
  taxTreatment?: PurchaseTaxTreatment; directPurchaseReason?: string;
  overReceiptOverrideReason?: string;
  actorId: string; role: Role; idempotencyKey: string;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.receivedOn, "received date");
  if (!input.lines.length) throw new Error("Goods receipt needs at least one line");
  const discount = input.discountPaise ?? 0, delivery = input.deliveryChargePaise ?? 0;
  assertPaise(discount, "discount"); assertPaise(delivery, "delivery charge");
  if (discount < 0 || delivery < 0) throw new Error("Discount/delivery cannot be negative");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "goods_receipt", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) return { pos: nextPos, ledger: nextLedger, receipt: (nextPos.goodsReceipts ?? []).find((r) => r.id === replay)!, duplicate: true };
  const supplier = findSupplier(nextPos, input.workspaceId, input.supplierId);
  let order: PurchaseOrder | undefined;
  if (input.purchaseOrderId) {
    order = (nextPos.purchaseOrders ?? []).find((o) => o.id === input.purchaseOrderId && o.workspaceId === input.workspaceId);
    if (!order) throw new Error("Purchase order not found in this workspace");
    if (order.supplierId !== input.supplierId) throw new Error("Purchase order supplier does not match receipt supplier");
    if (!["sent", "partially_received"].includes(order.status)) {
      throw new Error(`Purchase order is ${order.status}; goods cannot be received against it`);
    }
  } else if (!input.directPurchaseReason?.trim()) {
    throw new Error("Direct purchase without a purchase order requires a reason");
  }
  // Resolve lines (conversion + goods value) before mutating anything.
  const resolved = input.lines.map((l) => {
    const item = findItem(nextPos, input.workspaceId, l.itemId);
    if (item.archivedAt) throw new Error(`Item ${item.name} is archived`);
    const qtyMilli = convertToBaseMilli(item, l.purchaseQtyMilli, l.purchaseUnit);
    let poItem: PurchaseOrderItem | undefined;
    if (order) {
      poItem = l.poItemId
        ? order.items.find((i) => i.id === l.poItemId)
        : order.items.find((i) => i.itemId === l.itemId);
      if (!poItem) throw new Error(`Receipt line for ${item.name} is not on the purchase order`);
      if (poItem.itemId !== l.itemId) throw new Error("Receipt line item does not match purchase order line");
    }
    return { l, item, qtyMilli, poItem, goods: lineGoodsPaise(l.purchaseQtyMilli, l.unitPricePaisePerPurchaseUnit) };
  });
  // Over-receipt: aggregate per PO line incl. prior receipts.
  if (order) {
    const agg = new Map<string, number>();
    for (const r of resolved) agg.set(r.poItem!.id, (agg.get(r.poItem!.id) ?? 0) + r.qtyMilli);
    for (const [poItemId, qty] of agg) {
      const poItem = order.items.find((i) => i.id === poItemId)!;
      if (poItem.receivedQtyMilli + qty > poItem.orderedQtyMilli && !input.overReceiptOverrideReason?.trim()) {
        throw new Error(`Over-receipt for ${poItem.descriptionSnapshot} requires an override reason`);
      }
    }
  }
  const goodsTotal = resolved.reduce((s, r) => s + r.goods, 0);
  if (discount > goodsTotal) throw new Error("Purchase discount exceeds goods value");
  if (resolved.some((r) => r.goods === 0) && !input.directPurchaseReason?.trim()
      && !input.overReceiptOverrideReason?.trim()) {
    // Zero-value (free sample) lines must be explained; reuse reason fields.
    throw new Error("Zero-value receipt lines (free samples) require a reason");
  }
  const discountAlloc = allocateProportional(discount, resolved.map((r) => r.goods));
  // Delivery allocated by discounted line value; zero-goods receipt: all to first line deterministically.
  const deliveryBase = resolved.map((r, i) => r.goods - discountAlloc[i]);
  const deliveryAlloc = deliveryBase.some((v) => v > 0)
    ? allocateProportional(delivery, deliveryBase)
    : resolved.map((_, i) => (i === 0 ? delivery : 0));
  const taxTreatment = input.taxTreatment ?? "included_in_cost";
  const receiptId = uid("gr");
  const receiptItems: GoodsReceiptItem[] = resolved.map((r, i) => {
    const taxable = r.goods - discountAlloc[i];
    const tax = percentOf(taxable, r.l.taxBps ?? 0);
    const inventoryValue = taxable + deliveryAlloc[i] + (taxTreatment === "included_in_cost" ? tax : 0);
    const payable = taxable + deliveryAlloc[i] + tax;
    const movement = postMovement(nextPos, r.item, {
      type: "receipt", qtyMilli: r.qtyMilli, valuePaise: inventoryValue,
      businessDate: input.receivedOn, reason: input.supplierInvoiceRef?.trim() || "goods receipt",
      actorId: input.actorId, sourceType: "goods_receipt", sourceId: receiptId,
      reversalOfId: null, idempotencyKey: `${input.idempotencyKey}:${i}`,
    });
    if (r.poItem) r.poItem.receivedQtyMilli += r.qtyMilli;
    return {
      id: uid("gri"), itemId: r.item.id, poItemId: r.poItem?.id ?? null,
      receivedQtyMilli: r.qtyMilli, purchaseQtyMilli: r.l.purchaseQtyMilli,
      purchaseUnit: r.l.purchaseUnit,
      unitPricePaisePerPurchaseUnit: r.l.unitPricePaisePerPurchaseUnit,
      taxBps: r.l.taxBps ?? 0, goodsPaise: r.goods,
      discountAllocatedPaise: discountAlloc[i], deliveryAllocatedPaise: deliveryAlloc[i],
      taxPaise: tax, inventoryValuePaise: inventoryValue, payablePaise: payable,
      movementId: movement.id,
    };
  });
  if (order) {
    order.status = order.items.every((i) => i.receivedQtyMilli >= i.orderedQtyMilli)
      ? "received" : "partially_received";
  }
  const terms = supplier.paymentTermsDays ?? 0;
  const due = new Date(input.receivedOn + "T00:00:00Z");
  due.setUTCDate(due.getUTCDate() + terms);
  const receipt: GoodsReceipt = {
    id: receiptId, workspaceId: input.workspaceId, supplierId: input.supplierId,
    purchaseOrderId: input.purchaseOrderId ?? null,
    supplierInvoiceRef: input.supplierInvoiceRef?.trim() ?? "",
    receivedOn: input.receivedOn, dueOn: due.toISOString().slice(0, 10),
    paymentTermsDaysSnapshot: terms, taxTreatment,
    discountPaise: discount, deliveryChargePaise: delivery,
    goodsPaise: goodsTotal, taxPaise: receiptItems.reduce((s, i) => s + i.taxPaise, 0),
    totalPayablePaise: receiptItems.reduce((s, i) => s + i.payablePaise, 0),
    status: "posted", overReceiptOverrideReason: input.overReceiptOverrideReason?.trim() || null,
    items: receiptItems, receivedBy: input.actorId,
    idempotencyKey: input.idempotencyKey, payloadHash: payloadFingerprint("inventory", payload as Record<string, unknown>), createdAt: now(),
  };
  (nextPos.goodsReceipts ??= []).push(receipt);
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "goods_receipt", payload, receipt.id);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.goods_receipt_posted", "goods_receipt", receipt.id,
    `${receipt.supplierInvoiceRef || receipt.id} payable ${receipt.totalPayablePaise}`);
  return { pos: nextPos, ledger: nextLedger, receipt, duplicate: false };
}

/**
 * Reverse a goods receipt.
 *
 * ORB-015: if any part of the receipt has already been consumed (on-hand
 * quantity or current value below the original receipt leg), the default
 * reversal is BLOCKED with a clear error — it must never drive stock or
 * value negative. A manager+ may instead pass `controlledCorrection: true`
 * with a reason: per item we remove min(onHand, receiptQty) and value
 * capped at both the current item value and the proportional share of the
 * original receipt value (if that removal zeroes the quantity, the full
 * remaining value is written off so zero quantity never retains value).
 * The residual — original value not removed, or extra value written off —
 * is recorded as `variancePaise` on the receipt plus an audit entry; it is
 * NOT posted as invented inventory/COGS. Zero on-hand records variance
 * only and posts no movement. The payable is removed in full (receipt
 * status reversed) in both paths; variance is an inventory-value
 * correction for manager review, not a supplier claim.
 */
export function reverseGoodsReceipt(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; receiptId: string; businessDate: string; reason: string;
  actorId: string; role: Role; idempotencyKey: string;
  /** Explicit ORB-015 controlled correction after partial consumption. */
  controlledCorrection?: boolean;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.businessDate, "business date");
  if (!input.reason.trim()) throw new Error("Receipt reversal reason is required");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "goods_receipt_reversal", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) return { pos: nextPos, ledger: nextLedger, receipt: (nextPos.goodsReceipts ?? []).find((r) => r.id === replay)!, duplicate: true };
  const receipt = (nextPos.goodsReceipts ?? []).find((r) => r.id === input.receiptId && r.workspaceId === input.workspaceId);
  if (!receipt) throw new Error("Goods receipt not found in this workspace");
  if (receipt.status === "reversed") throw new Error("Goods receipt is already reversed");
  // Aggregate receipt legs per item (a receipt may repeat an item).
  const legs = new Map<string, { qtyMilli: number; valuePaise: Paise; movementId: string; uncostedQtyMilli: number }>();
  for (const line of receipt.items) {
    const leg = legs.get(line.itemId)
      ?? { qtyMilli: 0, valuePaise: 0, movementId: line.movementId, uncostedQtyMilli: 0 };
    leg.qtyMilli += line.receivedQtyMilli; leg.valuePaise += line.inventoryValuePaise;
    // Zero-value receipt lines entered the uncosted pool; reversing them
    // removes exactly that pool quantity (valued lines never touched it).
    if (line.inventoryValuePaise === 0) leg.uncostedQtyMilli += line.receivedQtyMilli;
    legs.set(line.itemId, leg);
  }
  const resolved = [...legs.entries()].map(([itemId, leg]) => ({
    item: findItem(nextPos, input.workspaceId, itemId), leg,
  }));
  const partiallyConsumed = resolved.some(({ item, leg }) =>
    item.onHandMilli < leg.qtyMilli || item.valuePaise < leg.valuePaise
    || (item.onHandMilli === leg.qtyMilli && item.valuePaise !== leg.valuePaise));
  if (partiallyConsumed && !input.controlledCorrection) {
    const names = resolved.filter(({ item, leg }) => item.onHandMilli < leg.qtyMilli || item.valuePaise < leg.valuePaise)
      .map(({ item }) => item.name).join(", ");
    throw new Error(
      `Negative inventory is not permitted: receipt has been partially consumed (${names || "value changed"}) — `
      + "reversal blocked. Use a controlled correction (manager+, explicit flag and reason) to record the variance.");
  }
  let variancePaise = 0;
  for (const { item, leg } of resolved) {
    if (!input.controlledCorrection || !partiallyConsumed) {
      postMovement(nextPos, item, {
        type: "receipt_reversal", qtyMilli: -leg.qtyMilli, valuePaise: -leg.valuePaise,
        uncostedQtyMilli: -leg.uncostedQtyMilli,
        businessDate: input.businessDate, reason: input.reason.trim(), actorId: input.actorId,
        sourceType: "goods_receipt", sourceId: receipt.id, reversalOfId: leg.movementId,
        idempotencyKey: `${input.idempotencyKey}:${item.id}`,
      });
      continue;
    }
    const removeQty = Math.min(item.onHandMilli, leg.qtyMilli);
    if (removeQty === 0) { variancePaise += leg.valuePaise; continue; } // variance only, no invented value
    const proportionalShare = cumulativeSharePaise(leg.valuePaise, removeQty, leg.qtyMilli);
    // Zeroing the quantity must zero the value (invariant); otherwise cap
    // at current value and at the proportional original share.
    const removeValue = removeQty === item.onHandMilli
      ? item.valuePaise
      : Math.min(item.valuePaise, proportionalShare);
    variancePaise += leg.valuePaise - removeValue;
    postMovement(nextPos, item, {
      type: "receipt_reversal", qtyMilli: -removeQty, valuePaise: -removeValue,
      // Pool share of the removed quantity, proportional to the leg.
      uncostedQtyMilli: -cumulativeSharePaise(leg.uncostedQtyMilli, removeQty, leg.qtyMilli),
      businessDate: input.businessDate,
      reason: `Controlled correction: ${input.reason.trim()}`, actorId: input.actorId,
      sourceType: "goods_receipt", sourceId: receipt.id, reversalOfId: leg.movementId,
      idempotencyKey: `${input.idempotencyKey}:${item.id}`,
    });
  }
  receipt.status = "reversed"; receipt.reversalReason = input.reason.trim();
  receipt.variancePaise = variancePaise;
  if (receipt.purchaseOrderId) {
    const order = (nextPos.purchaseOrders ?? []).find((o) => o.id === receipt.purchaseOrderId);
    if (order && ["received", "partially_received"].includes(order.status)) {
      for (const line of receipt.items) {
        const poItem = order.items.find((i) => i.id === line.poItemId);
        if (poItem) poItem.receivedQtyMilli = Math.max(0, poItem.receivedQtyMilli - line.receivedQtyMilli);
      }
      order.status = order.items.some((i) => i.receivedQtyMilli > 0) ? "partially_received" : "sent";
    }
  }
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "goods_receipt_reversal", payload, receipt.id);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.goods_receipt_reversed", "goods_receipt", receipt.id,
    `${input.reason.trim()}${input.controlledCorrection ? ` (controlled correction, variance ${variancePaise} paise)` : ""}`);
  return { pos: nextPos, ledger: nextLedger, receipt, duplicate: false };
}

export function postSupplierReturn(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; supplierId: string; receiptId?: string | null; itemId: string;
  qtyMilli: number; returnedOn: string; reason: string;
  actorId: string; role: Role; idempotencyKey: string;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.returnedOn, "returned date"); assertQtyMilli(input.qtyMilli, "return quantity");
  if (!input.reason.trim()) throw new Error("Supplier return reason is required");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "supplier_return", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) return { pos: nextPos, ledger: nextLedger, supplierReturn: (nextPos.supplierReturns ?? []).find((r) => r.id === replay)!, duplicate: true };
  findSupplier(nextPos, input.workspaceId, input.supplierId);
  const item = findItem(nextPos, input.workspaceId, input.itemId);
  let value: Paise;
  if (input.receiptId) {
    const receipt = (nextPos.goodsReceipts ?? []).find((r) => r.id === input.receiptId && r.workspaceId === input.workspaceId);
    if (!receipt || receipt.supplierId !== input.supplierId || receipt.status !== "posted") {
      throw new Error("Receipt not found for this supplier");
    }
    // ORB-014: aggregate every receipt line for this item, cap the
    // CUMULATIVE returned quantity at the received quantity, and price
    // both legs (payable + inventory) by the cumulative method:
    // round-half-up(component x cumQty / receivedQty) minus prior legs.
    // Any sequence of partial returns therefore sums exactly to the
    // original legs; the final return takes the residual paise.
    const lines = receipt.items.filter((i) => i.itemId === input.itemId);
    if (!lines.length) throw new Error("Item was not on that receipt");
    const receivedQty = lines.reduce((sum, i) => sum + i.receivedQtyMilli, 0);
    const payableTotal = lines.reduce((sum, i) => sum + i.payablePaise, 0);
    const inventoryTotal = lines.reduce((sum, i) => sum + i.inventoryValuePaise, 0);
    const priors = (nextPos.supplierReturns ?? []).filter(
      (r) => r.receiptId === receipt.id && r.itemId === input.itemId);
    const priorQty = priors.reduce((sum, r) => sum + r.qtyMilli, 0);
    const cumQty = priorQty + input.qtyMilli;
    if (cumQty > receivedQty) {
      throw new Error(`Return quantity exceeds received quantity (${priorQty} already returned of ${receivedQty})`);
    }
    const priorPayable = priors.reduce((sum, r) => sum + r.valuePaise, 0);
    // Legacy returns (Stage A) may lack the inventory leg; derive their
    // cumulative share so the sequence still reconciles exactly.
    const priorInventory = priors.some((r) => r.inventoryValuePaise === undefined)
      ? cumulativeSharePaise(inventoryTotal, priorQty, receivedQty)
      : priors.reduce((sum, r) => sum + (r.inventoryValuePaise ?? 0), 0);
    value = cumulativeSharePaise(payableTotal, cumQty, receivedQty) - priorPayable;
    const invValue = cumulativeSharePaise(inventoryTotal, cumQty, receivedQty) - priorInventory;
    if (value < 0 || invValue < 0) throw new Error("Supplier return allocation would be negative — data integrity error");
    // Pool leg: zero-value receipt lines joined the pool; returning them
    // removes their cumulative-exact pool share (valued lines: none).
    const uncostedReceivedQty = lines
      .filter((i) => i.inventoryValuePaise === 0)
      .reduce((sum, i) => sum + i.receivedQtyMilli, 0);
    const uncostedReturned = cumulativeSharePaise(uncostedReceivedQty, cumQty, receivedQty)
      - cumulativeSharePaise(uncostedReceivedQty, priorQty, receivedQty);
    const movement = postMovement(nextPos, item, {
      type: "supplier_return", qtyMilli: -input.qtyMilli, valuePaise: -invValue,
      uncostedQtyMilli: -uncostedReturned,
      businessDate: input.returnedOn, reason: input.reason.trim(), actorId: input.actorId,
      sourceType: "supplier_return", sourceId: receipt.id, reversalOfId: null,
      idempotencyKey: input.idempotencyKey,
    });
    const ret: SupplierReturn = {
      id: uid("sret"), workspaceId: input.workspaceId, supplierId: input.supplierId,
      receiptId: receipt.id, itemId: input.itemId, qtyMilli: input.qtyMilli, valuePaise: value,
      inventoryValuePaise: invValue,
      returnedOn: input.returnedOn, reason: input.reason.trim(), movementId: movement.id,
      actorId: input.actorId, idempotencyKey: input.idempotencyKey,
      payloadHash: payloadFingerprint("inventory", payload as Record<string, unknown>), createdAt: now(),
    };
    (nextPos.supplierReturns ??= []).push(ret);
    recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "supplier_return", payload, ret.id);
    audit(nextLedger, input.workspaceId, input.actorId, "pos.supplier_return", "supplier_return", ret.id, input.reason.trim());
    return { pos: nextPos, ledger: nextLedger, supplierReturn: ret, duplicate: false };
  }
  value = wacCostPaise(item, input.qtyMilli);
  const movement = postMovement(nextPos, item, {
    type: "supplier_return", qtyMilli: -input.qtyMilli, valuePaise: -value,
    businessDate: input.returnedOn, reason: input.reason.trim(), actorId: input.actorId,
    sourceType: "supplier_return", sourceId: null, reversalOfId: null, idempotencyKey: input.idempotencyKey,
  });
  const ret: SupplierReturn = {
    id: uid("sret"), workspaceId: input.workspaceId, supplierId: input.supplierId,
    receiptId: null, itemId: input.itemId, qtyMilli: input.qtyMilli, valuePaise: value,
    inventoryValuePaise: value,
    returnedOn: input.returnedOn, reason: input.reason.trim(), movementId: movement.id,
    actorId: input.actorId, idempotencyKey: input.idempotencyKey,
    payloadHash: payloadFingerprint("inventory", payload as Record<string, unknown>), createdAt: now(),
  };
  (nextPos.supplierReturns ??= []).push(ret);
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "supplier_return", payload, ret.id);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.supplier_return", "supplier_return", ret.id, input.reason.trim());
  return { pos: nextPos, ledger: nextLedger, supplierReturn: ret, duplicate: false };
}

// ---------------------------------------------------------------- payables & payments
/** Open amount per posted receipt: payable − allocations − linked returns. */
export function receiptOpenPaise(pos: PosState, receipt: GoodsReceipt): Paise {
  if (receipt.status === "reversed") return 0;
  const allocated = (pos.supplierPayments ?? [])
    .filter((p) => p.status === "posted")
    .flatMap((p) => p.allocations)
    .filter((a) => a.receiptId === receipt.id)
    .reduce((s, a) => s + a.amountPaise, 0);
  const returned = (pos.supplierReturns ?? [])
    .filter((r) => r.receiptId === receipt.id)
    .reduce((s, r) => s + r.valuePaise, 0);
  return receipt.totalPayablePaise - allocated - returned;
}
/** Outstanding = Σ open receipts − unallocated advances (negative = advance/credit). */
export function supplierOutstandingPaise(pos: PosState, workspaceId: string, supplierId: string): Paise {
  const open = (pos.goodsReceipts ?? [])
    .filter((r) => r.workspaceId === workspaceId && r.supplierId === supplierId)
    .reduce((s, r) => s + receiptOpenPaise(pos, r), 0);
  const advances = (pos.supplierPayments ?? [])
    .filter((p) => p.workspaceId === workspaceId && p.supplierId === supplierId && p.status === "posted")
    .reduce((s, p) => s + p.unallocatedPaise, 0);
  const unlinkedReturns = (pos.supplierReturns ?? [])
    .filter((r) => r.workspaceId === workspaceId && r.supplierId === supplierId && !r.receiptId)
    .reduce((s, r) => s + r.valuePaise, 0);
  return open - advances - unlinkedReturns;
}
/**
 * Directive 008 (ORB-022): ageing separation. Buckets age GROSS open
 * receipts only; unallocated advances and unlinked supplier returns are
 * separate credit components, never netted silently into buckets.
 * Identity: outstanding = grossOpen - unallocatedAdvance - unlinkedReturns
 * (receipt opens are non-negative by allocation/return caps).
 * advancePaise = unallocatedAdvance + unlinkedReturns (total credit),
 * reported even when net outstanding is still positive.
 */
export function supplierAgeing(pos: PosState, workspaceId: string, supplierId: string, asOf: string) {
  assertValidDate(asOf, "as-of date");
  const buckets = { currentPaise: 0, days1To30Paise: 0, days31To60Paise: 0, over60Paise: 0 };
  for (const r of (pos.goodsReceipts ?? []).filter(
    (x) => x.workspaceId === workspaceId && x.supplierId === supplierId && x.status === "posted")) {
    const open = receiptOpenPaise(pos, r);
    if (open <= 0) continue;
    const overdue = Math.floor((Date.parse(asOf) - Date.parse(r.dueOn)) / 86_400_000);
    if (overdue <= 0) buckets.currentPaise += open;
    else if (overdue <= 30) buckets.days1To30Paise += open;
    else if (overdue <= 60) buckets.days31To60Paise += open;
    else buckets.over60Paise += open;
  }
  const grossOpenPaise = buckets.currentPaise + buckets.days1To30Paise
    + buckets.days31To60Paise + buckets.over60Paise;
  const unallocatedAdvancePaise = (pos.supplierPayments ?? [])
    .filter((p) => p.workspaceId === workspaceId && p.supplierId === supplierId && p.status === "posted")
    .reduce((sum, p) => sum + p.unallocatedPaise, 0);
  const unlinkedReturnsPaise = (pos.supplierReturns ?? [])
    .filter((r) => r.workspaceId === workspaceId && r.supplierId === supplierId && !r.receiptId)
    .reduce((sum, r) => sum + r.valuePaise, 0);
  const outstanding = supplierOutstandingPaise(pos, workspaceId, supplierId);
  return { ...buckets, grossOpenPaise, unallocatedAdvancePaise, unlinkedReturnsPaise,
    advancePaise: unallocatedAdvancePaise + unlinkedReturnsPaise,
    netCreditPaise: Math.max(-outstanding, 0), outstandingPaise: outstanding };
}
/** Per-receipt separation: payment allocations vs linked returns (ORB-022). */
export function receiptAgeingComponents(pos: PosState, receipt: GoodsReceipt) {
  const paymentAllocatedPaise = (pos.supplierPayments ?? [])
    .filter((p) => p.status === "posted")
    .flatMap((p) => p.allocations)
    .filter((a) => a.receiptId === receipt.id)
    .reduce((s, a) => s + a.amountPaise, 0);
  const returnedPaise = (pos.supplierReturns ?? [])
    .filter((r) => r.receiptId === receipt.id)
    .reduce((s, r) => s + r.valuePaise, 0);
  return { paymentAllocatedPaise, returnedPaise,
    outstandingPaise: receiptOpenPaise(pos, receipt) };
}

export function postSupplierPayment(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; supplierId: string; paidOn: string; amountPaise: Paise;
  method: SupplierPayment["method"]; accountId: string; referenceNote?: string;
  allocations?: SupplierPaymentAllocation[];
  /** Overpayment/advance requires explicit owner approval. */
  advanceApprovedByOwner?: boolean;
  actorId: string; role: Role; idempotencyKey: string;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.paidOn, "paid date"); assertPaise(input.amountPaise, "payment amount");
  if (input.amountPaise <= 0) throw new Error("Payment amount must be positive");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "supplier_payment", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) return { pos: nextPos, ledger: nextLedger, payment: (nextPos.supplierPayments ?? []).find((p) => p.id === replay)!, duplicate: true };
  findSupplier(nextPos, input.workspaceId, input.supplierId);
  const account = nextLedger.accounts.find((a) => a.id === input.accountId && a.workspaceId === input.workspaceId);
  if (!account || account.archivedAt) throw new Error("Payment account not found in this workspace");
  if (account.kind !== "asset") throw new Error("Supplier payments must be recorded from an asset account");
  // Allocation: explicit (validated) or FIFO to oldest due receipts.
  let allocations: SupplierPaymentAllocation[];
  if (input.allocations?.length) {
    allocations = input.allocations.map((a) => ({ ...a }));
    for (const a of allocations) {
      assertPaise(a.amountPaise, "allocation");
      if (a.amountPaise <= 0) throw new Error("Allocation must be positive");
      const receipt = (nextPos.goodsReceipts ?? []).find((r) => r.id === a.receiptId && r.workspaceId === input.workspaceId);
      if (!receipt || receipt.supplierId !== input.supplierId) throw new Error("Allocation receipt not found for this supplier");
      if (a.amountPaise > receiptOpenPaise(nextPos, receipt)) throw new Error("Allocation exceeds receipt open amount");
    }
    if (allocations.reduce((s, a) => s + a.amountPaise, 0) > input.amountPaise) {
      throw new Error("Allocations exceed payment amount");
    }
  } else {
    allocations = [];
    let remaining = input.amountPaise;
    const open = (nextPos.goodsReceipts ?? [])
      .filter((r) => r.workspaceId === input.workspaceId && r.supplierId === input.supplierId && r.status === "posted")
      .sort((a, b) => a.dueOn.localeCompare(b.dueOn) || a.receivedOn.localeCompare(b.receivedOn));
    for (const r of open) {
      if (remaining <= 0) break;
      const amt = Math.min(remaining, receiptOpenPaise(nextPos, r));
      if (amt > 0) { allocations.push({ receiptId: r.id, amountPaise: amt }); remaining -= amt; }
    }
  }
  const allocatedTotal = allocations.reduce((s, a) => s + a.amountPaise, 0);
  const unallocated = input.amountPaise - allocatedTotal;
  if (unallocated > 0 && !(input.advanceApprovedByOwner && input.role === "owner")) {
    throw new Error("Overpayment creates a supplier advance and requires explicit owner approval");
  }
  const txnId = uid("txn");
  nextLedger.transactions.push({
    id: txnId, workspaceId: input.workspaceId, type: "supplier_payment", categoryId: null,
    occurredOn: input.paidOn, description: `Supplier payment ${input.supplierId}`,
    notes: input.referenceNote ?? "", status: "posted", reversalOfId: null,
    refundOfId: null, transferGroupId: null, idempotencyKey: input.idempotencyKey,
    payloadHash: payloadFingerprint("inventory", payload as Record<string, unknown>), createdBy: input.actorId, createdAt: now(),
  });
  nextLedger.entries.push({ id: uid("ent"), transactionId: txnId, accountId: input.accountId, amountPaise: -input.amountPaise });
  const payment: SupplierPayment = {
    id: uid("spay"), workspaceId: input.workspaceId, supplierId: input.supplierId,
    paidOn: input.paidOn, amountPaise: input.amountPaise, method: input.method,
    accountId: input.accountId, referenceNote: input.referenceNote ?? "",
    allocations, unallocatedPaise: unallocated,
    advanceApprovedByOwner: !!input.advanceApprovedByOwner, status: "posted",
    ledgerTransactionId: txnId, createdBy: input.actorId,
    idempotencyKey: input.idempotencyKey, payloadHash: payloadFingerprint("inventory", payload as Record<string, unknown>), createdAt: now(),
  };
  (nextPos.supplierPayments ??= []).push(payment);
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "supplier_payment", payload, payment.id);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.supplier_payment", "supplier_payment", payment.id, `${input.amountPaise}`);
  return { pos: nextPos, ledger: nextLedger, payment, duplicate: false };
}

export function reverseSupplierPayment(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; paymentId: string; businessDate: string; reason: string;
  actorId: string; role: Role; idempotencyKey: string;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.businessDate, "business date");
  if (!input.reason.trim()) throw new Error("Payment reversal reason is required");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "supplier_payment_reversal", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) return { pos: nextPos, ledger: nextLedger, payment: (nextPos.supplierPayments ?? []).find((p) => p.id === replay)!, duplicate: true };
  const payment = (nextPos.supplierPayments ?? []).find((p) => p.id === input.paymentId && p.workspaceId === input.workspaceId);
  if (!payment) throw new Error("Supplier payment not found in this workspace");
  if (payment.status === "reversed") throw new Error("Supplier payment is already reversed");
  const txnId = uid("txn");
  nextLedger.transactions.push({
    id: txnId, workspaceId: input.workspaceId, type: "reversal", categoryId: null,
    occurredOn: input.businessDate, description: `Supplier payment reversal ${payment.id}`,
    notes: input.reason.trim(), status: "posted", reversalOfId: payment.ledgerTransactionId,
    refundOfId: null, transferGroupId: null, idempotencyKey: input.idempotencyKey,
    payloadHash: payloadFingerprint("inventory", payload as Record<string, unknown>), createdBy: input.actorId, createdAt: now(),
  });
  nextLedger.entries.push({ id: uid("ent"), transactionId: txnId, accountId: payment.accountId, amountPaise: payment.amountPaise });
  const orig = nextLedger.transactions.find((t) => t.id === payment.ledgerTransactionId);
  if (orig) orig.status = "reversed";
  payment.status = "reversed"; payment.reversalReason = input.reason.trim();
  payment.reversalTransactionId = txnId;
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "supplier_payment_reversal", payload, payment.id);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.supplier_payment_reversed", "supplier_payment", payment.id, input.reason.trim());
  return { pos: nextPos, ledger: nextLedger, payment, duplicate: false };
}

// ---------------------------------------------------------------- Stage B: wastage
/** Unified domain/SQL superset (Stage B closure): no kind mapping needed. */
export type WastageKind =
  | "spoilage" | "expired" | "damaged" | "preparation_loss"
  | "spillage" | "staff_meal" | "comp" | "other";
export const WASTAGE_KINDS: WastageKind[] = [
  "spoilage", "expired", "damaged", "preparation_loss",
  "spillage", "staff_meal", "comp", "other",
];

/**
 * Wastage at WAC (manager+; cashiers denied — it reveals cost). No ledger
 * transaction: the cash already left via the supplier payment; wastage is
 * a stock-value loss reported separately from COGS (wastageReport).
 */
export function postWastage(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; itemId: string; qtyMilli: number; kind: WastageKind;
  businessDate: string; reason: string; actorId: string; role: Role; idempotencyKey: string;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.businessDate, "business date"); assertQtyMilli(input.qtyMilli, "wastage quantity");
  if (!WASTAGE_KINDS.includes(input.kind)) throw new Error("Invalid wastage kind");
  if (!input.reason.trim()) throw new Error("Wastage reason is required");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "wastage", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) {
    const m = movements(nextPos).find((x) => x.id === replay)!;
    return { pos: nextPos, ledger: nextLedger, movement: m, costPaise: -m.valuePaise,
      knownCostPaise: -m.valuePaise, uncostedQtyMilli: -(m.uncostedQtyMilli ?? 0), duplicate: true };
  }
  const item = findItem(nextPos, input.workspaceId, input.itemId);
  const cost = wacCostPaise(item, input.qtyMilli);
  const movement = postMovement(nextPos, item, {
    type: "wastage", qtyMilli: -input.qtyMilli, valuePaise: -cost,
    businessDate: input.businessDate, reason: input.reason.trim(), actorId: input.actorId,
    sourceType: `wastage:${input.kind}`, sourceId: null, reversalOfId: null,
    idempotencyKey: input.idempotencyKey,
  });
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "wastage", payload, movement.id);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.inventory_wastage", "inventory_item", item.id,
    `${input.kind} ${input.qtyMilli} milli, ${cost} paise: ${input.reason.trim()}`);
  return { pos: nextPos, ledger: nextLedger, movement, costPaise: cost,
    knownCostPaise: cost, uncostedQtyMilli: -(movement.uncostedQtyMilli ?? 0), duplicate: false };
}

/** Wastage cost by kind/item for a period — separate from sales COGS. Net of reversals. */
export function wastageReport(pos: PosState, workspaceId: string, fromDate: string, toDate: string) {
  assertValidDate(fromDate, "report from date"); assertValidDate(toDate, "report to date");
  if (fromDate > toDate) throw new Error("Report from date is after to date");
  const rows = new Map<string, { itemId: string; itemName: string; kind: string;
    qtyMilli: number; costPaise: Paise; knownCostPaise: Paise; uncostedQtyMilli: number }>();
  for (const m of movements(pos)) {
    if (m.workspaceId !== workspaceId || m.type !== "wastage"
        || m.businessDate < fromDate || m.businessDate > toDate) continue;
    const kind = m.sourceType.startsWith("wastage:") ? m.sourceType.slice("wastage:".length) : "other";
    const key = `${m.itemId}|${kind}`;
    const row = rows.get(key) ?? {
      itemId: m.itemId,
      itemName: items(pos).find((i) => i.id === m.itemId)?.name ?? m.itemId,
      kind, qtyMilli: 0, costPaise: 0, knownCostPaise: 0, uncostedQtyMilli: 0,
    };
    row.qtyMilli += -m.qtyMilli; row.costPaise += -m.valuePaise; // reversals net off
    row.knownCostPaise = row.costPaise;
    row.uncostedQtyMilli += -(m.uncostedQtyMilli ?? 0);
    rows.set(key, row);
  }
  const list = [...rows.values()].sort((a, b) => a.itemName.localeCompare(b.itemName) || a.kind.localeCompare(b.kind));
  return {
    fromDate, toDate, rows: list,
    totalQtyMilli: list.reduce((s, r) => s + r.qtyMilli, 0),
    totalCostPaise: list.reduce((s, r) => s + r.costPaise, 0),
    totalKnownCostPaise: list.reduce((s, r) => s + r.knownCostPaise, 0),
    totalUncostedQtyMilli: list.reduce((s, r) => s + r.uncostedQtyMilli, 0),
  };
}

// ---------------------------------------------------------------- Stage B: stock-count sessions
export interface StockCountSession {
  id: string; workspaceId: string; itemId: string;
  expectedMilliAtStart: number; countedMilli: number | null;
  status: "open" | "approved" | "cancelled";
  startedBy: string; createdAt: string;
  approvedBy?: string | null; approvedAt?: string | null;
  /** counted − expectedMilliAtStart (snapshot variance, Stage B closure). */
  varianceMilli?: number | null; movementId?: string | null;
  /** On-hand movement between count start and approval (current − expected at start). */
  interveningDeltaMilli?: number | null;
  /** On-hand after the variance delta was applied at approval. */
  resultingMilli?: number | null;
  /** Stage C: when physical observation was taken + expected at that time. */
  observedAt?: string | null; expectedMilliAtObservation?: number | null;
  observedBy?: string | null;
}
function stockCounts(pos: PosState): StockCountSession[] { return (pos.stockCounts ??= []); }

export function startStockCount(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; itemId: string; actorId: string; role: Role; idempotencyKey?: string;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  const payload = { ...input, role: undefined };
  const replay = input.idempotencyKey
    ? idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "stock_count_start", payload) : null;
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) return { pos: nextPos, ledger: nextLedger, session: stockCounts(nextPos).find((c) => c.id === replay)!, duplicate: true };
  const item = findItem(nextPos, input.workspaceId, input.itemId);
  if (stockCounts(nextPos).some((c) => c.workspaceId === input.workspaceId
      && c.itemId === input.itemId && c.status === "open")) {
    throw new Error(`A stock count is already open for ${item.name}`);
  }
  const session: StockCountSession = {
    id: uid("cnt"), workspaceId: input.workspaceId, itemId: input.itemId,
    expectedMilliAtStart: item.onHandMilli, countedMilli: null, status: "open",
    startedBy: input.actorId, createdAt: now(), approvedBy: null, approvedAt: null,
    varianceMilli: null, movementId: null, interveningDeltaMilli: null, resultingMilli: null,
  };
  stockCounts(nextPos).push(session);
  if (input.idempotencyKey) {
    recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "stock_count_start", payload, session.id);
  }
  audit(nextLedger, input.workspaceId, input.actorId, "pos.stock_count_started", "inventory_item", item.id,
    `expected ${item.onHandMilli} milli`);
  return { pos: nextPos, ledger: nextLedger, session, duplicate: false };
}

/**
 * Stage C: record the physical observation time. Expected-at-observation
 * is current on-hand then; variance at approval is counted minus
 * expected-at-observation, so movements between initiation and
 * observation are reconciled, and movements AFTER observation make the
 * count stale (approval rejects, fresh observation required).
 */
export function recordStockCountObservation(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; countId: string; countedMilli: number;
  observedAt: string; actorId: string; role: Role;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertQtyMilli(input.countedMilli, "counted quantity", true);
  if (Number.isNaN(Date.parse(input.observedAt))) throw new Error("observedAt must be an ISO timestamp");
  const nextPos = clone(pos), nextLedger = clone(ledger);
  const session = stockCounts(nextPos).find((c) => c.id === input.countId && c.workspaceId === input.workspaceId);
  if (!session) throw new Error("Stock count not found in this workspace");
  if (session.status !== "open") throw new Error(`Stock count is already ${session.status}`);
  const item = findItem(nextPos, input.workspaceId, session.itemId);
  assertPieceRule(item, input.countedMilli);
  session.countedMilli = input.countedMilli;
  session.observedAt = input.observedAt;
  session.expectedMilliAtObservation = item.onHandMilli;
  session.observedBy = input.actorId;
  audit(nextLedger, input.workspaceId, input.actorId, "pos.stock_count_observed", "inventory_item", item.id,
    `counted ${input.countedMilli} milli at ${input.observedAt}, expected ${item.onHandMilli} milli`);
  return { pos: nextPos, ledger: nextLedger, session };
}

/**
 * Approve a count. Variance = counted − expectedMilliAtStart (the
 * snapshot when counting started), and that delta is applied to CURRENT
 * on-hand: sales/receipts/adjustments between start and approval are
 * recorded as interveningDeltaMilli and preserved, never reclassified
 * as shrinkage/surplus. If applying the variance would drive stock
 * negative the count is stale — approval is rejected (session stays
 * open) and a recount is required. Posts one count_variance movement
 * when variance ≠ 0 (out at WAC; in at current average, or
 * addedValuePaise into zero stock).
 */
export function approveStockCount(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; countId: string; countedMilli: number;
  addedValuePaise?: Paise; businessDate: string; reason: string;
  actorId: string; role: Role; idempotencyKey: string;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.businessDate, "business date");
  assertQtyMilli(input.countedMilli, "counted quantity", true);
  if (!input.reason.trim()) throw new Error("Stock count approval reason is required");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "stock_count_approve", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) {
    const session = stockCounts(nextPos).find((c) => c.id === replay)!;
    return { pos: nextPos, ledger: nextLedger, session,
      movement: session.movementId ? movements(nextPos).find((m) => m.id === session.movementId) ?? null : null,
      varianceMilli: session.varianceMilli ?? 0,
      interveningDeltaMilli: session.interveningDeltaMilli ?? 0, duplicate: true };
  }
  const session = stockCounts(nextPos).find((c) => c.id === input.countId && c.workspaceId === input.workspaceId);
  if (!session) throw new Error("Stock count not found in this workspace");
  if (session.status !== "open") throw new Error(`Stock count is already ${session.status}`);
  const item = findItem(nextPos, input.workspaceId, session.itemId);
  assertPieceRule(item, input.countedMilli);
  if (session.observedAt) {
    if (session.countedMilli !== null && session.countedMilli !== input.countedMilli) {
      throw new Error("Counted quantity differs from recorded observation — re-observe");
    }
    const after = movements(nextPos).filter((m) => m.itemId === item.id
      && m.workspaceId === input.workspaceId && m.createdAt > session.observedAt!
      && m.sourceId !== session.id);
    if (after.length) {
      throw new Error(
        `Stale stock count for ${item.name}: ${after.length} movement(s) after observation `
        + `${session.observedAt} — fresh count required`);
    }
  }
  const baseline = session.expectedMilliAtObservation ?? session.expectedMilliAtStart;
  const delta = input.countedMilli - baseline;
  const interveningDeltaMilli = item.onHandMilli - session.expectedMilliAtStart;
  if (item.onHandMilli + delta < 0) {
    throw new Error(
      `Stale stock count for ${item.name}: variance ${delta} milli applied to current `
      + `${item.onHandMilli} milli would go negative (intervening delta ${interveningDeltaMilli} milli) — recount`);
  }
  let movement: StockMovement | null = null;
  if (delta !== 0) {
    let value: Paise;
    if (delta < 0) value = -wacCostPaise(item, -delta);
    else if (item.onHandMilli > 0) {
      const num = BigInt(item.valuePaise) * BigInt(delta);
      const den = BigInt(item.onHandMilli);
      value = Number(num / den + ((num % den) * 2n >= den ? 1n : 0n));
    } else {
      if (input.addedValuePaise === undefined) {
        throw new Error("addedValuePaise is required when counting into zero stock");
      }
      assertPaise(input.addedValuePaise, "added value");
      if (input.addedValuePaise < 0) throw new Error("Added value cannot be negative");
      value = input.addedValuePaise;
    }
    movement = postMovement(nextPos, item, {
      type: "count_variance", qtyMilli: delta, valuePaise: value,
      businessDate: input.businessDate, reason: input.reason.trim(), actorId: input.actorId,
      sourceType: "stock_count", sourceId: session.id, reversalOfId: null,
      idempotencyKey: input.idempotencyKey,
    });
  }
  session.countedMilli = input.countedMilli; session.status = "approved";
  session.approvedBy = input.actorId; session.approvedAt = now();
  session.varianceMilli = delta; session.movementId = movement?.id ?? null;
  session.interveningDeltaMilli = interveningDeltaMilli;
  session.resultingMilli = item.onHandMilli;
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "stock_count_approve", payload, session.id);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.stock_count_approved", "inventory_item", item.id,
    `counted ${input.countedMilli} milli, expected at start ${session.expectedMilliAtStart} milli, `
    + `variance ${delta} milli, intervening delta ${interveningDeltaMilli} milli, `
    + `resulting ${item.onHandMilli} milli: ${input.reason.trim()}`);
  return { pos: nextPos, ledger: nextLedger, session, movement, varianceMilli: delta,
    interveningDeltaMilli, duplicate: false };
}

export function cancelStockCount(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; countId: string; reason: string; actorId: string; role: Role;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  if (!input.reason.trim()) throw new Error("Stock count cancellation reason is required");
  const nextPos = clone(pos), nextLedger = clone(ledger);
  const session = stockCounts(nextPos).find((c) => c.id === input.countId && c.workspaceId === input.workspaceId);
  if (!session) throw new Error("Stock count not found in this workspace");
  if (session.status !== "open") throw new Error(`Stock count is already ${session.status}`);
  session.status = "cancelled";
  audit(nextLedger, input.workspaceId, input.actorId, "pos.stock_count_cancelled", "inventory_item",
    session.itemId, input.reason.trim());
  return { pos: nextPos, ledger: nextLedger, session };
}

// ---------------------------------------------------------------- Stage B: movement reversal
/**
 * Reverse a wastage/adjustment movement with an equal-and-opposite
 * movement (same type, reversalOfId set, so reports net off). Manager+,
 * reason required, idempotent, duplicate reversal rejected. Consumption
 * and receipts cannot be reversed here — use refund / receipt-reversal
 * flows so COGS and payables stay consistent.
 */
export function reverseStockMovement(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; movementId: string; businessDate: string; reason: string;
  actorId: string; role: Role; idempotencyKey: string;
}) {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.businessDate, "business date");
  if (!input.reason.trim()) throw new Error("Movement reversal reason is required");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "stock_movement_reversal", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  if (replay) return { pos: nextPos, ledger: nextLedger, movement: movements(nextPos).find((m) => m.id === replay)!, duplicate: true };
  const original = movements(nextPos).find((m) => m.id === input.movementId && m.workspaceId === input.workspaceId);
  if (!original) throw new Error("Stock movement not found in this workspace");
  if (original.type !== "wastage" && original.type !== "adjustment") {
    throw new Error(`Cannot reverse a ${original.type} movement here — use the refund/receipt flow`);
  }
  if (original.reversalOfId) throw new Error("Cannot reverse a reversal movement");
  if (movements(nextPos).some((m) => m.reversalOfId === original.id)) {
    throw new Error("Stock movement is already reversed");
  }
  const item = findItem(nextPos, input.workspaceId, original.itemId);
  const movement = postMovement(nextPos, item, {
    type: original.type, qtyMilli: -original.qtyMilli, valuePaise: -original.valuePaise,
    // Exact pool negation when the original recorded one (legacy: auto rules).
    ...(original.uncostedQtyMilli !== undefined
      ? { uncostedQtyMilli: -original.uncostedQtyMilli } : {}),
    businessDate: input.businessDate, reason: input.reason.trim(), actorId: input.actorId,
    sourceType: `reversal:${original.sourceType}`, sourceId: original.id,
    reversalOfId: original.id, idempotencyKey: input.idempotencyKey,
  });
  recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "stock_movement_reversal", payload, movement.id);
  audit(nextLedger, input.workspaceId, input.actorId, "pos.stock_movement_reversed", "inventory_item", item.id,
    `${original.type} ${original.id}: ${input.reason.trim()}`);
  return { pos: nextPos, ledger: nextLedger, movement, duplicate: false };
}

// ---------------------------------------------------------------- Stage B: ORB-018 cutover
export interface CutoverProductReport {
  productId: string; productName: string; archived: boolean;
  beforeQty: number | null; afterMilli: number | null;
  inventoryItemId: string | null; costingMode: string; skipped: boolean;
}
export interface CutoverReport {
  products: CutoverProductReport[]; balanced: boolean;
  migratedCount: number; skippedCount: number;
}

/**
 * ORB-018 cutover: move legacy PosProduct.stockQty tracking into the
 * inventory subledger exactly once. Tracked products (stockQty ≠ null,
 * archived included and marked) get/link a finished_good pcs item and an
 * opening movement qty = stockQty × 1000 at value 0, joining the
 * uncosted pool (legacy stock has no known cost — margins stay honest;
 * valued receipts dilute coverage but never clear the pool); then
 * stockQty = null, costingMode = "direct".
 * Untracked products become costingMode "untracked" (recipe/direct
 * products are left alone). Re-running posts no duplicate movements and
 * reports already-migrated products as skipped. Product ids and order
 * history are preserved. Zero-quantity tracked products link an item with
 * no opening movement (a zero movement would carry no information).
 */
export function migrateProductStockToInventory(pos: PosState, ledger: LedgerState, input: {
  workspaceId: string; actorId: string; role: Role; businessDate: string; idempotencyKey: string;
}): { pos: PosState; ledger: LedgerState; report: CutoverReport; duplicate: boolean } {
  assertInventoryRole(input.role); assertWorkspaceWritable(ledger, input.workspaceId);
  assertValidDate(input.businessDate, "business date");
  const payload = { ...input, role: undefined };
  const replay = idempotentReplay(ledger, input.workspaceId, input.idempotencyKey, "product_stock_cutover", payload);
  const nextPos = clone(pos), nextLedger = clone(ledger);
  const products = nextPos.products.filter((p) => p.workspaceId === input.workspaceId);
  for (const p of products) {
    if (p.stockQty !== null && (!Number.isSafeInteger(p.stockQty) || p.stockQty < 0)) {
      throw new Error(`${p.name} has invalid stock quantity`);
    }
  }
  const report: CutoverReport = { products: [], balanced: true, migratedCount: 0, skippedCount: 0 };
  for (const p of products) {
    const archived = !!p.archivedAt;
    const existingOpening = movements(nextPos).find((m) =>
      m.workspaceId === input.workspaceId && m.type === "opening"
      && m.sourceType === "cutover" && m.sourceId === p.id);
    const alreadyMigrated = !!p.stockMigratedAt || !!existingOpening;
    if (p.costingMode === "recipe") {
      report.products.push({ productId: p.id, productName: p.name, archived,
        beforeQty: p.stockQty, afterMilli: null, inventoryItemId: p.inventoryItemId ?? null,
        costingMode: "recipe", skipped: true });
      report.skippedCount += 1;
      continue;
    }
    if (p.stockQty === null && !alreadyMigrated && p.costingMode !== "direct") {
      // Untracked legacy product: mark once, nothing to move.
      const skipped = p.costingMode === "untracked";
      p.costingMode = "untracked";
      report.products.push({ productId: p.id, productName: p.name, archived,
        beforeQty: null, afterMilli: null, inventoryItemId: p.inventoryItemId ?? null,
        costingMode: "untracked", skipped });
      if (skipped) report.skippedCount += 1; else report.migratedCount += 1;
      continue;
    }
    if (alreadyMigrated && p.stockQty === null) {
      const item = items(nextPos).find((i) => i.id === p.inventoryItemId)
        ?? items(nextPos).find((i) => i.productId === p.id && i.workspaceId === input.workspaceId);
      const beforeQty = existingOpening ? existingOpening.qtyMilli / 1000 : null;
      report.products.push({ productId: p.id, productName: p.name, archived,
        beforeQty, afterMilli: existingOpening?.qtyMilli ?? item?.onHandMilli ?? 0,
        inventoryItemId: item?.id ?? p.inventoryItemId ?? null,
        costingMode: p.costingMode ?? "direct", skipped: true });
      report.skippedCount += 1;
      continue;
    }
    // Tracked (or direct-linked with residual legacy qty): create/link item.
    const beforeQty = p.stockQty ?? 0;
    let item = (p.inventoryItemId
      ? items(nextPos).find((i) => i.id === p.inventoryItemId && i.workspaceId === input.workspaceId)
      : undefined)
      ?? items(nextPos).find((i) => i.productId === p.id && i.workspaceId === input.workspaceId);
    if (!item) {
      item = {
        id: uid("inv"), workspaceId: input.workspaceId, name: p.name, sku: p.sku || null,
        kind: "finished_good", baseUnit: "pcs", onHandMilli: 0, valuePaise: 0,
        reorderLevelMilli: null, parLevelMilli: null, allowFractionalPieces: false,
        productId: p.id, uncostedQtyMilli: 0, uncosted: false, conversions: [],
        archivedAt: p.archivedAt, createdBy: input.actorId, createdAt: now(), updatedAt: now(),
      };
      items(nextPos).push(item);
    }
    item.productId = p.id;
    if (beforeQty > 0 && !existingOpening) {
      // Zero-value opening joins the uncosted pool via postMovement,
      // which also derives the uncosted flag (pool > 0).
      postMovement(nextPos, item, {
        type: "opening", qtyMilli: beforeQty * 1000, valuePaise: 0,
        businessDate: input.businessDate, reason: "cutover opening (uncosted)",
        actorId: input.actorId, sourceType: "cutover", sourceId: p.id,
        reversalOfId: null, idempotencyKey: `${input.idempotencyKey}:${p.id}`,
      });
    }
    p.stockQty = null; p.costingMode = "direct"; p.inventoryItemId = item.id;
    p.stockMigratedAt = p.stockMigratedAt ?? now();
    const afterMilli = existingOpening?.qtyMilli ?? beforeQty * 1000;
    if (afterMilli !== beforeQty * 1000) report.balanced = false;
    report.products.push({ productId: p.id, productName: p.name, archived,
      beforeQty, afterMilli, inventoryItemId: item.id, costingMode: "direct", skipped: false });
    report.migratedCount += 1;
  }
  if (!replay) {
    recordIdempotent(nextLedger, input.workspaceId, input.idempotencyKey, "product_stock_cutover", payload, input.workspaceId);
    audit(nextLedger, input.workspaceId, input.actorId, "pos.stock_cutover", "workspace", input.workspaceId,
      `migrated ${report.migratedCount}, skipped ${report.skippedCount}, balanced ${report.balanced}`);
  }
  return { pos: nextPos, ledger: nextLedger, report, duplicate: !!replay };
}

// ---------------------------------------------------------------- reports / reconciliation
export function inventoryValuation(pos: PosState, workspaceId: string, role: Role) {
  assertInventoryRole(role);
  const rows = items(pos).filter((i) => i.workspaceId === workspaceId && !i.archivedAt)
    .map((i) => {
      const uncostedQtyMilli = uncostedQtyMilliOf(i);
      const costedQtyMilli = i.onHandMilli - uncostedQtyMilli;
      return {
        itemId: i.id, name: i.name, kind: i.kind, baseUnit: i.baseUnit,
        onHandMilli: i.onHandMilli,
        /** Known value of the costed portion only (uncosted qty adds 0). */
        valuePaise: i.valuePaise, knownValuePaise: i.valuePaise,
        uncostedQtyMilli, costedQtyMilli, uncosted: uncostedQtyMilli > 0,
        costCoverageBps: costCoverageBps(i.onHandMilli, uncostedQtyMilli),
        avgCostPaisePerBaseUnit: i.onHandMilli > 0
          ? Number(BigInt(i.valuePaise) * 1000n / BigInt(i.onHandMilli)) : null,
        avgKnownCostPaisePerCostedBaseUnit: costedQtyMilli > 0
          ? Number(BigInt(i.valuePaise) * 1000n / BigInt(costedQtyMilli)) : null,
      };
    });
  const totalKnownValuePaise = rows.reduce((s, r) => s + r.knownValuePaise, 0);
  return { rows, totalValuePaise: totalKnownValuePaise, totalKnownValuePaise,
    // Milli-units summed across base units — an exposure indicator only;
    // per-row uncostedQtyMilli (with baseUnit) is authoritative.
    totalUncostedQtyMilli: rows.reduce((s, r) => s + r.uncostedQtyMilli, 0) };
}
export function lowStockReport(pos: PosState, workspaceId: string, role: Role) {
  assertInventoryRole(role);
  return items(pos)
    .filter((i) => i.workspaceId === workspaceId && !i.archivedAt
      && i.reorderLevelMilli !== null && i.onHandMilli <= i.reorderLevelMilli)
    .map((i) => ({
      itemId: i.id, name: i.name, baseUnit: i.baseUnit, onHandMilli: i.onHandMilli,
      reorderLevelMilli: i.reorderLevelMilli!, parLevelMilli: i.parLevelMilli,
      suggestedOrderMilli: i.parLevelMilli !== null ? Math.max(0, i.parLevelMilli - i.onHandMilli) : null,
    }))
    .sort((a, b) => a.onHandMilli - b.onHandMilli);
}
/** Movements are truth: on-hand/value must equal signed movement sums. */
export function reconcileInventory(pos: PosState, workspaceId: string) {
  const rows = items(pos).filter((i) => i.workspaceId === workspaceId).map((i) => {
    const ms = movements(pos).filter((m) => m.itemId === i.id && m.workspaceId === workspaceId);
    const qty = ms.reduce((s, m) => s + m.qtyMilli, 0);
    const value = ms.reduce((s, m) => s + m.valuePaise, 0);
    const pool = uncostedQtyMilliOf(i);
    const movementPool = ms.reduce((s, m) => s + (m.uncostedQtyMilli ?? 0), 0);
    // Pool movement-sum check only when every movement recorded a pool
    // delta (legacy movements predate the pool and cannot prove it).
    const poolProvable = ms.every((m) => m.uncostedQtyMilli !== undefined);
    return {
      itemId: i.id, name: i.name, onHandMilli: i.onHandMilli, movementQtyMilli: qty,
      valuePaise: i.valuePaise, movementValuePaise: value,
      uncostedQtyMilli: pool, movementUncostedQtyMilli: movementPool,
      balanced: qty === i.onHandMilli && value === i.valuePaise
        && i.onHandMilli >= 0 && i.valuePaise >= 0
        && (i.onHandMilli !== 0 || i.valuePaise === 0)
        && pool >= 0 && pool <= i.onHandMilli
        && (!poolProvable || movementPool === pool),
    };
  });
  return { rows, balanced: rows.every((r) => r.balanced) };
}
