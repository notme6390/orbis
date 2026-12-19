import { describe, it, expect } from "vitest";
import {
  emptyLedger, seedCategories, createAccountWithOpening, postTransaction,
  createRecurringItem, markRecurringPaid, advanceDate,
  parseTransactionImportRow, transactionImportKey, legacyTransactionImportKeys,
  planTransactionImport, type LedgerState, type TransactionImportRow,
} from "../index";

const WS = "ws_personal", ACTOR = "user1";
function fixture() {
  let s = seedCategories(emptyLedger(), WS);
  const foodCat = s.categories.find((c) => c.name === "Food & Dining")!.id;
  const a = createAccountWithOpening(s, {
    workspaceId: WS, name: "Bank", type: "bank", openingPaise: 5000000,
    openingOn: "2026-12-01", actorId: ACTOR, idempotencyKey: "open-a",
  });
  s = a.state;
  return { state: s, aId: a.account.id, foodCat };
}

describe("ORB-009 recurring anchor day", () => {
  it("advanceDate preserves the anchor across clamped months", () => {
    // Monthly: 31 Jan -> 28 Feb -> 31 Mar (no drift to the 28th).
    expect(advanceDate("2027-01-31", "monthly", 31)).toBe("2027-02-28");
    expect(advanceDate("2027-02-28", "monthly", 31)).toBe("2027-03-31");
    expect(advanceDate("2028-01-31", "monthly", 31)).toBe("2028-02-29"); // leap
    expect(advanceDate("2028-02-29", "monthly", 31)).toBe("2028-03-31");
    // Quarterly: 30 Nov -> 28/29 Feb -> 30 May.
    expect(advanceDate("2026-11-30", "quarterly", 30)).toBe("2027-02-28");
    expect(advanceDate("2027-02-28", "quarterly", 30)).toBe("2027-05-30");
    expect(advanceDate("2027-11-30", "quarterly", 30)).toBe("2028-02-29"); // leap
    expect(advanceDate("2028-02-29", "quarterly", 30)).toBe("2028-05-30");
    // Yearly leap anchor: 29 Feb -> 28 Feb -> back to 29 Feb in leap years.
    expect(advanceDate("2028-02-29", "yearly", 29)).toBe("2029-02-28");
    expect(advanceDate("2029-02-28", "yearly", 29)).toBe("2030-02-28");
    expect(advanceDate("2031-02-28", "yearly", 29)).toBe("2032-02-29");
    // Weekly ignores the anchor; no anchor keeps legacy clamp behaviour.
    expect(advanceDate("2027-01-31", "weekly", 31)).toBe("2027-02-07");
    expect(advanceDate("2027-02-28", "monthly")).toBe("2027-03-28");
    expect(() => advanceDate("2027-01-31", "monthly", 0)).toThrow(/Invalid anchor day/);
    expect(() => advanceDate("2027-01-31", "monthly", 32)).toThrow(/Invalid anchor day/);
  });

  it("create sets anchorDay from nextDueOn; mark-paid chains without drift", () => {
    const { state, aId, foodCat } = fixture();
    const r = createRecurringItem(state, {
      workspaceId: WS, name: "Rent", kind: "bill", amountPaise: 100000,
      categoryId: foodCat, accountId: aId, frequency: "monthly",
      nextDueOn: "2027-01-31", actorId: ACTOR,
    });
    expect(r.item.anchorDay).toBe(31);
    const feb = markRecurringPaid(r.state, { workspaceId: WS, itemId: r.item.id, paidOn: "2027-01-31", actorId: ACTOR });
    expect(feb.state.recurring[0].nextDueOn).toBe("2027-02-28");
    const mar = markRecurringPaid(feb.state, { workspaceId: WS, itemId: r.item.id, paidOn: "2027-02-28", actorId: ACTOR });
    expect(mar.state.recurring[0].nextDueOn).toBe("2027-03-31");
    expect(mar.state.recurring[0].anchorDay).toBe(31);
  });

  it("quarterly and yearly mark-paid preserve the anchor", () => {
    const { state, aId, foodCat } = fixture();
    const q = createRecurringItem(state, {
      workspaceId: WS, name: "Quarterly", kind: "subscription", amountPaise: 300000,
      categoryId: foodCat, accountId: aId, frequency: "quarterly",
      nextDueOn: "2026-11-30", actorId: ACTOR,
    });
    const q1 = markRecurringPaid(q.state, { workspaceId: WS, itemId: q.item.id, paidOn: "2026-11-30", actorId: ACTOR });
    expect(q1.state.recurring[0].nextDueOn).toBe("2027-02-28");
    const q2 = markRecurringPaid(q1.state, { workspaceId: WS, itemId: q.item.id, paidOn: "2027-02-28", actorId: ACTOR });
    expect(q2.state.recurring[0].nextDueOn).toBe("2027-05-30");

    const y = createRecurringItem(state, {
      workspaceId: WS, name: "Yearly", kind: "subscription", amountPaise: 120000,
      categoryId: foodCat, accountId: aId, frequency: "yearly",
      nextDueOn: "2028-02-29", actorId: ACTOR,
    });
    expect(y.item.anchorDay).toBe(29);
    let s = y.state;
    for (const paidOn of ["2028-02-29", "2029-02-28", "2030-02-28", "2031-02-28"]) {
      s = markRecurringPaid(s, { workspaceId: WS, itemId: y.item.id, paidOn, actorId: ACTOR }).state;
    }
    expect(s.recurring[0].nextDueOn).toBe("2032-02-29");
  });

  it("legacy item without anchorDay falls back to the due day and persists it", () => {
    const { state, aId, foodCat } = fixture();
    const r = createRecurringItem(state, {
      workspaceId: WS, name: "Legacy rent", kind: "bill", amountPaise: 100000,
      categoryId: foodCat, accountId: aId, frequency: "monthly",
      nextDueOn: "2027-01-31", actorId: ACTOR,
    });
    const legacy: LedgerState = JSON.parse(JSON.stringify(r.state));
    delete legacy.recurring[0].anchorDay;
    const feb = markRecurringPaid(legacy, { workspaceId: WS, itemId: r.item.id, paidOn: "2027-01-31", actorId: ACTOR });
    expect(feb.state.recurring[0].nextDueOn).toBe("2027-02-28");
    expect(feb.state.recurring[0].anchorDay).toBe(31); // fallback persisted
    const mar = markRecurringPaid(feb.state, { workspaceId: WS, itemId: r.item.id, paidOn: "2027-02-28", actorId: ACTOR });
    expect(mar.state.recurring[0].nextDueOn).toBe("2027-03-31");
  });
});

