import { describe, it, expect } from "vitest";
import {
  postOwnerTransfer, reverseOwnerTransfer, consolidatedExternalFlows, reconciliationSummary,
} from "../index";
import {
  emptyLedger, seedCategories, createAccountWithOpening, postTransaction,
  reverseTransaction, accountBalance, netWorth, type LedgerState,
} from "@orbis/personal";

const BIZ = "ws_biz", PER = "ws_per", OWNER = "owner1";
function fixture() {
  let ledger = seedCategories(emptyLedger(), BIZ);
  ledger = seedCategories(ledger, PER);
  const biz = createAccountWithOpening(ledger, {
    workspaceId: BIZ, name: "Biz Bank", type: "bank", openingPaise: 10000000,
    openingOn: "2026-12-01", actorId: OWNER, idempotencyKey: "b-open",
  });
  ledger = biz.state;
  const per = createAccountWithOpening(ledger, {
    workspaceId: PER, name: "Personal Bank", type: "bank", openingPaise: 2000000,
    openingOn: "2026-12-01", actorId: OWNER, idempotencyKey: "p-open",
  });
  ledger = per.state;
  const salary = ledger.categories.find((c) => c.workspaceId === BIZ && c.name === "Salary")!;
  const food = ledger.categories.find((c) => c.workspaceId === BIZ && c.name === "Food & Dining")!;
  ledger = postTransaction(ledger, {
    workspaceId: BIZ, type: "income", accountId: biz.account.id, categoryId: salary.id,
    amountPaise: 15000000, occurredOn: "2026-12-10", description: "Receipts",
    actorId: OWNER, idempotencyKey: "b-inc",
  }).state;
  ledger = postTransaction(ledger, {
    workspaceId: BIZ, type: "expense", accountId: biz.account.id, categoryId: food.id,
    amountPaise: 11800000, occurredOn: "2026-12-11", description: "Operating",
    actorId: OWNER, idempotencyKey: "b-exp",
  }).state;
  return { ledger, bizId: biz.account.id, perId: per.account.id };
}
function draw(ledger: LedgerState, bizId: string, perId: string) {
  return postOwnerTransfer(ledger, [], {
    kind: "draw", businessWorkspaceId: BIZ, personalWorkspaceId: PER,
    businessAccountId: bizId, personalAccountId: perId, amountPaise: 1200000,
    occurredOn: "2026-12-12", actorId: OWNER, idempotencyKey: "draw-1", actorRole: "owner",
  });
}

