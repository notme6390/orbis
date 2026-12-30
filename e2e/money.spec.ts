import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import {
  acceptNextDialog,
  expect,
  expectAlert,
  expectNotice,
  marker,
  navTo,
  selectByTextPrefix,
  signOut,
  test,
  trackPageErrors,
} from "./fixtures/test";
import { APPS } from "./fixtures/env";

/**
 * Orbis Money — demo mode (fictional seed, localStorage). Authenticated via
 * the setup-money storageState; every test gets an isolated copy.
 */

async function addTransaction(
  page: Page,
  opts: {
    type: "expense" | "income" | "transfer";
    amount: string;
    description: string;
    accountPrefix?: string;
    toAccountPrefix?: string;
    category?: string;
  },
): Promise<void> {
  await navTo(page, "Transactions");
  await page.getByLabel("Type", { exact: true }).selectOption(opts.type);
  await page.getByLabel("Amount (₹)").fill(opts.amount);
  await selectByTextPrefix(
    page.getByLabel(opts.type === "transfer" ? "From account" : "Account", { exact: true }),
    opts.accountPrefix ?? "Demo Bank Account",
  );
  if (opts.type === "transfer") {
    await selectByTextPrefix(
      page.getByLabel("To account", { exact: true }),
      opts.toAccountPrefix ?? "Cash Wallet",
    );
  } else if (opts.category) {
    await page.getByLabel("Category", { exact: true }).selectOption({ label: opts.category });
  }
  await page.getByLabel("Description").fill(opts.description);
  await page.getByRole("button", { name: `Record ${opts.type}` }).click();
  await expectNotice(page, "Transaction recorded.");
}

async function searchTransactions(page: Page, text: string): Promise<void> {
  await navTo(page, "Transactions");
  await page.getByLabel("Search", { exact: true }).fill(text);
}

async function readAccountBalance(page: Page, accountName: string): Promise<string> {
  await navTo(page, "Accounts");
  const card = page.locator("section").filter({
    has: page.getByRole("heading", { name: accountName, exact: true }),
  });
  await expect(card).toBeVisible();
  return (await card.locator("p.font-display").textContent())?.trim() ?? "";
}

async function readDebtOutstanding(page: Page, debtName: string): Promise<string> {
  await navTo(page, "Debts");
  const card = page.locator("section").filter({
    has: page.getByRole("heading", { name: debtName, exact: true }),
  });
  await expect(card).toBeVisible();
  return (await card.locator("p.font-display").textContent())?.trim() ?? "";
}

async function readReportsMetricPaise(page: Page, label: "Income" | "Expenses" | "Net worth"): Promise<number> {
  await navTo(page, "Reports");
  await expect(page.getByText(/Monthly report/)).toBeVisible();
  const text = await page.locator("dt").filter({ hasText: new RegExp(`^${label}$`) }).first()
    .locator("xpath=following-sibling::dd[1]").innerText();
  return parseInrPaise(text);
}

function parseInrPaise(text: string): number {
  const normalized = text.replace(/\u2212/g, "-").replace(/[₹,\s]/g, "");
  const num = Number(normalized);
  if (!Number.isFinite(num)) throw new Error(`Could not parse INR amount: "${text}"`);
  return Math.round(num * 100);
}

