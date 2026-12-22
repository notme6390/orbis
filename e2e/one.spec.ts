import { readFile } from "node:fs/promises";
import {
  acceptNextDialog,
  expect,
  expectAlert,
  expectNotice,
  marker,
  navTo,
  signOut,
  test,
  trackPageErrors,
} from "./fixtures/test";
import { APPS } from "./fixtures/env";

/**
 * Orbis One — demo mode (fictional business + personal seed, one seeded
 * ₹30,000 owner draw). Authenticated via the setup-one storageState.
 */

test.describe("Orbis One core", () => {
  test("@smoke consolidated overview shows both workspaces, no page errors", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto("/");
    await expect(page).toHaveTitle("Orbis One — Unified Financial Ecosystem | ORBIS");
    await expect(page.getByRole("note", { name: "Demo mode notice" })).toBeVisible();
    await expect(page.getByText("Business cash", { exact: true })).toBeVisible();
    await expect(page.getByText("Personal cash", { exact: true })).toBeVisible();
    await expect(page.getByText("Combined cash", { exact: true })).toBeVisible();
    await expect(page.getByText("Combined net position", { exact: true })).toBeVisible();
    await expect(page.getByText(/External receipts \d{4}-\d{2}/)).toBeVisible();
    await expect(page.getByText(/owner draw moves cash between workspaces/)).toBeVisible();

    await navTo(page, "Personal");
    await expect(page.getByRole("heading", { name: /Personal workspace — accounts/ })).toBeVisible();
    await expect(page.locator("li").filter({ hasText: "Personal Bank (bank)" })).toBeVisible();
    await navTo(page, "Business");
    await expect(page.locator("li").filter({ hasText: "Business Bank (bank)" })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("owner draw posts both sides and still eliminates in consolidation", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Owner Transfers");
    await expect(page.getByRole("heading", { name: "Transfer history" })).toBeVisible();
    const before = await page.locator("li").filter({ hasText: /draw|contribution/ }).count();

    await page.getByLabel("Kind", { exact: true }).selectOption("draw");
    await page.getByLabel("Amount (₹)").fill("1000");
    await page.getByRole("button", { name: "Post draw" }).click();
    await expectNotice(page, /Owner draw recorded \(drawings — not expense\/income\)/);
    await expect(page.locator("li").filter({ hasText: "₹1,000" })).toHaveCount(1);
    expect(await page.locator("li").filter({ hasText: /draw|contribution/ }).count()).toBe(before + 1);

    await navTo(page, "Reconciliation");
    await expect(page.getByText(/Owner transfers eliminate in consolidation/)).toBeVisible();
    await expect(page.getByText(/Every posted owner-transfer group has exactly two/)).toBeVisible();
    await expect(page.locator("tr").filter({ hasText: "Consolidated" })).toBeVisible();
  });

  test("owner contribution is capital introduced, not revenue", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Owner Transfers");
    await page.getByLabel("Kind", { exact: true }).selectOption("contribution");
    await page.getByLabel("Amount (₹)").fill("500");
    await page.getByRole("button", { name: "Post contribution" }).click();
    await expectNotice(page, /Owner contribution recorded \(capital introduced/);
    const row = page.locator("li").filter({ hasText: "₹500" });
    await expect(row).toContainText("contribution");
    await expect(row).toContainText("capital introduced");
  });

  test("reversing an owner transfer preserves the original", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Owner Transfers");
    await page.getByLabel("Amount (₹)").fill("777");
    await page.getByRole("button", { name: "Post draw" }).click();
    await expectNotice(page, /Owner draw recorded/);

    const row = page.locator("li").filter({ hasText: "₹777" });
    await expect(row).toHaveCount(1);
    const dialog = acceptNextDialog(page, "e2e reversal reason");
    await row.getByRole("button", { name: "Reverse", exact: true }).click();
    expect(await dialog).toContain("Reversal reason");
    await expectNotice(page, "Owner transfer reversed.");
    const original = page.locator("li").filter({ hasText: "₹777" })
      .filter({ hasNotText: "reversal of earlier group" });
    await expect(original).toHaveCount(1);
    await expect(original).toContainText("reversed");
    // Opposite-side reversal group is also in history.
    await expect(page.getByText(/reversal of earlier group/)).toBeVisible();
  });

  test("unified history filters, searches and exports both workspaces", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Unified History");
    await expect(page.getByText("Demo café sales receipts (fictional)")).toBeVisible();
    await expect(page.getByText("Demo household groceries")).toBeVisible();

    await page.getByLabel("Workspace", { exact: true }).selectOption({ label: "Personal" });
    await expect(page.getByText("Demo household groceries")).toBeVisible();
    await expect(page.getByText("Demo café sales receipts (fictional)")).toBeHidden();

    await page.getByLabel("Workspace", { exact: true }).selectOption({ label: "Both" });
    await page.getByLabel("Search", { exact: true }).fill("household");
    await expect(page.getByText("Demo household groceries")).toBeVisible();
    await page.getByLabel("Search", { exact: true }).fill(marker("no-match"));
    await expect(page.getByText("No transactions match")).toBeVisible();
    await page.getByLabel("Search", { exact: true }).fill("");

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Export CSV" }).click(),
    ]);
    expect(download.suggestedFilename()).toBe("orbis-one-history.csv");
    const csvPath = await download.path();
    const csv = await readFile(csvPath!, "utf8");
    expect(csv).toContain("business");
    expect(csv).toContain("personal");
  });

  test("staff (cashier) view hides personal data and consolidated totals", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("Personal cash", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "cashier", exact: true }).click();

    await expect(page.getByText(/Staff view: personal data/)).toBeVisible();
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("button", { name: "Consolidated Overview" })).toBeHidden();
    await expect(nav.getByRole("button", { name: "Personal", exact: true })).toBeHidden();
    await expect(nav.getByRole("button", { name: "Owner Transfers" })).toBeHidden();
    await expect(nav.getByRole("button", { name: "Unified History" })).toBeHidden();
    await expect(nav.getByRole("button", { name: "Reconciliation" })).toBeHidden();
    await expect(page.getByText("Personal cash", { exact: true })).toBeHidden();
    await expect(page.getByText("Combined cash", { exact: true })).toBeHidden();
    // Directive 014C: no PERSONAL chip in the cashier workspace row.
    await expect(page.getByText("Personal", { exact: true })).toBeHidden();

    await navTo(page, "Settings");
    await expect(page.getByRole("heading", { name: "Settings & privacy" })).toBeVisible();
    await expect(page.getByText(/can never see personal balances/)).toBeVisible();
    // Demo reseed is owner-only.
    await expect(page.getByRole("button", { name: "Delete demo data & reseed" })).toBeHidden();
  });
});

