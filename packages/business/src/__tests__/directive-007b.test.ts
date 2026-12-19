import { describe, it, expect } from "vitest";
import {
  computeCheckout, checkout, refundPartial, createSupplier, updateSupplier,
  setSupplierArchived, searchSuppliers, exportSuppliersCsv, supplierHistory,
  canInvite, createStaffInvitation, acceptStaffInvitation, cancelStaffInvitation,
  changeStaffRole, revokeStaffMember, hashInvitationToken,
  type PosState, type PosProduct,
} from "../index";
import { emptyLedger, seedCategories, createAccountWithOpening, accountBalance } from "@orbis/personal";

const WS = "ws_biz";
function fixture(products?: PosProduct[]) {
  let ledger = seedCategories(emptyLedger(), WS);
  ledger.workspaces = [{ id: WS, type: "business", name: "Biz", timezone: "Asia/Kolkata", archivedAt: null }];
  const acc = createAccountWithOpening(ledger, { workspaceId: WS, name: "Cash", type: "cash",
    openingPaise: 0, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "open" });
  ledger = acc.state;
  const pos: PosState = {
    profile: { workspaceId: WS, name: "Demo Cafe", address: "", phone: "", email: "",
      taxId: "", currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "Thanks",
      invoicePrefix: "INV-", defaultTaxBps: 500 },
    categories: [], products: products ?? [], orders: [], payments: [], invoices: [],
    suppliers: [], held: [], nextInvoiceSeq: 1, refunds: [], creditNotes: [],
    nextCreditNoteSeq: 1, inventoryAdjustments: [], customers: [], refundReversals: [],
    staffMembers: [{ userId: "owner", email: "owner@x.in", role: "owner", joinedAt: "2026-12-01" }],
    staffInvitations: [],
  };
  return { pos, ledger, accId: acc.account.id };
}
const prod = (id: string, price: number, bps: number, mode?: "tax_inclusive" | "tax_exclusive"): PosProduct => ({
  id, workspaceId: WS, categoryId: null, name: id, sku: id, pricePaise: price, taxBps: bps,
  stockQty: 100, isAvailable: true, archivedAt: null, pricingMode: mode });

