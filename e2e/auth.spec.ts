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
    test(`${APPS[key].name}: sign in, session persists, sign out`, async ({ page }, testInfo) => {
      // ORB-070 timing evidence (sanitized durations only, no credentials):
      // nav renders only after AuthGate session check AND the app's remote
      // workspace fetch, so record both legs separately.
      const t0 = Date.now();
      await page.goto(`${APPS[key].url}/`);
      await page.getByLabel("Email").fill(authEmail);
      await page.getByLabel("Password").fill(authPassword);
      const tSubmit = Date.now();
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
      testInfo.annotations.push({ type: "auth-timing", description:
        `${key} goto-to-form=${tSubmit - t0}ms signin-to-nav=${Date.now() - tSubmit}ms` });
      await expect(page.getByText("Supabase mode", { exact: true })).toBeVisible();
      // Directive 016.1: nav alone is not enough (shell-first renders nav
      // before tables load) — expected content must finish loading and
      // be usable, with no loading skeleton remaining.
      const contentHeading = { money: "Your money, at a glance", pos: "Business at a glance", one: "One financial universe" }[key];
      // PM Fix5 refinement: heading/nav can render early (shell-first), so
      // also require the data-ready hero region, which only renders once
      // workspace data has loaded, containing an actual formatted amount.
      const dataReady = {
        money: page.getByRole("region", { name: "Net worth summary" }),
        pos: page.getByRole("region", { name: /^(Today net sales|My sales today)$/ }),
        one: page.getByRole("region", { name: "Combined net position summary" }),
      }[key];
      // POS defaults to Checkout, not Dashboard (016.1 fix5): navigate to
      // the dashboard view first so the heading assertion tests loaded
      // content, not the default view choice.
      if (key === "pos") await page.getByRole("navigation", { name: "Main" })
        .getByRole("button", { name: "Dashboard", exact: true }).click();
      await expect(page.getByRole("heading", { name: contentHeading })).toBeVisible();
      await expect(dataReady).toBeVisible();
      await expect(dataReady).toContainText("₹");
      await expect(page.getByText(/Loading Orbis (Money|POS|One)/)).toBeHidden();

      const tReload = Date.now();
      await page.reload();
      await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
      testInfo.annotations.push({ type: "auth-timing", description:
        `${key} reload-to-nav=${Date.now() - tReload}ms` });
      if (key === "pos") await page.getByRole("navigation", { name: "Main" })
        .getByRole("button", { name: "Dashboard", exact: true }).click();
      await expect(page.getByRole("heading", { name: contentHeading })).toBeVisible();
      await expect(dataReady).toBeVisible();
      await expect(dataReady).toContainText("₹");
      await expect(page.getByText(/Loading Orbis (Money|POS|One)/)).toBeHidden();

      await signOut(page);
      await page.reload();
      await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Main" })).toBeHidden();
      // Browser back after sign-out must not restore protected navigation.
      await page.goBack().catch(() => {});
      await expect(page.getByRole("navigation", { name: "Main" })).toBeHidden();
    });
  }

  // ORB-056: controlled auth-transport failure + recovery via route
  // interception (mocked transport, real app code, fictional identity).
  // Note: with no stored session getUser() resolves locally
  // (AuthSessionMissingError) without a network call, so intercepting
  // /auth/v1/user on a fresh context exercises nothing — intercept the
  // sign-in token request instead, which is a genuine network path.
  for (const key of APP_KEYS) {
    test(`${APPS[key].name}: network failure at sign-in, then recovery`, async ({ page }) => {
      await page.route("**/auth/v1/token*", (route) => route.abort("connectionrefused"));
      await page.goto(`${APPS[key].url}/`);
      await page.getByLabel("Email").fill(authEmail);
      await page.getByLabel("Password").fill(authPassword);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByRole("status")).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Main" })).toBeHidden();
      await page.unroute("**/auth/v1/token*");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
    });

    test(`${APPS[key].name}: session endpoints fail on reload — no infinite checking`, async ({ page }) => {
      await page.goto(`${APPS[key].url}/`);
      await page.getByLabel("Email").fill(authEmail);
      await page.getByLabel("Password").fill(authPassword);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
      // Expired/unreachable session validation on reload: the app must
      // settle (gate or workspace), never hang on "Checking session…",
      // and must not flash protected nav before settling.
      await page.route("**/auth/v1/user*", (route) => route.fulfill({
        status: 401, contentType: "application/json",
        body: JSON.stringify({ code: 401, msg: "invalid JWT: token is expired" }),
      }));
      await page.route("**/auth/v1/token*", (route) => route.abort("connectionrefused"));
      await page.reload();
      await expect(page.getByText("Checking session…")).toBeHidden();
      // Settled states: workspace (nav), gate (Sign in), or the
      // loading-error screen with Retry — workspace load also calls
      // getUser(), so the intercepted 401 lands there (010.32). All
      // three prove no infinite "Checking session…".
      const nav = page.getByRole("navigation", { name: "Main" });
      const signIn = page.getByRole("button", { name: "Sign in", exact: true });
      const retry = page.getByRole("button", { name: "Retry", exact: true });
      await expect(nav.or(signIn).or(retry).first()).toBeVisible();
      // Recovery once connectivity returns (ORB-056 E).
      await page.unroute("**/auth/v1/user*");
      await page.unroute("**/auth/v1/token*");
      if (await retry.isVisible()) {
        await retry.click();
      } else if (await signIn.isVisible()) {
        await page.getByLabel("Email").fill(authEmail);
        await page.getByLabel("Password").fill(authPassword);
        await signIn.click();
      }
      await expect(nav).toBeVisible();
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