test.describe("Orbis One failure paths", () => {
  test("invalid, zero and negative transfer amounts are rejected", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Owner Transfers");
    const before = await page.locator("li").filter({ hasText: /draw|contribution/ }).count();
    for (const [amount, message] of [
      ["abc", /Invalid amount/],
      ["0", /greater than zero/],
      ["-100", /greater than zero/],
    ] as const) {
      await page.getByLabel("Amount (₹)").fill(amount);
      await page.getByRole("button", { name: "Post draw" }).click();
      await expectAlert(page, message);
    }
    expect(await page.locator("li").filter({ hasText: /draw|contribution/ }).count()).toBe(before);
  });

  test("double-submit of an owner draw posts exactly once", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Owner Transfers");
    await page.getByLabel("Amount (₹)").fill("555");
    await page.getByRole("button", { name: "Post draw" }).dblclick();
    await expectNotice(page, /Owner draw recorded/);
    await expect(page.locator("li").filter({ hasText: "₹555" })).toHaveCount(1);
  });

  test("offline banner, corrupted storage recovery, 404 and sign out", async ({ page, context }) => {
    await page.goto("/");
    await expect(page.getByText("Combined cash", { exact: true })).toBeVisible();
    await context.setOffline(true);
    await expect(page.getByText(/You are offline/)).toBeVisible();
    await context.setOffline(false);
    await expect(page.getByText(/You are offline/)).toBeHidden();

    await page.evaluate((key) => localStorage.setItem(key, "{not-json"), APPS.one.demoStorageKey);
    await page.reload();
    await expect(page.getByText("Combined cash", { exact: true })).toBeVisible();

    const response = await page.goto("/e2e-no-such-route");
    expect(response?.status()).toBe(404);

    await page.goto("/");
    await signOut(page);
    await expect(page.getByText(/Demo mode: no Supabase project is configured/)).toBeVisible();
  });
});
