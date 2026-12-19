import { describe, it, expect } from "vitest";
import {
  checkout, refundPartial, reverseCreditNote, createCustomer, searchCustomers,
  customerHistory, deleteCustomer, exportCustomersCsv, remainingRefundable,
  dailySales, posSalesReport, refundReportEntries, posTaxSummary,
  reconciliationSummary, invoicePdf, creditNotePdf, renderPdf,
  type PosState, type PosProduct,
} from "../index";
import {
  emptyLedger, seedCategories, createAccountWithOpening, accountBalance,
} from "@orbis/personal";

const WS = "ws_biz";
function fixture() {
  let ledger = seedCategories(emptyLedger(), WS);
  ledger.workspaces = [{ id: WS, type: "business", name: "Biz", timezone: "Asia/Kolkata", archivedAt: null }];
  const acc = createAccountWithOpening(ledger, { workspaceId: WS, name: "Cash", type: "cash",
    openingPaise: 0, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "open" });
  ledger = acc.state;
  const product: PosProduct = { id: "p1", workspaceId: WS, categoryId: null, name: "Widget",
    sku: "W1", pricePaise: 10000, taxBps: 500, stockQty: 10, isAvailable: true, archivedAt: null };
  const pos: PosState = {
    profile: { workspaceId: WS, name: "Demo Cafe", address: "Addr", phone: "123", email: "a@b.in",
      taxId: "", currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "Thanks",
      invoicePrefix: "INV-", defaultTaxBps: 500 },
    categories: [], products: [product], orders: [], payments: [], invoices: [],
    suppliers: [], held: [], nextInvoiceSeq: 1, refunds: [], creditNotes: [],
    nextCreditNoteSeq: 1, inventoryAdjustments: [], customers: [], refundReversals: [],
  };
  return { pos, ledger, accId: acc.account.id };
}
const sell = (pos: PosState, ledger: ReturnType<typeof fixture>["ledger"], accId: string,
  qty = 2, customerId?: string) => checkout(pos, ledger, {
  workspaceId: WS, lines: [{ productId: "p1", quantity: qty }], discountPaise: 0,
  orderType: "takeaway", paymentMethod: "cash", tenderedPaise: null,
  businessDate: "2026-12-15", actorId: "owner", role: "owner",
  idempotencyKey: "ck1", ledgerAccountId: accId, customerId: customerId ?? null });

describe("007A PDF generation", () => {
  it("invoice A4 + receipts are real PDFs with selectable text and exact totals", () => {
    const { pos, ledger, accId } = fixture();
    const s = sell(pos, ledger, accId, 2);
    for (const layout of ["a4", "receipt58", "receipt80"] as const) {
      const pdf = invoicePdf(s.invoice, layout, { customerName: "Asha" });
      const text = new TextDecoder().decode(pdf);
      expect(text.startsWith("%PDF-1.4")).toBe(true);
      expect(text).toContain("%%EOF");
      expect(text).toContain("(INVOICE INV-0001)");
      expect(text).toContain("TOTAL: Rs.210.00");
      expect(text).toContain("/BaseFont /Helvetica");
      expect(text).toContain("Customer: Asha");
    }
    const a4 = new TextDecoder().decode(invoicePdf(s.invoice, "a4"));
    expect(a4).toContain("/MediaBox [0 0 595.28 841.89]");
    const r58 = new TextDecoder().decode(invoicePdf(s.invoice, "receipt58"));
    expect(r58).toContain("/MediaBox [0 0 164.41");
  });
  it("credit note PDF references original invoice; long lists paginate A4", () => {
    const { pos, ledger, accId } = fixture();
    const s = sell(pos, ledger, accId, 2);
    const r = refundPartial(s.pos, s.ledger, { orderId: s.order.id,
      selections: [{ productId: "p1", quantity: 1 }], reason: "Return",
      actorId: "mgr", role: "manager", businessDate: "2026-12-16",
      ledgerAccountId: accId, idempotencyKey: "r1" });
    const text = new TextDecoder().decode(creditNotePdf(r.creditNote, "a4"));
    expect(text).toContain("CREDIT NOTE CN-000001");
    expect(text).toContain("Original invoice: INV-0001");
    expect(text).toContain("TOTAL REFUND: Rs.105.00");
    const long = renderPdf(Array.from({ length: 200 }, (_, i) => ({ text: `Item ${i}` })), "a4", "Long");
    const lt = new TextDecoder().decode(long);
    expect((lt.match(/\/Type \/Page[^s]/g) ?? []).length).toBeGreaterThan(1);
    expect(lt).toContain("(Item 199)");
  });
});

