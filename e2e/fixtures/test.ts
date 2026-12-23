import { test as base, expect, type Locator, type Page } from "@playwright/test";
import { APPS, DEMO_NAME, authEmail, authPassword, supabaseMode, type AppKey } from "./env";

/**
 * Shared fixtures/helpers. Selectors prefer roles, labels and visible text —
 * no data-testid attributes were added to app source for this suite.
 *
 * `appKey` is a project-level option (set per project in playwright.config.ts)
 * so the auth setup and shared specs know which app they are driving.
 */
export interface TestOptions { appKey: AppKey }

export const test = base.extend<TestOptions>({
  appKey: ["money", { option: true }],
});

export { expect };

/** Unique fictional marker so parallel tests / reruns never collide. */
export function marker(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Click a main-nav view button (scoped to the nav landmark). */
export async function navTo(page: Page, label: string): Promise<void> {
  const nav = page.getByRole("navigation", { name: "Main" });
  const button = nav.locator(`button[data-nav-label="${label}"]`); // 016.2: accessible name may be "Ledger — Transactions"
  // A click that lands before React hydration finishes is lost (the POS
  // shell renders Checkout first, so a lost "Dashboard" click left
  // aria-current on Checkout). Nav clicks are idempotent setView calls,
  // so re-click until aria-current actually moves; the assertion itself
  // is unchanged and still required.
  // Activate a nav button. The Next dev overlay / dev-tools indicator
  // (nextjs-portal, fixed bottom-left) sits over the first mobile
  // bottom-nav item (POS "Dashboard"), intercepting pointer events;
  // force:true only skips Playwright's hit-target check — the mouse
  // events still land on the overlay, so aria-current never moves.
  // Keyboard activation (focus + Enter) is a real button activation
  // that bypasses hit-testing entirely.
  const activate = async (target: Locator) => {
    try {
      await target.click({ timeout: 1_500 });
    } catch {
      await target.focus();
      await page.keyboard.press("Enter");
    }
  };
  await expect(async () => {
    if ((await button.getAttribute("aria-current")) !== "page") {
      // Mobile bottom nav keeps non-primary views behind "More".
      if (!(await button.isVisible().catch(() => false))) {
        const more = nav.getByRole("button", { name: "More", exact: true });
        if (await more.isVisible().catch(() => false)) await activate(more);
      }
      await activate(button);
    }
    await expect(button).toHaveAttribute("aria-current", "page", { timeout: 2_000 });
  }).toPass({ timeout: 10_000 });
}

/** Success notice (role=status in the shell). Offline banner is also
 *  role=status, so match on text. */
export async function expectNotice(page: Page, text: string | RegExp): Promise<void> {
  await expect(page.getByRole("status").filter({ hasText: text }).first()).toBeVisible();
}

/** Error banner (role=alert in the shell). */
export async function expectAlert(page: Page, text?: string | RegExp): Promise<void> {
  const alert = page.getByRole("alert").first();
  await expect(alert).toBeVisible();
  if (text) await expect(alert).toContainText(text);
}

/**
 * Select an <option> whose visible text starts with `prefix`
 * (account options render as "Demo Bank Account (₹…)").
 */
export async function selectByTextPrefix(
  select: Locator,
  prefix: string,
): Promise<void> {
  const value = await select.evaluate((el, p) => {
    const options = Array.from((el as HTMLSelectElement).options);
    const hit = options.find((o) => o.text.trim().startsWith(p));
    return hit ? hit.value : null;
  }, prefix);
  if (!value) throw new Error(`No option starting with "${prefix}" in select`);
  await select.selectOption(value);
}

/** Accept the next native dialog (prompt/confirm/alert), optionally typing. */
export function acceptNextDialog(page: Page, input?: string): Promise<string> {
  return new Promise((resolve) => {
    page.once("dialog", async (dialog) => {
      const message = dialog.message();
      await dialog.accept(input);
      resolve(message);
    });
  });
}

/** Dismiss the next native dialog (cancel path). */
export function dismissNextDialog(page: Page): Promise<string> {
  return new Promise((resolve) => {
    page.once("dialog", async (dialog) => {
      const message = dialog.message();
      await dialog.dismiss();
      resolve(message);
    });
  });
}

/** Collect uncaught page errors; assert empty in smoke tests. */
export function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(String(err)));
  return errors;
}

/**
 * Enter the app from the auth gate.
 * Demo mode: fictional local profile. Supabase mode: env credentials for a
 * fictional test account. No-op when storageState already signed us in.
 */
export async function enterApp(page: Page, appKey: AppKey): Promise<void> {
  const app = APPS[appKey];
  await page.goto("/");
  const demoButton = page.getByRole("button", { name: "Enter demo workspace" });
  const signInButton = page.getByRole("button", { name: "Sign in", exact: true });
  const shell = page.getByRole("navigation", { name: "Main" });

  await expect(demoButton.or(signInButton).or(shell).first()).toBeVisible();

  if (await shell.isVisible().catch(() => false)) return;

  if (supabaseMode) {
    await expect(signInButton).toBeVisible();
    await page.getByLabel("Email").fill(authEmail);
    await page.getByLabel("Password").fill(authPassword);
    await signInButton.click();
  } else {
    await expect(demoButton).toBeVisible();
    await page.getByLabel(/Your name \(demo profile\)/).fill(DEMO_NAME);
    await demoButton.click();
  }
  await expect(shell).toBeVisible();
  await expect(page.getByRole("heading", { name: app.name }).first()).toBeVisible();
  await expect(
    page.getByText(supabaseMode ? "Supabase mode" : "Demo mode", { exact: true }),
  ).toBeVisible();
}

/** Sign out via the shell and land back on the auth gate. */
export async function signOut(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(
    page
      .getByRole("button", { name: "Enter demo workspace" })
      .or(page.getByRole("button", { name: "Sign in", exact: true }))
      .first(),
  ).toBeVisible();
}
