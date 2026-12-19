import { test as setup, expect } from "@playwright/test";
import { APPS, type AppKey } from "./env";
import { enterApp } from "./test";

/**
 * Per-app setup project: sign in once (demo profile by default, env-based
 * fictional account in Supabase mode) and persist storageState so specs start
 * authenticated. Each test still gets an isolated copy of that state, so
 * demo-mode mutations never leak between tests.
 *
 * The generated e2e/.auth/*.json files are git-ignored — they can contain a
 * real session token in Supabase mode and must never be committed.
 */
const test = setup.extend<{ appKey: AppKey }>({
  appKey: ["money", { option: true }],
});

test("authenticate and save storageState", async ({ page, appKey }) => {
  await enterApp(page, appKey);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await page.context().storageState({ path: APPS[appKey].storageStatePath });
});
