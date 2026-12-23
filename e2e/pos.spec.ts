import type { Page } from "@playwright/test";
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
 * Orbis POS — demo mode (fictional café seed). Authenticated via the
 * setup-pos storageState; each test starts from the seed with no orders.
 * Seed facts relied on: Cappuccino ₹180 +5% tax (untracked stock),
 * Veg Sandwich ₹150 stock 24, Brownie ₹90 stock 3, Pasta Alfredo ₹350.
 */

async function addToCart(page: Page, product: string, times = 1): Promise<void> {
  const button = page.getByRole("button", { name: new RegExp(`^${product} `) });
  for (let i = 0; i < times; i++) await button.click();
}

async function completeSale(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Complete sale" }).click();
  await expectNotice(page, /Sale recorded\. Invoice issued/);
}

test.describe("Orbis POS core", () => {
  test("@smoke checkout shows fictional café seed, empty cart, no page errors", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto("/");
    await expect(page).toHaveTitle("Orbis POS — Smart Business Management | ORBIS");
    await expect(page.getByRole("note", { name: "Demo mode notice" })).toBeVisible();
    await expect(page.getByText("Demo Café (fictional)").first()).toBeVisible();
    await expect(page.getByRole("button", { name: /^Cappuccino / })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Brownie .*Stock: 3/ })).toBeVisible();
    await expect(page.getByText("Cart is empty")).toBeVisible();
    await expect(page.getByRole("button", { name: "Complete sale" })).toBeDisabled();
    // POS opens on Checkout; aria-current must start there and move to
    // Dashboard (home) on navigation, not stay on Checkout.
    const mainNav = page.getByRole("navigation", { name: "Main" });
    await expect(mainNav.getByRole("button", { name: "Checkout", exact: true }))
      .toHaveAttribute("aria-current", "page");
    await navTo(page, "Dashboard");
    await expect(mainNav.getByRole("button", { name: "Checkout", exact: true }))
      .not.toHaveAttribute("aria-current", "page");
    await expect(page.getByText("Today's sales (net)")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Low stock" })).toBeVisible();
    await expect(page.getByText("Brownie:")).toBeVisible(); // 3 left in seed
    expect(errors).toEqual([]);
  });

  test("cash checkout with discount, tax, change and invoice; order persists", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "Cappuccino", 2); // 2 × ₹180 = ₹360
    await expect(page.getByLabel("Increase Cappuccino")).toBeVisible();
    await page.getByLabel(/Discount \(₹\)/).fill("10");
    await page.getByLabel("Cash tendered (₹)").fill("500");
    // Tax 5% on (360 − 10) = ₹17.50; total ₹367.50; change ₹132.50.
    // Scope to the pinned cart footer: the mobile cart bar repeats the
    // same total in the DOM (hidden on desktop), so an unscoped text
    // locator is a strict-mode violation.
    await expect(page.locator(".cart-footer").getByText("₹367.50")).toBeVisible();
    await expect(page.getByText("₹132.50")).toBeVisible();

    await completeSale(page);
    await expect(page.getByText(/Invoice INV-0001/)).toBeVisible();
    await expect(page.getByText("Cappuccino ×2")).toBeVisible();
    await expect(page.getByText("Cart is empty")).toBeVisible();

    await navTo(page, "Orders & Invoices");
    const order = page.locator("li").filter({ hasText: "INV-0001" });
    await expect(order).toContainText("Cappuccino ×2");
    await expect(order).toContainText("₹367.50");

    await page.reload();
    await navTo(page, "Orders & Invoices");
    await expect(page.locator("li").filter({ hasText: "INV-0001" })).toHaveCount(1);
    await navTo(page, "Dashboard");
    await expect(page.getByText("₹367.50").first()).toBeVisible();
  });

  test("UPI checkout decrements tracked stock", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "Veg Sandwich");
    await page.getByLabel("Recorded payment method").selectOption("upi");
    await expect(page.getByLabel("Cash tendered (₹)")).toBeHidden();
    await completeSale(page);
    await expect(page.getByText(/Paid by: UPI \(recorded\)/)).toBeVisible();
    await expect(page.getByRole("button", { name: /^Veg Sandwich .*Stock: 23/ })).toBeVisible();
  });

  test("hold, resume and clear a cart", async ({ page }) => {
    const label = marker("Table");
    await page.goto("/");
    await addToCart(page, "Espresso");
    const holdDialog = acceptNextDialog(page, label);
    await page.getByRole("button", { name: "Hold", exact: true }).click();
    expect(await holdDialog).toContain("Hold label");
    await expect(page.getByText("Cart is empty")).toBeVisible();

    await page.getByRole("button", { name: new RegExp(`Resume ${label}`) }).click();
    await expect(page.getByLabel("Increase Espresso")).toBeVisible();
    await page.getByRole("button", { name: "Clear", exact: true }).click();
    await expect(page.getByText("Cart is empty")).toBeVisible();
  });

  test("partial refund issues credit note without restock; final refund restocks resellable", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "Brownie", 2); // stock 3 → 1, total ₹189
    await completeSale(page);
    await expect(page.getByRole("button", { name: /^Brownie .*Stock: 1/ })).toBeVisible();

    await navTo(page, "Orders & Invoices");
    const order = page.locator("li").filter({ hasText: "INV-0001" });
    await order.getByRole("button", { name: "Refund", exact: true }).click();
    // Refund 1 of 2, default no restock, reason required before Review enables.
    await page.getByLabel("Decrease refund Brownie").click();
    await expect(page.getByLabel("Refund quantity Brownie")).toHaveValue("1");
    await expect(page.getByRole("button", { name: "Review refund" })).toBeDisabled();
    await page.getByLabel("Refund reason (required)").fill("e2e wrong item served");
    await expect(page.getByText("₹94.50").first()).toBeVisible(); // 90 + 5% tax
    await page.getByRole("button", { name: "Review refund" }).click();
    await expect(page.getByText(/Confirm refund of ₹94\.50 for invoice INV-0001/)).toBeVisible();
    await page.getByRole("button", { name: "Confirm refund" }).click();
    await expectNotice(page, /Refund recorded; credit note issued/);
    await expect(page.getByText("CREDIT NOTE CN-000001")).toBeVisible();
    await expect(order).toContainText("PARTIALLY REFUNDED");
    await expect(order.getByRole("button", { name: /Refunds \(1\)/ })).toBeVisible();

    // No restock by default: stock is still 1.
    await navTo(page, "Checkout");
    await expect(page.getByRole("button", { name: /^Brownie .*Stock: 1/ })).toBeVisible();

    // Refund the remaining 1 as resellable → restocked to 2, order REFUNDED.
    await navTo(page, "Orders & Invoices");
    await order.getByRole("button", { name: "Refund", exact: true }).click();
    await page.getByLabel(/Restock \(resellable only\)/).check();
    await page.getByLabel("Refund reason (required)").fill("e2e returned resellable");
    await page.getByRole("button", { name: "Review refund" }).click();
    await page.getByRole("button", { name: "Confirm refund" }).click();
    await expectNotice(page, /Refund recorded; credit note issued/);
    await expect(page.getByText("CREDIT NOTE CN-000002")).toBeVisible();
    await expect(order).toContainText("REFUNDED");
    await navTo(page, "Checkout");
    await expect(page.getByRole("button", { name: /^Brownie .*Stock: 2/ })).toBeVisible();
  });

  test("add product/category/supplier, record expense, save profile", async ({ page }) => {
    const product = marker("E2E Muffin");
    const category = marker("E2E Category");
    const supplier = marker("E2E Supplier");
    const vendor = marker("E2E Vendor");
    await page.goto("/");

    await navTo(page, "Products");
    await page.getByLabel("Name", { exact: true }).fill(product);
    await page.getByLabel("Price (₹)").fill("99");
    await page.getByLabel("Stock qty (blank = untracked)").fill("5");
    await page.getByRole("button", { name: "Add product" }).click();
    await expectNotice(page, "Product added.");
    await expect(page.locator("tr").filter({ hasText: product })).toBeVisible();

    await page.getByLabel("New category").fill(category);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expectNotice(page, "Category added.");
    await navTo(page, "Suppliers");
    await page.getByLabel("Name", { exact: true }).fill(supplier);
    await page.getByRole("button", { name: "Add supplier" }).click();
    await expectNotice(page, "Supplier added.");
    await expect(page.getByText(supplier)).toBeVisible();

    // New product is sellable from Checkout search.
    await navTo(page, "Checkout");
    await page.getByLabel("Search products").fill(product);
    await expect(page.getByRole("button", { name: new RegExp(`^${product} `) })).toBeVisible();

    await navTo(page, "Expenses");
    await page.getByLabel("Amount (₹)").fill("750");
    await page.getByLabel("Vendor (optional)").fill(vendor);
    await page.getByRole("button", { name: "Record expense" }).click();
    await expectNotice(page, "Business expense recorded in the ledger.");
    await expect(page.getByText(new RegExp(vendor))).toBeVisible();

    await navTo(page, "Settings & Staff");
    await page.getByLabel("Receipt footer").fill("E2E thanks!");
    await page.getByRole("button", { name: "Save profile" }).click();
    await expectNotice(page, /Business profile saved/);
  });

  test("reports show sales/tax/refund summaries and export orders CSV", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "Masala Chai");
    await completeSale(page);
    await navTo(page, "Reports");
    await expect(page.getByText(/Tax summary by rate/)).toBeVisible();
    await expect(page.getByText(/Refund report/)).toBeVisible();
    await expect(page.getByText(/GST compliance is not claimed/)).toBeVisible();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Export orders CSV" }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/\.csv$/);
  });
});