describe("007B.1 tax-inclusive pricing", () => {
  it("A: Rs105 inclusive of 5% = taxable 100 + tax 5, total 105", () => {
    const t = computeCheckout([prod("a", 10500, 500, "tax_inclusive")], [{ productId: "a", quantity: 1 }], 0);
    expect(t.taxablePaise).toBe(10000); expect(t.taxPaise).toBe(500); expect(t.totalPaise).toBe(10500);
    expect(t.items[0].pricingMode).toBe("tax_inclusive");
  });
  it("B: Rs100 exclusive of 5% = taxable 100 + tax 5, total 105", () => {
    const t = computeCheckout([prod("a", 10000, 500, "tax_exclusive")], [{ productId: "a", quantity: 1 }], 0);
    expect(t.taxablePaise).toBe(10000); expect(t.taxPaise).toBe(500); expect(t.totalPaise).toBe(10500);
  });
  it("C: mixed cart with discount reconciles exactly", () => {
    const t = computeCheckout(
      [prod("inc", 10500, 500, "tax_inclusive"), prod("exc", 10000, 1200, "tax_exclusive")],
      [{ productId: "inc", quantity: 2 }, { productId: "exc", quantity: 1 }], 1000);
    expect(t.totalPaise).toBe(t.taxablePaise + t.taxPaise);
    expect(t.items.reduce((s, i) => s + i.lineTotalPaise, 0)).toBe(t.totalPaise);
    expect(t.items.reduce((s, i) => s + i.discountAllocatedPaise, 0)).toBe(1000);
    expect(t.items.reduce((s, i) => s + (i.taxablePaise ?? 0), 0)).toBe(t.taxablePaise);
  });
  it("D+E: partial refunds of inclusive line sum exactly; mode change after checkout does not affect history", () => {
    const { pos, ledger, accId } = fixture([prod("a", 10500, 500, "tax_inclusive")]);
    const s = checkout(pos, ledger, { workspaceId: WS, lines: [{ productId: "a", quantity: 3 }],
      discountPaise: 0, orderType: "takeaway", paymentMethod: "cash", tenderedPaise: null,
      businessDate: "2026-12-15", actorId: "owner", role: "owner",
      idempotencyKey: "ck-inc", ledgerAccountId: accId });
    expect(s.order.totalPaise).toBe(31500);
    // Change product pricing mode/price after checkout — snapshot must govern.
    s.pos.products[0].pricingMode = "tax_exclusive"; s.pos.products[0].pricePaise = 99999;
    let cur = { pos: s.pos, ledger: s.ledger }; let refunded = 0;
    for (const [i, qty] of [1, 1, 1].entries()) {
      const r = refundPartial(cur.pos, cur.ledger, { orderId: s.order.id,
        selections: [{ productId: "a", quantity: qty }], reason: "test", actorId: "owner",
        role: "owner", businessDate: "2026-12-16", ledgerAccountId: accId,
        idempotencyKey: `ref-inc-${i}` });
      refunded += r.refund.totalPaise; cur = { pos: r.pos, ledger: r.ledger };
      expect(r.refund.totalPaise).toBe(10500);
      expect(r.refund.taxPaise).toBe(500);
    }
    expect(refunded).toBe(31500);
    expect(accountBalance(cur.ledger, accId)).toBe(0);
  });
  it("F: rounding edge cases — small amounts, mixed rates, discount", () => {
    const t = computeCheckout(
      [prod("s", 101, 500, "tax_inclusive"), prod("m", 333, 1800, "tax_inclusive"),
       prod("e", 99, 500, "tax_exclusive")],
      [{ productId: "s", quantity: 3 }, { productId: "m", quantity: 2 }, { productId: "e", quantity: 7 }], 77);
    expect(t.totalPaise).toBe(t.taxablePaise + t.taxPaise);
    for (const i of t.items) expect(i.lineTotalPaise).toBe((i.taxablePaise ?? 0) + i.taxPaise);
  });
  it("business default pricing mode applies when product has none", () => {
    const t = computeCheckout([prod("a", 10500, 500)], [{ productId: "a", quantity: 1 }], 0, "tax_inclusive");
    expect(t.totalPaise).toBe(10500); expect(t.taxPaise).toBe(500);
  });
});

describe("007B.1 suppliers", () => {
  it("CRUD, archive/restore, search, export, cashier denial, history", () => {
    const { pos, ledger } = fixture();
    const c = createSupplier(pos, ledger, { workspaceId: WS, name: "Dairy Co",
      contactPerson: "Ravi", phone: "123", email: "r@dairy.in", category: "dairy",
      actorId: "owner", role: "owner" });
    expect(c.supplier.name).toBe("Dairy Co");
    expect(() => createSupplier(c.pos, c.ledger, { workspaceId: WS, name: "dairy co",
      actorId: "owner", role: "manager" })).toThrow(/already exists/);
    expect(() => createSupplier(c.pos, c.ledger, { workspaceId: WS, name: "X",
      actorId: "c1", role: "cashier" })).toThrow(/Cashiers/);
    const u = updateSupplier(c.pos, c.ledger, { workspaceId: WS, supplierId: c.supplier.id,
      name: "Dairy Co Ltd", category: "dairy", actorId: "owner", role: "admin" });
    expect(searchSuppliers(u.pos, WS, "ravi")).toHaveLength(0); // contact replaced
    expect(searchSuppliers(u.pos, WS, "dairy")).toHaveLength(1);
    const a = setSupplierArchived(u.pos, u.ledger, { workspaceId: WS,
      supplierId: c.supplier.id, archived: true, actorId: "owner", role: "owner" });
    expect(searchSuppliers(a.pos, WS, "dairy")).toHaveLength(0);
    expect(searchSuppliers(a.pos, WS, "dairy", { includeArchived: true })).toHaveLength(1);
    const csv = exportSuppliersCsv(a.pos, WS, "manager");
    expect(csv).toContain("Dairy Co Ltd"); expect(csv).toContain("archived");
    expect(() => exportSuppliersCsv(a.pos, WS, "cashier")).toThrow(/Cashiers/);
    const h = supplierHistory(a.pos, a.ledger, WS, c.supplier.id);
    expect(h.recordedExpensePaise).toBe(0); expect(h.transactions).toHaveLength(0);
    expect(a.ledger.audit.some((x) => x.action === "pos.supplier_archived")).toBe(true);
  });
});