describe("007A customers", () => {
  it("create/search/attach/history/export; duplicate + cross-workspace rejected", () => {
    const { pos, ledger, accId } = fixture();
    const c = createCustomer(pos, ledger, { workspaceId: WS, name: "Asha Rao",
      phone: "+91 99999 11111", email: "asha@example.com", actorId: "owner" });
    expect(searchCustomers(c.pos, WS, "asha")).toHaveLength(1);
    expect(searchCustomers(c.pos, "ws_other", "asha")).toHaveLength(0);
    expect(() => createCustomer(c.pos, c.ledger, { workspaceId: WS, name: "Copy",
      phone: "+91 99999 11111", actorId: "owner" })).toThrow(/already exists/);
    const s = sell(c.pos, c.ledger, accId, 2, c.customer.id);
    expect(s.order.customerSnapshot?.name).toBe("Asha Rao");
    const h = customerHistory(s.pos, WS, c.customer.id);
    expect(h.totalSpentPaise).toBe(21000);
    expect(exportCustomersCsv(s.pos, WS)).toContain("Asha Rao");
    expect(() => checkout(s.pos, s.ledger, { workspaceId: WS,
      lines: [{ productId: "p1", quantity: 1 }], discountPaise: 0, orderType: "takeaway",
      paymentMethod: "cash", businessDate: "2026-12-15", actorId: "owner", role: "owner",
      idempotencyKey: "ck2", ledgerAccountId: accId, customerId: "cust_missing" }))
      .toThrow(/Customer not found/);
  });
  it("deletion anonymizes with history, removes without; cashier denied", () => {
    const { pos, ledger, accId } = fixture();
    const c = createCustomer(pos, ledger, { workspaceId: WS, name: "Asha",
      phone: "+91 99999 11111", actorId: "owner" });
    const s = sell(c.pos, c.ledger, accId, 1, c.customer.id);
    expect(() => deleteCustomer(s.pos, s.ledger,
      { workspaceId: WS, customerId: c.customer.id, actorId: "x", role: "cashier" }))
      .toThrow(/owner\/admin/);
    const d = deleteCustomer(s.pos, s.ledger,
      { workspaceId: WS, customerId: c.customer.id, actorId: "owner", role: "owner" });
    expect(d.anonymized).toBe(true);
    expect(d.pos.customers![0].name).toBe("Deleted customer");
    expect(d.pos.orders[0].customerSnapshot?.name).toBe("Asha"); // snapshot preserved
  });
});