const coffee: TransactionImportRow = {
  date: "2026-12-01", type: "expense", description: "Coffee",
  category: "Food & Dining", amountPaise: 25000,
};

describe("ORB-010 CSV legacy + occurrence-aware dedup", () => {
  it("legacy keys use the pre-007A shape, including empty-description ambiguity", () => {
    expect(legacyTransactionImportKeys(coffee)).toEqual(["import:2026-12-01:expense:Coffee:25000"]);
    const emptyDesc = parseTransactionImportRow(["2026-12-01", "expense", "", "Food", "250"]);
    expect(emptyDesc.description).toBe("Imported");
    expect(legacyTransactionImportKeys(emptyDesc, "").sort()).toEqual([
      "import:2026-12-01:expense::25000",
      "import:2026-12-01:expense:Imported:25000",
    ]);
    // Raw (untrimmed) description spelling is also a candidate.
    expect(legacyTransactionImportKeys(coffee, " Coffee "))
      .toContain("import:2026-12-01:expense: Coffee :25000");
  });

  it("identical rows in one file all import first time; re-import skips both", () => {
    const first = planTransactionImport([], "acc1", [coffee, coffee]);
    expect(first.map((e) => e.duplicate)).toEqual([false, false]);
    expect(first[0].key).toBe(transactionImportKey("acc1", coffee));
    expect(first[1].key).toBe(`${transactionImportKey("acc1", coffee)}#2`);

    const existing = first.map((e) => e.key!);
    const reimport = planTransactionImport(existing, "acc1", [coffee, coffee]);
    expect(reimport.map((e) => e.duplicate)).toEqual([true, true]);

    // A later file with one extra identical row imports exactly one more.
    const extra = planTransactionImport(existing, "acc1", [coffee, coffee, coffee]);
    expect(extra.map((e) => e.duplicate)).toEqual([true, true, false]);
    expect(extra[2].key).toBe(`${transactionImportKey("acc1", coffee)}#3`);
  });

  it("a legacy-keyed posting counts as already imported", () => {
    const legacy = ["import:2026-12-01:expense:Coffee:25000"];
    expect(planTransactionImport(legacy, "acc1", [coffee])[0].duplicate).toBe(true);
    // Two identical rows against one legacy posting: one duplicate, one new.
    const plan = planTransactionImport(legacy, "acc1", [coffee, coffee]);
    expect(plan.map((e) => e.duplicate)).toEqual([true, false]);
    expect(plan[1].key).toBe(`${transactionImportKey("acc1", coffee)}#2`);
    // Re-import after that: legacy + #2 cover both rows.
    const again = planTransactionImport([...legacy, plan[1].key!], "acc1", [coffee, coffee]);
    expect(again.map((e) => e.duplicate)).toEqual([true, true]);
  });

  it("empty-description rows dedup against both legacy spellings", () => {
    const row = { ...parseTransactionImportRow(["2026-12-01", "expense", "", "Food", "250"]), rawDescription: "" };
    expect(planTransactionImport(["import:2026-12-01:expense::25000"], "acc1", [row])[0].duplicate).toBe(true);
    expect(planTransactionImport(["import:2026-12-01:expense:Imported:25000"], "acc1", [row])[0].duplicate).toBe(true);
  });

  it("new-key identity still separates account and category", () => {
    const existing = [transactionImportKey("acc1", coffee)];
    expect(planTransactionImport(existing, "acc2", [coffee])[0].duplicate).toBe(false);
    expect(planTransactionImport(existing, "acc1", [{ ...coffee, category: "Transport" }])[0].duplicate).toBe(false);
  });

  it("planned keys post through postTransaction and re-plan as duplicates", () => {
    const { state, aId, foodCat } = fixture();
    const rows = [coffee, coffee];
    let s = state;
    for (const entry of planTransactionImport([], aId, rows)) {
      const r = postTransaction(s, {
        workspaceId: WS, type: "expense", accountId: aId, categoryId: foodCat,
        amountPaise: coffee.amountPaise, occurredOn: coffee.date,
        description: coffee.description, actorId: ACTOR, idempotencyKey: entry.key!,
      });
      expect(r.duplicate).toBe(false);
      s = r.state;
    }
    expect(s.transactions.filter((t) => t.description === "Coffee")).toHaveLength(2);
    const keys = s.transactions.map((t) => t.idempotencyKey);
    expect(planTransactionImport(keys, aId, rows).every((e) => e.duplicate)).toBe(true);
    const extra = planTransactionImport(keys, aId, [coffee, coffee, coffee]);
    expect(extra.filter((e) => !e.duplicate)).toHaveLength(1);
  });
});