describe("owner transfer reversal (One)", () => {
  it("reverses both sides atomically, keeps classification, eliminates in consolidation", () => {
    const { ledger, bizId, perId } = fixture();
    const r = draw(ledger, bizId, perId);
    expect(accountBalance(r.ledger, bizId)).toBe(10000000 + 15000000 - 11800000 - 1200000);
    expect(accountBalance(r.ledger, perId)).toBe(2000000 + 1200000);

    const rev = reverseOwnerTransfer(r.ledger, r.groups, {
      groupId: r.group.id, occurredOn: "2026-12-20", reason: "wrong amount",
      actorId: OWNER, actorRole: "owner", idempotencyKey: "rev-1",
    });
    expect(rev.duplicate).toBe(false);
    expect(accountBalance(rev.ledger, bizId)).toBe(10000000 + 15000000 - 11800000);
    expect(accountBalance(rev.ledger, perId)).toBe(2000000);
    // Original group + headers marked reversed; reversal keeps draw/drawings.
    expect(rev.groups.find((g) => g.id === r.group.id)!.status).toBe("reversed");
    expect(rev.group.kind).toBe("draw");
    expect(rev.group.classification).toBe("drawings");
    expect(rev.group.reversalOfGroupId).toBe(r.group.id);
    const origTxns = rev.ledger.transactions.filter((t) => t.transferGroupId === r.group.id);
    expect(origTxns).toHaveLength(2);
    expect(origTxns.every((t) => t.status === "reversed")).toBe(true);
    // Consolidated external flows never include the draw or its reversal.
    const flows = consolidatedExternalFlows(rev.ledger, BIZ, PER, "2026-12");
    expect(flows.incomePaise).toBe(15000000);
    expect(flows.expensePaise).toBe(11800000);
    expect(flows.netPaise).toBe(3200000);
    // Reconciliation balances and owner net cancels.
    const bizRec = reconciliationSummary(rev.ledger, BIZ);
    const perRec = reconciliationSummary(rev.ledger, PER);
    expect(bizRec.balanced).toBe(true);
    expect(perRec.balanced).toBe(true);
    expect(bizRec.ownerNetPaise + perRec.ownerNetPaise).toBe(0);
    expect(bizRec.closingNetWorthPaise).toBe(netWorth(rev.ledger, BIZ));

    // Exact replay duplicates; new key second reversal and reversing the
    // reversal are rejected; same key different payload throws.
    expect(reverseOwnerTransfer(rev.ledger, rev.groups, {
      groupId: r.group.id, occurredOn: "2026-12-20", reason: "wrong amount",
      actorId: OWNER, actorRole: "owner", idempotencyKey: "rev-1",
    }).duplicate).toBe(true);
    expect(() => reverseOwnerTransfer(rev.ledger, rev.groups, {
      groupId: r.group.id, occurredOn: "2026-12-21", reason: "again",
      actorId: OWNER, actorRole: "owner", idempotencyKey: "rev-2",
    })).toThrow(/already reversed/);
    expect(() => reverseOwnerTransfer(rev.ledger, rev.groups, {
      groupId: rev.group.id, occurredOn: "2026-12-21", reason: "undo undo",
      actorId: OWNER, actorRole: "owner", idempotencyKey: "rev-3",
    })).toThrow(/cannot be reversed/);
    expect(() => reverseOwnerTransfer(rev.ledger, rev.groups, {
      groupId: r.group.id, occurredOn: "2026-12-20", reason: "different",
      actorId: OWNER, actorRole: "owner", idempotencyKey: "rev-1",
    })).toThrow(/different payload/);
  });

  it("staff cannot reverse or replay; pre-dated and reasonless reversals rejected", () => {
    const { ledger, bizId, perId } = fixture();
    const r = draw(ledger, bizId, perId);
    expect(() => reverseOwnerTransfer(r.ledger, r.groups, {
      groupId: r.group.id, occurredOn: "2026-12-20", reason: "x",
      actorId: "cashier1", actorRole: "cashier", idempotencyKey: "rev-s",
    })).toThrow(/owner-only/);
    expect(() => postOwnerTransfer(r.ledger, r.groups, {
      kind: "draw", businessWorkspaceId: BIZ, personalWorkspaceId: PER,
      businessAccountId: bizId, personalAccountId: perId, amountPaise: 1200000,
      occurredOn: "2026-12-12", actorId: OWNER, idempotencyKey: "draw-1", actorRole: "manager",
    })).toThrow(/owner-only/);
    expect(() => reverseOwnerTransfer(r.ledger, r.groups, {
      groupId: r.group.id, occurredOn: "2026-12-01", reason: "early",
      actorId: OWNER, actorRole: "owner", idempotencyKey: "rev-early",
    })).toThrow(/before the original/);
    expect(() => reverseOwnerTransfer(r.ledger, r.groups, {
      groupId: r.group.id, occurredOn: "2026-12-20", reason: "  ",
      actorId: OWNER, actorRole: "owner", idempotencyKey: "rev-noreason",
    })).toThrow(/reason is required/);
  });

  it("archived accounts do not block unwinding; single-sided reversal is blocked", () => {
    const { ledger, bizId, perId } = fixture();
    const r = draw(ledger, bizId, perId);
    const perTxn = r.ledger.transactions.find(
      (t) => t.transferGroupId === r.group.id && t.workspaceId === PER)!;
    expect(() => reverseTransaction(r.ledger, {
      workspaceId: PER, transactionId: perTxn.id, occurredOn: "2026-12-20",
      reason: "undo", actorId: OWNER, idempotencyKey: "rev-single",
    })).toThrow(/Orbis One/);
    const archived: LedgerState = JSON.parse(JSON.stringify(r.ledger));
    archived.accounts.find((a) => a.id === perId)!.archivedAt = "2026-12-15T00:00:00Z";
    const rev = reverseOwnerTransfer(archived, r.groups, {
      groupId: r.group.id, occurredOn: "2026-12-20", reason: "unwind",
      actorId: OWNER, actorRole: "owner", idempotencyKey: "rev-arch",
    });
    expect(accountBalance(rev.ledger, perId)).toBe(2000000);
  });
});

describe("reconciliation identity", () => {
  it("balances with opening, external flows, draw and unlinked debt", () => {
    const { ledger, bizId, perId } = fixture();
    const r = draw(ledger, bizId, perId);
    const s: LedgerState = JSON.parse(JSON.stringify(r.ledger));
    s.debts.push({
      id: "legacy", workspaceId: PER, name: "Old loan", lender: "X",
      principalPaise: 500000, outstandingPaise: 300000, interestRateBps: 0,
      emiPaise: 0, dueDay: 1, archivedAt: null,
    });
    const per = reconciliationSummary(s, PER);
    expect(per.openingPaise).toBe(2000000);
    expect(per.ownerNetPaise).toBe(1200000);
    expect(per.unlinkedDebtPaise).toBe(300000);
    expect(per.closingNetWorthPaise).toBe(2000000 + 1200000 - 300000);
    expect(per.balanced).toBe(true);
    expect(reconciliationSummary(s, BIZ).balanced).toBe(true);
  });
});