test.describe("Orbis POS failure paths", () => {
  test("insufficient tendered cash is rejected and cart is retained", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "Cappuccino");
    await page.getByLabel("Cash tendered (₹)").fill("10");
    await expect(page.getByText("Insufficient")).toBeVisible();
    await page.getByRole("button", { name: "Complete sale" }).click();
    await expectAlert(page, "Tendered amount is less than the total");
    await expect(page.getByLabel("Increase Cappuccino")).toBeVisible();
    await navTo(page, "Orders & Invoices");
    await expect(page.getByText("No orders yet")).toBeVisible();
  });

  test("discount above subtotal and negative discount are rejected", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "Masala Chai"); // ₹60
    await page.getByLabel(/Discount \(₹\)/).fill("100");
    await page.getByRole("button", { name: "Complete sale" }).click();
    await expectAlert(page, /Discount exceeds subtotal|Cart is empty or invalid/);
    await page.getByLabel(/Discount \(₹\)/).fill("-5");
    await page.getByRole("button", { name: "Complete sale" }).click();
    await expectAlert(page, /Discount cannot be negative|Cart is empty or invalid/);
    await navTo(page, "Orders & Invoices");
    await expect(page.getByText("No orders yet")).toBeVisible();
  });

  test("ordering more than tracked stock is rejected", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "Brownie", 4); // only 3 in stock
    await page.getByRole("button", { name: "Complete sale" }).click();
    await expectAlert(page, /Insufficient stock for Brownie \(3 left\)/);
    await navTo(page, "Orders & Invoices");
    await expect(page.getByText("No orders yet")).toBeVisible();
  });

  test("double-clicking Complete sale creates exactly one order", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "Espresso");
    await page.getByRole("button", { name: "Complete sale" }).dblclick();
    await expectNotice(page, /Sale recorded/);
    await navTo(page, "Orders & Invoices");
    await expect(page.locator("li").filter({ hasText: /INV-\d+/ })).toHaveCount(1);
  });

  test("product search with no match shows empty state", async ({ page }) => {
    await page.goto("/");
    await page.getByLabel("Search products").fill(marker("no-such-product"));
    await expect(page.getByText("No products match")).toBeVisible();
  });

  test("cashier role: limited nav, 10% discount cap, no refunds", async ({ page }) => {
    await page.goto("/");
    // Owner makes a sale first: Directive 014C — it is not the cashier's
    // own sale, so it must not appear in cashier orders or dashboard.
    await addToCart(page, "Espresso");
    await completeSale(page);

    await page.getByRole("button", { name: "cashier", exact: true }).click();
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("button", { name: "Expenses", exact: true })).toBeHidden();
    await expect(nav.getByRole("button", { name: "Reports", exact: true })).toBeHidden();
    await expect(nav.getByRole("button", { name: "Settings & Staff", exact: true })).toBeHidden();

    await navTo(page, "Dashboard");
    await expect(page.getByText("My sales today").first()).toBeVisible();
    await expect(page.getByText("Today's sales (net)")).toBeHidden();
    await expect(page.getByText(/by payment method/)).toBeHidden();
    await expect(page.getByText("Business cash + bank")).toBeHidden();

    await navTo(page, "Orders & Invoices");
    await expect(page.locator("li").filter({ hasText: "INV-0001" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Refund", exact: true })).toBeHidden();

    await navTo(page, "Products");
    await expect(page.getByRole("button", { name: "Archive" }).first()).toBeHidden();
    await expect(page.getByRole("heading", { name: "Add product" })).toBeHidden();

    await navTo(page, "Customers");
    await expect(page.getByRole("button", { name: "Export CSV" })).toBeHidden();

    await navTo(page, "Checkout");
    await addToCart(page, "Pasta Alfredo"); // ₹350; 10% cap = ₹35
    await page.getByLabel(/Discount \(₹\)/).fill("100");
    await page.getByRole("button", { name: "Complete sale" }).click();
    await expectAlert(page, /Cashier discount limit is 10%/);
  });

  test("offline banner, corrupted storage recovery, 404 and sign out", async ({ page, context }) => {
    await page.goto("/");
    await expect(page.getByRole("button", { name: /^Cappuccino / })).toBeVisible();
    await context.setOffline(true);
    await expect(page.getByText(/You are offline/)).toBeVisible();
    await context.setOffline(false);
    await expect(page.getByText(/You are offline/)).toBeHidden();

    await page.evaluate((key) => localStorage.setItem(key, "{not-json"), APPS.pos.demoStorageKey);
    await page.reload();
    await expect(page.getByRole("button", { name: /^Cappuccino / })).toBeVisible();

    const response = await page.goto("/e2e-no-such-route");
    expect(response?.status()).toBe(404);

    await page.goto("/");
    await signOut(page);
    await expect(page.getByText(/Demo mode: no Supabase project is configured/)).toBeVisible();
  });

  test("007B suppliers CRUD, archive, cashier has no Suppliers nav", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Suppliers");
    // exact: the view title is "Suppliers & procurement", which a loose
    // heading match also resolves to (strict-mode violation).
    await expect(page.getByRole("heading", { name: "Suppliers", exact: true })).toBeVisible();
    await expect(page.getByText("Demo Dairy Supplier")).toBeVisible();
    const name = marker("Supplier");
    await page.getByLabel("Name", { exact: true }).fill(name);
    await page.getByLabel("Category").fill("produce");
    await page.getByRole("button", { name: "Add supplier" }).click();
    await expectNotice(page, /Supplier added/);
    await expect(page.getByText(name)).toBeVisible();
    const row = page.locator("li").filter({ hasText: name });
    await row.getByRole("button", { name: "Archive" }).click();
    await expectNotice(page, /Supplier archived/);
    await expect(page.getByText(name)).toBeHidden();
    await page.getByRole("button", { name: "cashier", exact: true }).click();
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("button", { name: "Suppliers", exact: true })).toBeHidden();
  });

  test("007B staff invitation link workflow in Settings", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Settings & Staff");
    await expect(page.getByRole("heading", { name: "Staff & roles" })).toBeVisible();
    // Owner appears in the staff directory list (not the demo notice).
    await expect(page.getByRole("main").getByRole("listitem")
      .filter({ hasText: "owner@demo.invalid" })).toBeVisible();
    await page.getByLabel("Invite email").fill("newcashier@example.com");
    await page.getByLabel("Invite role").selectOption("cashier");
    await page.getByRole("button", { name: "Create invitation" }).click();
    await expectNotice(page, /Invitation created/);
    await expect(page.getByText(/Invitation link \(shown once/)).toBeVisible();
    await expect(page.getByText(/newcashier@example\.com \(cashier\)/)).toBeVisible();
  });

  test("007B tax-inclusive product: Rs105 incl 5% totals Rs105", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Products");
    const name = marker("Inclusive");
    await page.getByLabel("Name", { exact: true }).fill(name);
    await page.getByLabel("Price (₹)").fill("105");
    await page.getByLabel("Tax %").fill("5");
    await page.getByLabel("Pricing mode").selectOption("tax_inclusive");
    await page.getByRole("button", { name: "Add product" }).click();
    await expectNotice(page, /Product added/);
    await navTo(page, "Checkout");
    await addToCart(page, name);
    await expect(page.locator("dl div").filter({ has: page.getByText("Total payable", { exact: true }) }).getByText("₹105", { exact: true })).toBeVisible();
    await expect(page.getByText("Tax", { exact: true })).toBeVisible();
    await completeSale(page);
    await expect(page.getByText(/Invoice INV-0001/)).toBeVisible();
  });

  test("007B.2 Stage B inventory item + goods receipt + payable", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Inventory");
    await expect(page.getByRole("heading", { name: /Inventory \(007B\.2 Stage B\)/ })).toBeVisible();
    const name = marker("Milk");
    await page.getByLabel("Item name").fill(name);
    await page.getByRole("button", { name: "Add item" }).click();
    await expectNotice(page, /Inventory item added/);
    await page.getByLabel("Item 1", { exact: true }).selectOption({ label: name });
    await page.getByLabel("Supplier", { exact: true }).selectOption({ label: "Demo Dairy Supplier" });
    await page.getByLabel("Quantity", { exact: true }).fill("20");
    await page.getByLabel("Purchase unit").fill("l");
    await page.getByLabel("Price per unit (₹)").fill("65");
    await page.getByRole("button", { name: "Post goods receipt" }).click();
    await expectNotice(page, /Goods receipt posted/);
    await expect(page.getByText(/20,000 ml/)).toBeVisible();
    await expect(page.getByText(/outstanding ₹1,300/)).toBeVisible();
    await page.getByRole("button", { name: "cashier", exact: true }).click();
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("button", { name: "Inventory", exact: true })).toBeHidden();
  });

  test("007B.2 Stage B recipes, wastage, cutover; cashier has no Inventory nav", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Inventory");
    await expect(page.getByRole("heading", { name: /Inventory \(007B\.2 Stage B\)/ })).toBeVisible();
    // Seeded active Cappuccino recipe: Fixture-A theoretical cost ₹28.45.
    await expect(page.getByRole("heading", { name: "Recipes" })).toBeVisible();
    const cappuccino = page.locator("li").filter({ hasText: "Cappuccino v1" });
    await expect(cappuccino).toContainText("active");
    await expect(cappuccino).toContainText(/theoretical cost ₹28\.45\/unit/);
    await expect(cappuccino).toContainText(/est\. margin/);
    // Create + activate a draft recipe for Espresso (100 ml milk).
    await page.getByLabel("Recipe product").selectOption({ label: "Espresso" });
    await page.getByLabel("Ingredient 1", { exact: true }).selectOption({ label: "Milk (ml)" });
    await page.getByLabel(/Ingredient 1 amount/).fill("100");
    await page.getByRole("button", { name: "Create recipe draft" }).click();
    await expectNotice(page, /Recipe draft created/);
    const espresso = page.locator("li").filter({ hasText: "Espresso v1" });
    await expect(espresso).toContainText("draft");
    await espresso.getByRole("button", { name: "Activate" }).click();
    await expectNotice(page, /Recipe activated/);
    await expect(espresso).toContainText("active");
    // Wastage 500 ml milk at ₹65/L = ₹32.50, reported separately from COGS.
    await page.getByLabel("Wastage ingredient").selectOption({ label: "Milk (ml)" });
    await page.getByLabel(/Wastage amount/).fill("500");
    await page.getByLabel("Wastage reason").fill("e2e spoiled");
    await page.getByRole("button", { name: "Post wastage" }).click();
    await expectNotice(page, /Wastage posted/);
    await expect(page.getByText(/Total wastage cost/)).toBeVisible();
    await expect(page.getByText("₹32.50").first()).toBeVisible();
    await expect(page.getByText(/24,500 ml/).first()).toBeVisible(); // seeded 25,000 - 500
    // ORB-018 cutover: legacy tracked products become direct inventory.
    const cutoverDialog = acceptNextDialog(page);
    await page.getByRole("button", { name: "Migrate product stock to inventory" }).click();
    expect(await cutoverDialog).toContain("exactly once");
    await expectNotice(page, /Stock cutover finished/);
    await expect(page.getByText(/Cutover: \d+ migrated/)).toBeVisible();
    await navTo(page, "Products");
    const sandwich = page.locator("tr").filter({ hasText: "Veg Sandwich" });
    await expect(sandwich).toContainText("direct");
    // Cashier: no Inventory/Suppliers nav, no costing column on Products.
    await page.getByRole("button", { name: "cashier", exact: true }).click();
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("button", { name: "Inventory", exact: true })).toBeHidden();
    await expect(nav.getByRole("button", { name: "Suppliers", exact: true })).toBeHidden();
    await expect(page.getByRole("columnheader", { name: "Costing" })).toBeHidden();
  });

  test("007B.2 Stage C profitability report + multi-line PO", async ({ page }) => {
    await page.goto("/");
    await navTo(page, "Reports");
    await expect(page.getByRole("heading", { name: /Profitability \(Stage C\)/ })).toBeVisible();
    await expect(page.getByText(/Fully-costed profit uses/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Export profitability CSV" })).toBeVisible();
    await navTo(page, "Inventory");
    await page.getByLabel("PO vendor").selectOption({ label: "Demo Dairy Supplier" });
    await page.getByLabel("PO ingredient 1").selectOption({ label: "Milk (ml)" });
    await page.getByLabel("PO amount").first().fill("10");
    await page.getByLabel("PO price (₹ per PO unit)").first().fill("65");
    await page.getByRole("button", { name: "Add PO line" }).click();
    await page.getByLabel("PO ingredient 2").selectOption({ label: "Coffee Beans (g)" });
    await page.getByLabel("PO amount", { exact: true }).nth(1).fill("1");
    // exact: "PO unit" is a substring of the "PO price (₹ per PO unit)"
    // label, so a loose match fills line 1's price with "kg" instead.
    await page.getByLabel("PO unit", { exact: true }).nth(1).fill("kg");
    await page.getByLabel("PO price (₹ per PO unit)").nth(1).fill("800");
    await page.getByRole("button", { name: "Create purchase order" }).click();
    await expectNotice(page, /Purchase order created and sent/);
    // The PO itself must exist and persist, not just the notice: sent
    // status, both lines at full ordered quantity, nothing received.
    const po = page.locator("li").filter({ hasText: "PO-000001" });
    await expect(po).toContainText("sent");
    await expect(po).toContainText("Demo Dairy Supplier");
    await expect(po).toContainText(/Milk: received 0 of 10,000/);
    await expect(po).toContainText(/Coffee Beans: received 0 of 1,000/);
    await page.reload();
    await navTo(page, "Inventory");
    await expect(page.locator("li").filter({ hasText: "PO-000001" }))
      .toContainText(/Coffee Beans: received 0 of 1,000/);
  });
});
