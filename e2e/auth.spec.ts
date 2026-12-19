import {
  APPS,
  APP_KEYS,
  DEMO_NAME,
  authEmail,
  authPassword,
  hasAuthCredentials,
  supabaseMode,
} from "./fixtures/env";
import { expect, signOut, test } from "./fixtures/test";

/**
 * Auth gate + Supabase auth flows. Runs unauthenticated (empty storageState).
 *
 * Demo-gate tests run in the default local demo mode. Real-auth tests are
 * skipped unless E2E_SUPABASE_MODE=1 with env-based credentials for a
 * fictional test account (E2E_EMAIL / E2E_PASSWORD) — never real user
 * credentials, never committed. See e2e/fixtures/env.ts.
 *
 * ORB-008: in Supabase mode trace/screenshot/video are OFF for these specs
 * (overriding playwright.config.ts) — a trace or screenshot of the auth
 * gate could carry the typed password or a session token into CI
 * artifacts. Demo mode keeps the config defaults for debugging.
 */
test.use(
  supabaseMode
    ? { trace: "off", screenshot: "off", video: "off" }
    : { trace: "on-first-retry", screenshot: "only-on-failure" },
);

test.describe("demo auth gate (default local mode)", () => {
  test.skip(supabaseMode, "Supabase mode: demo gate is not shown");

  for (const key of APP_KEYS) {
    test(`${APPS[key].name}: labelled demo entry, no credential harvesting`, async ({ page }) => {
      await page.goto(`${APPS[key].url}/`);
      await expect(page.getByRole("heading", { name: APPS[key].name })).toBeVisible();
      await expect(
        page.getByText(/Demo mode: no Supabase project is configured/),
      ).toBeVisible();
      await expect(page.getByText(/not real authentication/)).toBeVisible();
      await expect(
        page.getByText(/We never ask for bank passwords, OTPs, card numbers, CVVs or UPI PINs/),
      ).toBeVisible();
      // No password field exists in demo mode.
      await expect(page.locator('input[type="password"]')).toHaveCount(0);

      await page.getByLabel(/Your name \(demo profile\)/).fill(DEMO_NAME);
      await page.getByRole("button", { name: "Enter demo workspace" }).click();
      await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
      await expect(page.getByText("Demo mode", { exact: true })).toBeVisible();
      await expect(page.getByText(new RegExp(`Signed in as ${DEMO_NAME}`))).toBeVisible();

      // Demo profile persists across reload, sign-out clears it.
      await page.reload();
      await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
      await signOut(page);
      await page.reload();
      await expect(page.getByRole("button", { name: "Enter demo workspace" })).toBeVisible();
    });
  }
});

test.describe("Supabase auth (env-gated, fictional test account)", () => {
  test.skip(
    !hasAuthCredentials,
    "Set E2E_SUPABASE_MODE=1 and E2E_EMAIL/E2E_PASSWORD for a fictional test account",
  );

  for (const key of APP_KEYS) {
    test(`${APPS[key].name}: sign in, session persists, sign out`, async ({ page }) => {
      await page.goto(`${APPS[key].url}/`);
      await page.getByLabel("Email").fill(authEmail);
      await page.getByLabel("Password").fill(authPassword);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
      await expect(page.getByText("Supabase mode", { exact: true })).toBeVisible();

      await page.reload();
      await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();

      await signOut(page);
      await page.reload();
      await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Main" })).toBeHidden();
    });
  }

  test("wrong password is rejected and stays on the gate", async ({ page }) => {
    test.skip(
      process.env.E2E_AUTH_FAILURE !== "1",
      "Set E2E_AUTH_FAILURE=1 to run the (single) wrong-password attempt",
    );
    await page.goto(`${APPS.money.url}/`);
    await page.getByLabel("Email").fill(authEmail);
    await page.getByLabel("Password").fill(process.env.E2E_WRONG_PASSWORD || "e2e-wrong-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("status")).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Main" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  });

  test("password reset email can be requested", async ({ page }) => {
    test.skip(
      process.env.E2E_ALLOW_RESET !== "1",
      "Set E2E_ALLOW_RESET=1 to send a reset email to the fictional account",
    );
    await page.goto(`${APPS.money.url}/`);
    await page.getByRole("button", { name: "Forgot password" }).click();
    await page.getByLabel("Email").fill(authEmail);
    await page.getByRole("button", { name: "Send reset email" }).click();
    await expect(page.getByRole("status")).toContainText("Password reset email sent.");
  });

  test("register a fictional account", async ({ page }) => {
    test.skip(
      process.env.E2E_ALLOW_REGISTER !== "1" ||
        !process.env.E2E_REGISTER_EMAIL ||
        !process.env.E2E_REGISTER_PASSWORD,
      "Set E2E_ALLOW_REGISTER=1 and E2E_REGISTER_EMAIL/E2E_REGISTER_PASSWORD (fictional)",
    );
    await page.goto(`${APPS.money.url}/`);
    await page.getByRole("button", { name: "Create account", exact: true }).click();
    await page.getByLabel("Email").fill(process.env.E2E_REGISTER_EMAIL!);
    await page.getByLabel("Password").fill(process.env.E2E_REGISTER_PASSWORD!);
    await page.getByRole("button", { name: "Create account", exact: true }).click();
    // Either email-confirmation message or (confirmation off) signed straight in.
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: /Account created/ })
        .or(page.getByRole("navigation", { name: "Main" }))
        .first(),
    ).toBeVisible();
  });
});
