import { describe, it, expect } from "vitest";
import {
  postOwnerTransfer, consolidatedExternalFlows, reconciliationSummary,
  type OwnerTransferGroup,
} from "../index";
import {
  emptyLedger, seedCategories, createAccountWithOpening, postTransaction,
  totalBalance, netWorth,
} from "@orbis/personal";

const BIZ = "ws_biz050", PER = "ws_per050", MONTH = "2026-12";
/** Directive 010.19 workflow evidence (fictional): completed draw +
 *  contribution, reconciliation after both, no consolidated double-count,
 *  cashier owner-transfer denial. */
describe("010.19 One workflow evidence", () => {
  it("draw + contribution reconcile and eliminate consolidated", () => {
    let ledger = seedCategories(emptyLedger(), BIZ);
    ledger = seedCategories(ledger, PER);
    ledger.workspaces = [
      { id: BIZ, type: "business", name: "Demo Café", timezone: "Asia/Kolkata", archivedAt: null },
      { id: PER, type: "personal", name: "Personal", timezone: "Asia/Kolkata", archivedAt: null },
    ];
    const biz = createAccountWithOpening(ledger, { workspaceId: BIZ, name: "Business Bank", type: "bank",
      openingPaise: 10000000, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "b-open" });
    ledger = biz.state;
    const per = createAccountWithOpening(ledger, { workspaceId: PER, name: "Personal Bank", type: "bank",
      openingPaise: 2500000, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "p-open" });
    ledger = per.state;
    const cat = (ws: string, n: string) => ledger.categories.find((c) => c.workspaceId === ws && c.name === n)!.id;
    ledger = postTransaction(ledger, { workspaceId: BIZ, type: "income", accountId: biz.account.id,
      categoryId: cat(BIZ, "Other Income"), amountPaise: 5000000, occurredOn: "2026-12-05",
      description: "Café receipts (fictional)", actorId: "owner", idempotencyKey: "sales" }).state;
    ledger = postTransaction(ledger, { workspaceId: PER, type: "expense", accountId: per.account.id,
      categoryId: cat(PER, "Food & Dining"), amountPaise: 300000, occurredOn: "2026-12-06",
      description: "Household (fictional)", actorId: "owner", idempotencyKey: "food" }).state;

    const cashBefore = totalBalance(ledger, BIZ) + totalBalance(ledger, PER);
    const extBefore = consolidatedExternalFlows(ledger, BIZ, PER, MONTH);
    let groups: OwnerTransferGroup[] = [];

    // Completed owner draw ₹30,000 (drawings)
    let r = postOwnerTransfer(ledger, groups, { kind: "draw", businessWorkspaceId: BIZ,
      personalWorkspaceId: PER, businessAccountId: biz.account.id, personalAccountId: per.account.id,
      amountPaise: 3000000, occurredOn: "2026-12-10", actorId: "owner",
      idempotencyKey: "draw-1", actorRole: "owner" });
    ledger = r.ledger; groups = r.groups;
    expect(r.group.classification).toBe("drawings");
    expect(totalBalance(ledger, BIZ)).toBe(12000000);
    expect(totalBalance(ledger, PER)).toBe(5200000);

    // Completed owner contribution ₹10,000 (capital introduced)
    r = postOwnerTransfer(ledger, groups, { kind: "contribution", businessWorkspaceId: BIZ,
      personalWorkspaceId: PER, businessAccountId: biz.account.id, personalAccountId: per.account.id,
      amountPaise: 1000000, occurredOn: "2026-12-12", actorId: "owner",
      idempotencyKey: "contrib-1", actorRole: "owner" });
    ledger = r.ledger; groups = r.groups;
    expect(r.group.classification).toBe("capital_introduced");
    expect(totalBalance(ledger, BIZ)).toBe(13000000);
    expect(totalBalance(ledger, PER)).toBe(4200000);

    // No double-count: consolidated cash + external flows unchanged by transfers
    expect(totalBalance(ledger, BIZ) + totalBalance(ledger, PER)).toBe(cashBefore);
    const extAfter = consolidatedExternalFlows(ledger, BIZ, PER, MONTH);
    expect(extAfter.incomePaise).toBe(extBefore.incomePaise);
    expect(extAfter.expensePaise).toBe(extBefore.expensePaise);

    // Reconciliation after both operations; owner net cancels consolidated
    const rb = reconciliationSummary(ledger, BIZ);
    const rp = reconciliationSummary(ledger, PER);
    expect(rb.balanced).toBe(true);
    expect(rp.balanced).toBe(true);
    expect(rb.ownerNetPaise).toBe(-2000000);
    expect(rp.ownerNetPaise).toBe(2000000);
    expect(rb.ownerNetPaise + rp.ownerNetPaise).toBe(0);
    expect(rb.closingNetWorthPaise).toBe(netWorth(ledger, BIZ));
    expect(groups).toHaveLength(2);
    for (const g of groups) {
      expect(ledger.transactions.filter((t) => t.transferGroupId === g.id)).toHaveLength(2);
    }

    // Cashier cannot post/replay owner transfers (personal-data isolation)
    expect(() => postOwnerTransfer(ledger, groups, { kind: "draw", businessWorkspaceId: BIZ,
      personalWorkspaceId: PER, businessAccountId: biz.account.id, personalAccountId: per.account.id,
      amountPaise: 100000, occurredOn: "2026-12-13", actorId: "cashier",
      idempotencyKey: "draw-1", actorRole: "cashier" })).toThrow(/owner-only/);
  });
});