describe("007B.1 staff invitations", () => {
  it("permission matrix: owner/admin/manager/cashier, owner never grantable", () => {
    expect(canInvite("owner", "admin")).toBe(true);
    expect(canInvite("owner", "owner")).toBe(false);
    expect(canInvite("admin", "admin")).toBe(false);
    expect(canInvite("admin", "manager")).toBe(true);
    expect(canInvite("manager", "cashier")).toBe(false);
    expect(canInvite("cashier", "cashier")).toBe(false);
  });
  it("invite -> accept binds email, single-use, expiry, cancel, role change, revoke, last owner", async () => {
    const { pos, ledger } = fixture();
    const token = "raw-secret-token-value";
    const hash = await hashInvitationToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/); expect(hash).not.toContain(token);
    const inv = createStaffInvitation(pos, ledger, { workspaceId: WS, email: "Mgr@X.in",
      role: "manager", tokenHash: hash, actorId: "owner", actorRole: "owner" });
    expect(inv.invitation.email).toBe("mgr@x.in");
    expect(JSON.stringify(inv.pos)).not.toContain(token);
    expect(() => acceptStaffInvitation(inv.pos, inv.ledger,
      { tokenHash: hash, userId: "u2", email: "other@x.in" })).toThrow(/different email/);
    const acc = acceptStaffInvitation(inv.pos, inv.ledger,
      { tokenHash: hash, userId: "u2", email: "mgr@x.in" });
    expect(acc.pos.staffMembers?.find((m) => m.userId === "u2")?.role).toBe("manager");
    expect(() => acceptStaffInvitation(acc.pos, acc.ledger,
      { tokenHash: hash, userId: "u3", email: "mgr@x.in" })).toThrow(/already used/);
    const changed = changeStaffRole(acc.pos, acc.ledger, { workspaceId: WS, userId: "u2",
      newRole: "cashier", actorId: "owner", actorRole: "owner" });
    expect(changed.member.role).toBe("cashier");
    expect(() => changeStaffRole(changed.pos, changed.ledger, { workspaceId: WS, userId: "u2",
      newRole: "owner", actorId: "owner", actorRole: "owner" })).toThrow(/Owner/);
    const revoked = revokeStaffMember(changed.pos, changed.ledger, { workspaceId: WS,
      userId: "u2", actorId: "owner", actorRole: "owner" });
    expect(revoked.pos.staffMembers).toHaveLength(1);
    expect(() => revokeStaffMember(revoked.pos, revoked.ledger, { workspaceId: WS,
      userId: "owner", actorId: "owner", actorRole: "owner" })).toThrow(/last owner/);
    // Cancel + expiry
    const hash2 = await hashInvitationToken("second-token");
    const inv2 = createStaffInvitation(revoked.pos, revoked.ledger, { workspaceId: WS,
      email: "c@x.in", role: "cashier", tokenHash: hash2, actorId: "owner", actorRole: "admin" });
    const cancelled = cancelStaffInvitation(inv2.pos, inv2.ledger, { workspaceId: WS,
      invitationId: inv2.invitation.id, actorId: "owner", actorRole: "owner" });
    expect(cancelled.invitation.status).toBe("cancelled");
    const hash3 = await hashInvitationToken("third-token");
    const inv3 = createStaffInvitation(cancelled.pos, cancelled.ledger, { workspaceId: WS,
      email: "d@x.in", role: "cashier", tokenHash: hash3, actorId: "owner",
      actorRole: "owner", expiresInDays: -1 });
    expect(() => acceptStaffInvitation(inv3.pos, inv3.ledger,
      { tokenHash: hash3, userId: "u9", email: "d@x.in" })).toThrow(/expired/);
  });
});