test.describe("Orbis Money core", () => {
  test("@smoke dashboard shows fictional seed, demo labelling, no page errors", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto("/");
    await expect(page).toHaveTitle("Orbis Money — Intelligent Personal Finance | ORBIS");
    await expect(page.getByRole("note", { name: "Demo mode notice" })).toBeVisible();
    await expect(page.getByText(/fictional seed data/)).toBeVisible();
    await expect(page.getByText("Total balance (assets)")).toBeVisible();
    await expect(page.getByText("Net worth", { exact: true })).toBeVisible();
    await expect(page.getByText("Income this month")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Recent transactions" })).toBeVisible();
    await expect(page.getByText("Demo salary (fictional)")).toBeVisible();
    await expect(page.getByText("Budget utilization")).toBeVisible();
    // Keyboard: nav is real buttons, focusable and activatable.
    const accounts = page
      .getByRole("navigation", { name: "Main" })
      .getByRole("button", { name: "Accounts", exact: true });
    await accounts.focus();
    await expect(accounts).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(accounts).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("heading", { name: "Demo Bank Account" })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("add expense, find it by search, persists after reload", async ({ page }) => {
    const desc = marker("e2e-expense");
    await page.goto("/");
    await addTransaction(page, {
      type: "expense", amount: "123.45", description: desc, category: "Food & Dining",
    });
    await searchTransactions(page, desc);
    const row = page.locator("li").filter({ hasText: desc });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("₹123.45");
    await expect(row).toContainText("Food & Dining");

    await page.reload();
    await searchTransactions(page, desc);
    await expect(page.locator("li").filter({ hasText: desc })).toHaveCount(1);
  });

  test("income and inter-account transfer post with correct types", async ({ page }) => {
    const income = marker("e2e-income");
    const transfer = marker("e2e-transfer");
    await page.goto("/");
    await addTransaction(page, {
      type: "income", amount: "1000", description: income, category: "Salary",
    });
    await addTransaction(page, { type: "transfer", amount: "250", description: transfer });

    await searchTransactions(page, income);
    await expect(page.locator("li").filter({ hasText: income })).toContainText("income");
    await searchTransactions(page, transfer);
    const row = page.locator("li").filter({ hasText: transfer });
    await expect(row).toContainText("transfer");
    await expect(row).toContainText("₹250");
  });

  test("partial refund via financial dialog, then reversal preserves history", async ({ page }) => {
    const desc = marker("e2e-refundable");
    await page.goto("/");
    const initialBalanceText = await readAccountBalance(page, "Demo Bank Account");
    const initialPaise = parseInrPaise(initialBalanceText);

    await addTransaction(page, {
      type: "expense", amount: "200", description: desc, category: "Shopping",
    });
    await searchTransactions(page, desc);
    const row = page.locator("li").filter({ hasText: desc });

    const refundBtn = row.getByRole("button", { name: "Refund", exact: true });
    await refundBtn.click();
    const refundDialog = page.getByRole("dialog", { name: "Record refund" });
    await expect(refundDialog).toBeVisible();
    await expect(refundDialog).toHaveAttribute("aria-modal", "true");
    const refundInput = refundDialog.getByLabel(/Refund amount in ₹/);
    await expect(refundInput).toBeVisible();
    await expect(refundInput).toBeFocused();
    await expect(refundInput).toHaveValue("200");
    await refundInput.fill("50");
    await expect(refundInput).toHaveValue("50");
    await refundDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(refundDialog).toBeHidden();
    await expect(refundBtn).toBeFocused();
    await expectNotice(page, "Refund recorded.");
    await searchTransactions(page, `Refund: ${desc}`);
    await expect(page.locator("li").filter({ hasText: `Refund: ${desc}` })).toContainText("₹50");
    expect(parseInrPaise(await readAccountBalance(page, "Demo Bank Account"))).toBe(initialPaise - 15000);

    // Domain guard (ORB-003): an expense with active refunds cannot be
    // reversed directly — reverse the refund first, then the original.
    await searchTransactions(page, `Refund: ${desc}`);
    const refundRow = page.locator("li").filter({ hasText: `Refund: ${desc}` });
    await refundRow.getByRole("button", { name: "Reverse", exact: true }).click();
    const refundReverseDialog = page.getByRole("dialog", { name: "Reverse transaction" });
    await expect(refundReverseDialog).toBeVisible();
    await expect(refundReverseDialog).toHaveAttribute("aria-modal", "true");
    const refundReasonInput = refundReverseDialog.getByLabel(/Reason for reversal/);
    await expect(refundReasonInput).toBeVisible();
    await expect(refundReasonInput).toBeFocused();
    await refundReasonInput.fill("e2e refund reversal");
    await expect(refundReasonInput).toHaveValue("e2e refund reversal");
    await refundReverseDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(refundReverseDialog).toBeHidden();
    await expectNotice(page, "Reversal posted.");

    await searchTransactions(page, desc);
    const original = page.locator("li").filter({ hasText: desc })
      .filter({ hasNotText: "Refund:" }).filter({ hasNotText: "Reversal:" });
    await original.getByRole("button", { name: "Reverse", exact: true }).click();
    const reverseDialog = page.getByRole("dialog", { name: "Reverse transaction" });
    await expect(reverseDialog).toBeVisible();
    await expect(reverseDialog).toHaveAttribute("aria-modal", "true");
    const reverseReasonInput = reverseDialog.getByLabel(/Reason for reversal/);
    await expect(reverseReasonInput).toBeVisible();
    await expect(reverseReasonInput).toBeFocused();
    await reverseReasonInput.fill("e2e reversal reason");
    await expect(reverseReasonInput).toHaveValue("e2e reversal reason");
    await reverseDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(reverseDialog).toBeHidden();
    await expectNotice(page, "Reversal posted.");
    await expect(original).toContainText("reversed");
    await expect(page.locator("li").filter({ hasText: `Reversal: ${desc}` })).toHaveCount(1);
    await expect(page.locator("li").filter({ hasText: `Reversal: Refund: ${desc}` })).toHaveCount(1);
    expect(await readAccountBalance(page, "Demo Bank Account")).toBe(initialBalanceText);
  });

  test("create account, budget, goal + contribution, recurring item and debt", async ({ page }) => {
    const account = marker("E2E Account");
    const goal = marker("E2E Goal");
    const recurring = marker("E2E Subscription");
    const debt = marker("E2E Loan");
    await page.goto("/");

    await navTo(page, "Accounts");
    await page.getByLabel("Name", { exact: true }).fill(account);
    await page.getByLabel("Opening balance (₹)").fill("5000");
    await page.getByRole("button", { name: "Create account" }).click();
    await expectNotice(page, /Account created/);
    await expect(page.getByRole("heading", { name: account })).toBeVisible();

    await navTo(page, "Budgets");
    await page.getByLabel("Category", { exact: true }).selectOption({ label: "Transport" });
    await page.getByLabel("Monthly limit (₹)").fill("4000");
    await page.getByRole("button", { name: "Save budget" }).click();
    await expectNotice(page, /Budget saved/);
    await expect(page.getByText(/₹4,000/)).toBeVisible();

    await navTo(page, "Goals");
    await page.getByLabel("Name", { exact: true }).fill(goal);
    await page.getByLabel("Target (₹)").fill("10000");
    await page.getByRole("button", { name: "Create goal" }).click();
    await expectNotice(page, "Goal created.");
    const goalCard = page.locator("section").filter({ hasText: goal });
    const contributeBtn = goalCard.getByRole("button", { name: "Add contribution" });
    await contributeBtn.click();
    const contributionDialog = page.getByRole("dialog", { name: "Goal contribution" });
    await expect(contributionDialog).toBeVisible();
    await expect(contributionDialog).toHaveAttribute("aria-modal", "true");
    const contributionInput = contributionDialog.getByLabel(/Contribution amount in ₹/);
    await expect(contributionInput).toBeVisible();
    await expect(contributionInput).toBeFocused();
    await contributionInput.fill("500");
    await expect(contributionInput).toHaveValue("500");
    await contributionDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(contributionDialog).toBeHidden();
    await expect(contributeBtn).toBeFocused();
    await expectNotice(page, "Contribution recorded.");
    await expect(goalCard).toContainText("₹500 of ₹10,000");

    await navTo(page, "Bills & Subs");
    await page.getByLabel("Name", { exact: true }).fill(recurring);
    await page.getByLabel("Amount (₹)").fill("299");
    await selectByTextPrefix(page.getByLabel("Account", { exact: true }), "Demo Bank Account");
    await page.getByRole("button", { name: "Save recurring item" }).click();
    await expectNotice(page, /Recurring item saved/);
    await expect(page.getByText(recurring)).toBeVisible();

    await navTo(page, "Debts");
    await page.getByLabel("Name", { exact: true }).fill(debt);
    await page.getByLabel("Lender").fill("E2E Fictional Lender");
    await page.getByLabel("Principal (₹)").fill("50000");
    await page.getByLabel("Outstanding (₹)").fill("48000");
    await page.getByLabel("EMI (₹)").fill("2500");
    await page.getByRole("button", { name: "Save debt" }).click();
    await expect(page.getByRole("heading", { name: debt })).toBeVisible();
  });

  test("reports render and settings adds a category", async ({ page }) => {
    const category = marker("E2E Category");
    await page.goto("/");
    await navTo(page, "Reports");
    await expect(page.getByText(/Monthly report/)).toBeVisible();
    await expect(page.getByText("Category breakdown", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Budget performance" })).toBeVisible();

    await navTo(page, "Settings");
    await expect(page.getByRole("heading", { name: "Profile & workspace" })).toBeVisible();
    await page.getByLabel("New category").fill(category);
    await page.getByRole("button", { name: "Add category" }).click();
    await expectNotice(page, "Category added.");
    await expect(page.getByText(category)).toBeVisible();
  });

  test("CSV export downloads seed rows; CSV import posts and dedupes", async ({ page }) => {
    const desc = marker("e2e-imported");
    const todayIST = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    await page.goto("/");
    await navTo(page, "Import / Export");

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Export CSV", exact: true }).click(),
    ]);
    expect(download.suggestedFilename()).toBe("orbis-money-transactions.csv");
    const csvPath = await download.path();
    expect(csvPath).toBeTruthy();
    expect(await readFile(csvPath!, "utf8")).toContain("Demo salary (fictional)");

    await selectByTextPrefix(page.getByLabel("Import into account"), "Demo Bank Account");
    const csv = [
      "date,type,description,category,amount_rupees",
      `${todayIST},expense,${desc},Food & Dining,42.50`,
      `${todayIST},expense,${desc},Food & Dining,42.50`,
      `${todayIST},bogus,${desc}-bad,Food & Dining,10`,
    ].join("\n");
    await page.getByLabel("CSV file").setInputFiles({
      name: "e2e-import.csv", mimeType: "text/csv", buffer: Buffer.from(csv),
    });
    await expect(page.getByText(/Preview: 4 row\(s\)/)).toBeVisible();
    const alertDialog = acceptNextDialog(page);
    await page.getByRole("button", { name: "Import these rows" }).click();
    // ORB-010: identical rows in one file are legitimate and both import;
    // re-importing the same file skips both as duplicates.
    expect(await alertDialog).toContain("Imported 2 row(s), 1 error(s) listed below");
    const alertDialog2 = acceptNextDialog(page);
    await page.getByRole("button", { name: "Import these rows" }).click();
    expect(await alertDialog2).toContain("Imported 0 row(s), skipped 2 duplicate(s), 1 error(s) listed below");

    await searchTransactions(page, desc);
    await expect(
      page.locator("li").filter({ hasText: desc }).filter({ hasNotText: "-bad" }),
    ).toHaveCount(2);
  });
});

test.describe("Orbis Money failure paths", () => {
  test("invalid, zero and negative amounts are rejected, nothing posts", async ({ page }) => {
    const desc = marker("e2e-invalid");
    await page.goto("/");
    await navTo(page, "Transactions");
    await page.getByLabel("Description").fill(desc);
    await selectByTextPrefix(page.getByLabel("Account", { exact: true }), "Demo Bank Account");

    for (const [amount, message] of [
      ["abc", /Invalid amount/],
      ["0", /greater than zero/],
      ["-50", /greater than zero/],
      ["1.234", /Invalid amount/],
    ] as const) {
      await page.getByLabel("Amount (₹)").fill(amount);
      await page.getByRole("button", { name: "Record expense" }).click();
      await expectAlert(page, message);
    }
    await searchTransactions(page, desc);
    await expect(page.getByText("No transactions match")).toBeVisible();
  });

  test("transfer to the same account is rejected", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Transactions");
    await page.getByLabel("Type", { exact: true }).selectOption("transfer");
    await page.getByLabel("Amount (₹)").fill("100");
    await selectByTextPrefix(page.getByLabel("From account"), "Demo Bank Account");
    await selectByTextPrefix(page.getByLabel("To account"), "Demo Bank Account");
    await page.getByLabel("Description").fill(marker("e2e-same-account"));
    await page.getByRole("button", { name: "Record transfer" }).click();
    await expectAlert(page, "Choose two different accounts");
  });

  test("double-submit posts exactly once (idempotency)", async ({ page }) => {
    const desc = marker("e2e-double-click");
    await page.goto("/");
    await navTo(page, "Transactions");
    await page.getByLabel("Amount (₹)").fill("77");
    await selectByTextPrefix(page.getByLabel("Account", { exact: true }), "Cash Wallet");
    await page.getByLabel("Description").fill(desc);
    await page.getByRole("button", { name: "Record expense" }).dblclick();
    await expectNotice(page, "Transaction recorded.");
    await searchTransactions(page, desc);
    await expect(page.locator("li").filter({ hasText: desc })).toHaveCount(1);
  });

  test("cancelling refund/reversal dialogs changes nothing", async ({ page }) => {
    const desc = marker("e2e-cancel");
    await page.goto("/");
    await addTransaction(page, { type: "expense", amount: "90", description: desc });
    const balanceBefore = await readAccountBalance(page, "Demo Bank Account");
    await searchTransactions(page, desc);
    const row = page.locator("li").filter({ hasText: desc });
    const refundBtn = row.getByRole("button", { name: "Refund", exact: true });
    const reverseBtn = row.getByRole("button", { name: "Reverse", exact: true });

    // Cancel button on Refund dialog discards entered amount and restores focus.
    await refundBtn.click();
    const refundDialog = page.getByRole("dialog", { name: "Record refund" });
    await expect(refundDialog).toBeVisible();
    await expect(refundDialog).toHaveAttribute("aria-modal", "true");
    const refundInput = refundDialog.getByLabel(/Refund amount in ₹/);
    await expect(refundInput).toBeFocused();
    await refundInput.fill("50");
    await refundDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(refundDialog).toBeHidden();
    await expect(refundBtn).toBeFocused();

    // Escape key on Refund dialog cancels with no mutation and restores focus.
    await refundBtn.click();
    await expect(refundDialog).toBeVisible();
    await refundDialog.getByLabel(/Refund amount in ₹/).fill("40");
    await page.keyboard.press("Escape");
    await expect(refundDialog).toBeHidden();
    await expect(refundBtn).toBeFocused();

    // Cancel button on Reverse dialog discards entered reason and restores focus.
    await reverseBtn.click();
    const reverseDialog = page.getByRole("dialog", { name: "Reverse transaction" });
    await expect(reverseDialog).toBeVisible();
    await expect(reverseDialog).toHaveAttribute("aria-modal", "true");
    const reverseInput = reverseDialog.getByLabel(/Reason for reversal/);
    await expect(reverseInput).toBeFocused();
    await reverseInput.fill("cancelled reversal");
    await reverseDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(reverseDialog).toBeHidden();
    await expect(reverseBtn).toBeFocused();

    // Escape key on Reverse dialog cancels with no mutation and restores focus.
    await reverseBtn.click();
    await expect(reverseDialog).toBeVisible();
    await reverseDialog.getByLabel(/Reason for reversal/).fill("escape reversal");
    await page.keyboard.press("Escape");
    await expect(reverseDialog).toBeHidden();
    await expect(reverseBtn).toBeFocused();

    await searchTransactions(page, desc);
    await expect(page.locator("li").filter({ hasText: desc })).toHaveCount(1);
    await expect(page.locator("li").filter({ hasText: `Refund: ${desc}` })).toHaveCount(0);
    await expect(page.locator("li").filter({ hasText: `Reversal: ${desc}` })).toHaveCount(0);
    await expect(row).not.toContainText("reversed");
    expect(await readAccountBalance(page, "Demo Bank Account")).toBe(balanceBefore);
  });

  test("EMI payment dialog: invalid amounts rejected and cancellation before confirm changes nothing", async ({ page }) => {
    await page.goto("/");
    const bankBefore = await readAccountBalance(page, "Demo Bank Account");
    const cashBefore = await readAccountBalance(page, "Cash Wallet");
    const outstandingBefore = await readDebtOutstanding(page, "Demo personal loan");

    const debtCard = page.locator("section").filter({
      has: page.getByRole("heading", { name: "Demo personal loan", exact: true }),
    });
    const recordBtn = debtCard.getByRole("button", { name: "Record Payment", exact: true });

    // Escape on initial Record Payment dialog cancels cleanly and restores focus.
    await recordBtn.click();
    const paymentDialog = page.getByRole("dialog", { name: "Record Payment" });
    await expect(paymentDialog).toBeVisible();
    await expect(paymentDialog).toHaveAttribute("aria-modal", "true");
    await expect(paymentDialog.getByLabel(/Pay from account/)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(paymentDialog).toBeHidden();
    await expect(recordBtn).toBeFocused();

    // Invalid totals, interest > total, and principal > outstanding are rejected via alert.
    for (const [total, interest, expectedMessage] of [
      ["abc", "0", /Enter valid payment and interest amounts/],
      ["0", "0", /Total payment must be greater than zero/],
      ["-100", "0", /Total payment must be greater than zero/],
      ["1000", "1500", /Interest must be between zero and the total payment/],
      ["200000", "0", /Principal portion exceeds outstanding/],
    ] as const) {
      await recordBtn.click();
      await expect(paymentDialog).toBeVisible();
      await paymentDialog.getByLabel(/Total payment in ₹/).fill(total);
      await paymentDialog.getByLabel(/interest portion in ₹/).fill(interest);
      const alertPromise = acceptNextDialog(page);
      await paymentDialog.getByRole("button", { name: "Confirm", exact: true }).click();
      expect(await alertPromise).toMatch(expectedMessage);
      await expect(paymentDialog).toBeHidden();
    }

    // Cancel on final Confirm payment dialog changes nothing.
    await recordBtn.click();
    await expect(paymentDialog).toBeVisible();
    await selectByTextPrefix(paymentDialog.getByLabel(/Pay from account/), "Cash Wallet");
    await paymentDialog.getByLabel(/Total payment in ₹/).fill("1000");
    await paymentDialog.getByLabel(/interest portion in ₹/).fill("100");
    await paymentDialog.getByRole("button", { name: "Confirm", exact: true }).click();

    const confirmDialog = page.getByRole("dialog", { name: "Confirm payment" });
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toHaveAttribute("aria-modal", "true");
    const confirmInput = confirmDialog.getByLabel(/Type CONFIRM to proceed/);
    await expect(confirmInput).toBeFocused();
    await expect(confirmDialog.locator("label")).toContainText("Cash Wallet");
    await expect(confirmDialog.locator("label")).toContainText("total ₹1,000");
    await expect(confirmDialog.locator("label")).toContainText("interest ₹100");
    await expect(confirmDialog.locator("label")).toContainText("principal ₹900");
    await expect(confirmDialog.locator("label")).toContainText("remaining outstanding after payment ₹1,63,100");
    await confirmDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(confirmDialog).toBeHidden();

    // Non-CONFIRM text in final confirmation aborts without recording payment.
    await recordBtn.click();
    await expect(paymentDialog).toBeVisible();
    await selectByTextPrefix(paymentDialog.getByLabel(/Pay from account/), "Cash Wallet");
    await paymentDialog.getByLabel(/Total payment in ₹/).fill("1000");
    await paymentDialog.getByLabel(/interest portion in ₹/).fill("100");
    await paymentDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByLabel(/Type CONFIRM to proceed/).fill("NO");
    await confirmDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(confirmDialog).toBeHidden();

    expect(await readDebtOutstanding(page, "Demo personal loan")).toBe(outstandingBefore);
    expect(await readAccountBalance(page, "Demo Bank Account")).toBe(bankBefore);
    expect(await readAccountBalance(page, "Cash Wallet")).toBe(cashBefore);
  });

  test("EMI payment dialog: selects Cash Wallet, confirms principal and interest, debits selected account", async ({ page }) => {
    await page.goto("/");
    const expenseBeforePaise = await readReportsMetricPaise(page, "Expenses");
    const incomeBeforePaise = await readReportsMetricPaise(page, "Income");
    const netWorthBeforePaise = await readReportsMetricPaise(page, "Net worth");
    const bankBeforePaise = parseInrPaise(await readAccountBalance(page, "Demo Bank Account"));
    const cashBeforePaise = parseInrPaise(await readAccountBalance(page, "Cash Wallet"));
    const outstandingBeforePaise = parseInrPaise(await readDebtOutstanding(page, "Demo personal loan"));

    const debtCard = page.locator("section").filter({
      has: page.getByRole("heading", { name: "Demo personal loan", exact: true }),
    });
    await debtCard.getByRole("button", { name: "Record Payment", exact: true }).click();

    const paymentDialog = page.getByRole("dialog", { name: "Record Payment" });
    await expect(paymentDialog).toBeVisible();
    await expect(paymentDialog).toHaveAttribute("aria-modal", "true");
    const sourceSelect = paymentDialog.getByLabel(/Pay from account/);
    await expect(sourceSelect).toBeFocused();
    await selectByTextPrefix(sourceSelect, "Cash Wallet");
    const totalInput = paymentDialog.getByLabel(/Total payment in ₹/);
    await expect(totalInput).toHaveValue("8700");
    await totalInput.fill("1200");
    const interestInput = paymentDialog.getByLabel(/interest portion in ₹/);
    await interestInput.fill("200");
    await paymentDialog.getByRole("button", { name: "Confirm", exact: true }).click();

    const confirmDialog = page.getByRole("dialog", { name: "Confirm payment" });
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toHaveAttribute("aria-modal", "true");
    const confirmLabel = confirmDialog.locator("label");
    await expect(confirmLabel).toContainText("Cash Wallet (cash");
    await expect(confirmLabel).toContainText("total ₹1,200");
    await expect(confirmLabel).toContainText("interest ₹200");
    await expect(confirmLabel).toContainText("principal ₹1,000");
    await expect(confirmLabel).toContainText("remaining outstanding after payment ₹1,63,000");
    const confirmInput = confirmDialog.getByLabel(/Type CONFIRM to proceed/);
    await expect(confirmInput).toBeFocused();
    await confirmInput.fill("CONFIRM");
    await confirmDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(confirmDialog).toBeHidden();
    await expectNotice(page, "Repayment recorded: cash out, outstanding reduced by principal, interest expensed.");

    // FI-69 financial deltas: cash -₹1,200, bank unchanged, principal -₹1,000,
    // monthly expenses +₹200 (interest only), net worth -₹200, income unchanged.
    expect(parseInrPaise(await readDebtOutstanding(page, "Demo personal loan"))).toBe(outstandingBeforePaise - 100000);
    expect(parseInrPaise(await readAccountBalance(page, "Cash Wallet"))).toBe(cashBeforePaise - 120000);
    expect(parseInrPaise(await readAccountBalance(page, "Demo Bank Account"))).toBe(bankBeforePaise);
    expect(await readReportsMetricPaise(page, "Expenses")).toBe(expenseBeforePaise + 20000);
    expect(await readReportsMetricPaise(page, "Income")).toBe(incomeBeforePaise);
    expect(await readReportsMetricPaise(page, "Net worth")).toBe(netWorthBeforePaise - 20000);

    // FI-62 Dashboard presentation: -₹1,200 and Principal ₹1,000 · Interest ₹200.
    await navTo(page, "Dashboard");
    const dashRow = page.locator("li").filter({ hasText: "Debt payment — Demo personal loan" });
    await expect(dashRow).toHaveCount(1);
    await expect(dashRow).toContainText("−₹1,200");
    await expect(dashRow).toContainText("Principal ₹1,000 · Interest ₹200");

    // FI-62 Transactions collapsed presentation + expanded double-entry details.
    await searchTransactions(page, "Debt payment — Demo personal loan");
    const paymentRow = page.locator("li").filter({ hasText: "Debt payment — Demo personal loan" });
    await expect(paymentRow).toHaveCount(1);
    await expect(paymentRow).toContainText("debt_payment");
    await expect(paymentRow).toContainText("−₹1,200");
    await expect(paymentRow).toContainText("Principal ₹1,000 · Interest ₹200");
    await paymentRow.getByRole("button", { name: "Debt payment — Demo personal loan" }).click();
    await expect(paymentRow).toContainText(/Cash Wallet\s*[−-]₹1,200/);
    await expect(paymentRow).toContainText(/\+₹1,000/);

    // Reverse EMI via accessible dialog: opposite cash (+₹1,200), history preserved, totals restored.
    await paymentRow.getByRole("button", { name: "Reverse", exact: true }).click();
    const reverseDialog = page.getByRole("dialog", { name: "Reverse transaction" });
    await expect(reverseDialog).toBeVisible();
    await expect(reverseDialog).toHaveAttribute("aria-modal", "true");
    await reverseDialog.getByLabel(/Reason for reversal/).fill("FI-69 EMI reversal check");
    await reverseDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(reverseDialog).toBeHidden();
    await expectNotice(page, "Reversal posted.");

    await searchTransactions(page, "Debt payment — Demo personal loan");
    await expect(page.locator("li").filter({ hasText: "Debt payment — Demo personal loan" })).toHaveCount(2);
    const origRow = page.locator("li").filter({ hasText: "Debt payment — Demo personal loan" }).filter({ hasNotText: "Reversal:" });
    const revRow = page.locator("li").filter({ hasText: "Reversal: Debt payment — Demo personal loan" });
    await expect(origRow).toContainText("reversed");
    await expect(origRow).toContainText("−₹1,200");
    await expect(revRow).toContainText("+₹1,200");
    await expect(revRow).toContainText("Principal ₹1,000 · Interest ₹200");
    await expect(revRow.locator(".sr-only")).toContainText("Reversal of debt payment +₹1,200. Principal ₹1,000 · Interest ₹200");

    await navTo(page, "Dashboard");
    const dashRevRow = page.locator("li").filter({ hasText: "Reversal: Debt payment — Demo personal loan" });
    await expect(dashRevRow).toContainText("+₹1,200");
    await expect(dashRevRow).toContainText("Principal ₹1,000 · Interest ₹200");

    expect(parseInrPaise(await readDebtOutstanding(page, "Demo personal loan"))).toBe(outstandingBeforePaise);
    expect(parseInrPaise(await readAccountBalance(page, "Cash Wallet"))).toBe(cashBeforePaise);
    expect(parseInrPaise(await readAccountBalance(page, "Demo Bank Account"))).toBe(bankBeforePaise);
    expect(await readReportsMetricPaise(page, "Expenses")).toBe(expenseBeforePaise);
    expect(await readReportsMetricPaise(page, "Income")).toBe(incomeBeforePaise);
    expect(await readReportsMetricPaise(page, "Net worth")).toBe(netWorthBeforePaise);
  });

  test("FI-71 transfer screen-reader and visual signs agree without duplicate breakdown", async ({ page }) => {
    const desc = marker("fi71-transfer");
    await page.goto("/");
    await addTransaction(page, {
      type: "transfer", amount: "500", description: desc,
      accountPrefix: "Demo Bank Account", toAccountPrefix: "Cash Wallet",
    });
    await searchTransactions(page, desc);
    const row = page.locator("li").filter({ hasText: desc });
    await expect(row).toHaveCount(1);
    const srText = await row.locator(".sr-only").textContent();
    expect(srText).toContain("Transfer ₹500. Demo Bank Account → Cash Wallet");
    expect(srText).not.toContain("+₹500");
    expect(srText).not.toContain("−₹500");
    const hiddenSpans = row.locator('span[aria-hidden="true"]');
    await expect(hiddenSpans.filter({ hasText: /^₹500$/ })).toHaveCount(1);
    await expect(hiddenSpans.filter({ hasText: /Demo Bank Account → Cash Wallet/ })).toHaveCount(1);
  });

  test("duplicate category name is rejected in settings", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Settings");
    await page.getByLabel("New category").fill("Food & Dining");
    await page.getByRole("button", { name: "Add category" }).click();
    await expectAlert(page, "Category already exists");
  });

  test("search with no match shows the empty state", async ({ page }) => {
    await page.goto("/");
    await searchTransactions(page, marker("no-such-transaction"));
    await expect(page.getByText("No transactions match")).toBeVisible();
  });

  test("offline banner appears and clears", async ({ page, context }) => {
    await page.goto("/");
    await expect(page.getByText("Total balance (assets)")).toBeVisible();
    await context.setOffline(true);
    await expect(page.getByText(/You are offline/)).toBeVisible();
    await context.setOffline(false);
    await expect(page.getByText(/You are offline/)).toBeHidden();
  });

  test("corrupted demo localStorage falls back to fictional seed", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("Demo salary (fictional)")).toBeVisible();
    await page.evaluate(
      (key) => localStorage.setItem(key, "{not-json"),
      APPS.money.demoStorageKey,
    );
    await page.reload();
    await expect(page.getByText("Demo salary (fictional)")).toBeVisible();
    await expect(page.getByText("Total balance (assets)")).toBeVisible();
  });

  test("unknown route returns 404", async ({ page }) => {
    const response = await page.goto("/e2e-no-such-route");
    expect(response?.status()).toBe(404);
  });

  test("sign out returns to the demo gate and clears the demo profile", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("Total balance (assets)")).toBeVisible();
    await signOut(page);
    await expect(page.getByText(/Demo mode: no Supabase project is configured/)).toBeVisible();
    const saved = await page.evaluate(() => localStorage.getItem("orbis-demo-user"));
    expect(saved).toBeNull();
  });

  test("dark-mode toggle persists across reload", async ({ page }) => {
    await page.goto("/");
    const toggle = page.getByRole("button", { name: "Toggle dark mode" });
    await toggle.click();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await page.reload();
    await expect(page.locator("html")).toHaveClass(/dark/);
  });
});

test.describe("Stage 6 mobile/a11y (010.25)", () => {
  test("no page overflow and 44px targets at 360/390/834", async ({ page }) => {
    await page.goto("/");
    for (const width of [360, 390, 834]) {
      await page.setViewportSize({ width, height: 844 });
      const overflow = await page.evaluate(() =>
        document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `overflow at ${width}px`).toBeLessThanOrEqual(1);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const small = await page.evaluate(() =>
      Array.from(document.querySelectorAll("button"))
        .filter((b) => b.offsetParent !== null)
        .map((b) => ({ label: b.textContent?.trim().slice(0, 30), h: b.getBoundingClientRect().height }))
        .filter((b) => b.h < 43.5));
    expect(small).toEqual([]);
  });

  test("skip link, landmarks, palette focus trap and Esc return", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
    await expect(page.getByRole("main")).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Skip to main content" })).toBeFocused();
    const paletteBtn = page.getByRole("button", { name: /Open navigation palette/ });
    await paletteBtn.click();
    const dialog = page.getByRole("dialog", { name: "Navigation palette" });
    await expect(dialog).toBeVisible();
    await expect(page.getByLabel("Go to")).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(dialog.locator("button").last()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Go to")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(paletteBtn).toBeFocused();
  });
});