describe("007A credit-note reversal", () => {
  function refunded() {
    const { pos, ledger, accId } = fixture();
    const s = sell(pos, ledger, accId, 2); // stock 10->8, balance 21000
    const r = refundPartial(s.pos, s.ledger, { orderId: s.order.id,
      selections: [{ productId: "p1", quantity: 1, restockQuantity: 1, condition: "resellable" }],
      reason: "Return", actorId: "mgr", role: "manager", businessDate: "2026-12-16",
      ledgerAccountId: accId, idempotencyKey: "r1" }); // stock 9, balance 10500
    return { ...r, accId, orderId: s.order.id };
  }
  it("document_only: no cash/stock movement, refund stays effective", () => {
    const r = refunded();
    const v = reverseCreditNote(r.pos, r.ledger, { refundId: r.refund.id,
      mode: "document_only", reason: "Wrong CN print", actorId: "mgr", role: "manager",
      businessDate: "2026-12-17", idempotencyKey: "rev1" });
    expect(v.reversal.ledgerAmountPaise).toBe(0);
    expect(accountBalance(v.ledger, r.accId)).toBe(10500);
    expect(v.pos.products[0].stockQty).toBe(9);
    expect(remainingRefundable(v.pos, v.pos.orders[0]).remainingPaise).toBe(10500);
    expect(() => reverseCreditNote(v.pos, v.ledger, { refundId: r.refund.id,
      mode: "document_only", reason: "again", actorId: "mgr", role: "manager",
      businessDate: "2026-12-17", idempotencyKey: "rev2" })).toThrow(/already reversed/);
  });
  it("payout_never_made: correcting entry, refund non-effective, stock removed, idempotent", () => {
    const r = refunded();
    const input = { refundId: r.refund.id, mode: "payout_never_made" as const,
      reason: "Recorded in error, cash never left", actorId: "mgr", role: "manager" as const,
      businessDate: "2026-12-17", idempotencyKey: "rev1", removeRestockedStock: true };
    const v = reverseCreditNote(r.pos, r.ledger, input);
    expect(accountBalance(v.ledger, r.accId)).toBe(21000);
    expect(v.pos.products[0].stockQty).toBe(8);
    expect(v.pos.orders[0].status).toBe("completed");
    expect(remainingRefundable(v.pos, v.pos.orders[0]).remainingPaise).toBe(21000);
    expect(dailySales(v.pos, WS, "2026-12-16").refundsPaise).toBe(0);
    const replay = reverseCreditNote(v.pos, v.ledger, input);
    expect(replay.duplicate).toBe(true);
    expect(accountBalance(replay.ledger, r.accId)).toBe(21000);
    expect(() => reverseCreditNote(v.pos, v.ledger,
      { ...input, reason: "different" })).toThrow(/different payload/);
  });
  it("repayment_received: entry to stated account; cashier denied; reason mandatory", () => {
    const r = refunded();
    expect(() => reverseCreditNote(r.pos, r.ledger, { refundId: r.refund.id,
      mode: "repayment_received", reason: "x", actorId: "c", role: "cashier",
      businessDate: "2026-12-17", idempotencyKey: "rev1",
      settlementAccountId: r.accId })).toThrow(/Cashiers/);
    expect(() => reverseCreditNote(r.pos, r.ledger, { refundId: r.refund.id,
      mode: "repayment_received", reason: " ", actorId: "mgr", role: "manager",
      businessDate: "2026-12-17", idempotencyKey: "rev1",
      settlementAccountId: r.accId })).toThrow(/reason/);
    const v = reverseCreditNote(r.pos, r.ledger, { refundId: r.refund.id,
      mode: "repayment_received", reason: "Customer repaid and took item",
      actorId: "mgr", role: "manager", businessDate: "2026-12-17",
      idempotencyKey: "rev1", settlementAccountId: r.accId,
      settlementMethod: "upi", removeRestockedStock: true });
    expect(accountBalance(v.ledger, r.accId)).toBe(21000);
    expect(v.pos.products[0].stockQty).toBe(8);
    expect(v.ledger.audit.some((a) => a.action === "pos.credit_note_reversed")).toBe(true);
  });

  // Reconciliation vs settlement (ORB-008..013 verification): sale 21000 on
  // 12-15, partial refund 10500 (cash, restocked) on 12-16, reversal 12-17.
  const reports = (pos: PosState) => ({
    saleDay: dailySales(pos, WS, "2026-12-15"),
    refundDay: dailySales(pos, WS, "2026-12-16"),
    reversalDay: dailySales(pos, WS, "2026-12-17"),
    period: posSalesReport(pos, WS, "2026-12-01", "2026-12-31"),
    refundEntries: refundReportEntries(pos, WS, "2026-12-01", "2026-12-31"),
    tax: posTaxSummary(pos, WS, "2026-12-01", "2026-12-31"),
  });

  it("document_only reconciliation: cash, ledger, reports and refundable all unchanged", () => {
    const r = refunded();
    const before = reports(r.pos);
    expect(before.period).toMatchObject({ grossPaise: 21000, refundsPaise: 10500, netPaise: 10500 });
    expect(before.refundDay.byMethod.cash).toBe(-10500);
    // Settlement inputs must be ignored entirely: no settlement occurs.
    const v = reverseCreditNote(r.pos, r.ledger, { refundId: r.refund.id,
      mode: "document_only", reason: "Void for reissue", actorId: "mgr", role: "manager",
      businessDate: "2026-12-17", idempotencyKey: "rev-doc",
      settlementAccountId: r.accId, settlementMethod: "upi", removeRestockedStock: true });
    expect(v.reversal).toMatchObject({ amountPaise: 10500, ledgerAmountPaise: 0,
      ledgerTransactionId: null, settlementAccountId: null, settlementMethod: null,
      stockRemovedQuantity: 0 });
    expect(accountBalance(v.ledger, r.accId)).toBe(10500);
    expect(v.ledger.transactions).toHaveLength(r.ledger.transactions.length);
    expect(v.ledger.entries).toHaveLength(r.ledger.entries.length);
    expect(v.pos.products[0].stockQty).toBe(9);
    // Reports identical to pre-reversal: refund still effective everywhere.
    expect(reports(v.pos)).toEqual(before);
    expect(v.pos.orders[0]).toMatchObject({ status: "partially_refunded", refundedPaise: 10500 });
    expect(v.pos.invoices[0].status).toBe("partially_credited");
    expect(v.pos.payments[0].status).toBe("partially_refunded");
    // Refundable is NOT restored: only the unrefunded unit remains, so the
    // voided document cannot be used to refund the same unit twice.
    const rem = remainingRefundable(v.pos, v.pos.orders[0]);
    expect(rem.remainingPaise).toBe(10500);
    expect(rem.perItem[0].remainingQuantity).toBe(1);
    expect(() => refundPartial(v.pos, v.ledger, { orderId: r.orderId,
      selections: [{ productId: "p1", quantity: 2 }], reason: "again",
      actorId: "mgr", role: "manager", businessDate: "2026-12-17",
      ledgerAccountId: r.accId, idempotencyKey: "r-double" })).toThrow(/only 1 refundable/);
    const rec = reconciliationSummary(v.ledger, WS);
    expect(rec).toMatchObject({ balanced: true, closingNetWorthPaise: 10500 });
    expect(rec.externalInPaise).toBe(before.period.netPaise);
  });

  it("payout_never_made reconciliation: original settlement restored, reports exclude refund", () => {
    const r = refunded();
    // A different stated account must not divert the correction: it mirrors
    // the original refund settlement (cash account) exactly.
    const other = createAccountWithOpening(r.ledger, { workspaceId: WS, name: "Bank",
      type: "bank", openingPaise: 0, openingOn: "2026-12-01", actorId: "owner",
      idempotencyKey: "open-bank" });
    const v = reverseCreditNote(r.pos, other.state, { refundId: r.refund.id,
      mode: "payout_never_made", reason: "Cash never left", actorId: "mgr",
      role: "manager", businessDate: "2026-12-17", idempotencyKey: "rev-payout",
      settlementAccountId: other.account.id, removeRestockedStock: true });
    expect(v.reversal).toMatchObject({ ledgerAmountPaise: 10500,
      settlementAccountId: r.accId, settlementMethod: "cash", stockRemovedQuantity: 1 });
    expect(accountBalance(v.ledger, r.accId)).toBe(21000);
    expect(accountBalance(v.ledger, other.account.id)).toBe(0);
    const rep = reports(v.pos);
    expect(rep.period).toMatchObject({ grossPaise: 21000, refundsPaise: 0,
      refundCount: 0, netPaise: 21000, taxPaise: 1000 });
    expect(rep.period.byMethod.cash).toBe(21000);
    expect(rep.refundDay).toMatchObject({ refundsPaise: 0, netPaise: 0 });
    expect(rep.reversalDay).toMatchObject({ grossPaise: 0, refundsPaise: 0, netPaise: 0 });
    expect(rep.refundEntries).toEqual([]);
    expect(rep.tax).toEqual([{ taxBps: 500, grossTaxPaise: 1000, refundTaxPaise: 0, netTaxPaise: 1000 }]);
    // Period report net reconciles to ledger balance/flows (effective basis:
    // the reversed refund is excluded, not re-dated to the reversal day).
    const rec = reconciliationSummary(v.ledger, WS);
    expect(rec).toMatchObject({ balanced: true, closingNetWorthPaise: 21000 });
    expect(rec.externalInPaise).toBe(rep.period.netPaise);
    expect(remainingRefundable(v.pos, v.pos.orders[0]).remainingPaise).toBe(21000);
  });

  it("repayment_received reconciliation: stated account/method credited, reports exclude refund", () => {
    const r = refunded();
    const other = createAccountWithOpening(r.ledger, { workspaceId: WS, name: "Bank",
      type: "bank", openingPaise: 0, openingOn: "2026-12-01", actorId: "owner",
      idempotencyKey: "open-bank" });
    const v = reverseCreditNote(r.pos, other.state, { refundId: r.refund.id,
      mode: "repayment_received", reason: "Customer repaid by UPI, took item",
      actorId: "mgr", role: "manager", businessDate: "2026-12-17",
      idempotencyKey: "rev-repay", settlementAccountId: other.account.id,
      settlementMethod: "upi", removeRestockedStock: true });
    expect(v.reversal).toMatchObject({ ledgerAmountPaise: 10500,
      settlementAccountId: other.account.id, settlementMethod: "upi",
      stockRemovedQuantity: 1 });
    // Cash stays at the post-refund balance; repayment lands in Bank.
    expect(accountBalance(v.ledger, r.accId)).toBe(10500);
    expect(accountBalance(v.ledger, other.account.id)).toBe(10500);
    const rep = reports(v.pos);
    expect(rep.period).toMatchObject({ grossPaise: 21000, refundsPaise: 0,
      refundCount: 0, netPaise: 21000, taxPaise: 1000 });
    expect(rep.refundEntries).toEqual([]);
    expect(rep.tax[0]).toMatchObject({ refundTaxPaise: 0, netTaxPaise: 1000 });
    const rec = reconciliationSummary(v.ledger, WS);
    expect(rec).toMatchObject({ balanced: true, closingNetWorthPaise: 21000 });
    expect(rec.externalInPaise).toBe(rep.period.netPaise);
    expect(v.pos.orders[0]).toMatchObject({ status: "completed", refundedPaise: 0 });
    expect(v.pos.invoices[0].status).toBe("issued");
    expect(remainingRefundable(v.pos, v.pos.orders[0]).remainingPaise).toBe(21000);
  });
});
