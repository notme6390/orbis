import { defineConfig, devices } from "@playwright/test";
import { APPS, APP_KEYS, skipWebServer, supabaseMode, type AppKey } from "./e2e/fixtures/env";
import type { TestOptions } from "./e2e/fixtures/test";

/**
 * ORBIS Playwright suite.
 *
 * Default run is fully local demo mode: the three apps are started on
 * 3001 (Money) / 3002 (POS) / 3003 (One) with Supabase env vars blanked, so
 * no Supabase project or real data is involved — fictional seed only.
 *
 * Target deployed previews / Supabase mode instead with env vars, e.g.:
 *   E2E_SKIP_WEBSERVER=1 E2E_SUPABASE_MODE=1 \
 *   E2E_MONEY_URL=https://… E2E_POS_URL=https://… E2E_ONE_URL=https://… \
 *   E2E_EMAIL=… E2E_PASSWORD=… npm run test:e2e
 * See e2e/fixtures/env.ts and docs/audit/PLAYWRIGHT_COVERAGE.md.
 *
 * PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH points Playwright at an already
 * installed Chromium (useful where `playwright install` downloads are
 * blocked); otherwise run `npm run test:e2e:install` once.
 */

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
const launchOptions = executablePath ? { executablePath } : undefined;

const appProject = (key: AppKey, mobile = false) => ({
  name: mobile ? `${key}-mobile` : key,
  testMatch: new RegExp(`${key}\\.spec\\.ts$`),
  // Mobile projects run only the @smoke subset of each app spec.
  ...(mobile ? { grep: /@smoke/ } : {}),
  dependencies: [`setup-${key}`],
  use: {
    ...devices[mobile ? "Pixel 7" : "Desktop Chrome"],
    baseURL: APPS[key].url,
    storageState: APPS[key].storageStatePath,
    appKey: key,
    ...(launchOptions ? { launchOptions } : {}),
  },
});

export default defineConfig<TestOptions>({
  testDir: "./e2e",
  // Next.js dev servers compile routes on first hit; be patient, not flaky.
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never" }], ["junit", { outputFile: "test-results/junit.xml" }]]
    : [["list"], ["html", { open: "never" }]],
  outputDir: "test-results",
  use: {
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    // Video needs Playwright's ffmpeg download; opt in with E2E_VIDEO=1
    // where that download is available. Trace + screenshot cover failures.
    video: process.env.E2E_VIDEO === "1" ? "retain-on-failure" : "off",
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [
    // One setup project per app: demo entry (or env-credential sign-in in
    // Supabase mode) -> e2e/.auth/<app>.json storageState.
    ...APP_KEYS.map((key) => ({
      name: `setup-${key}`,
      testMatch: /auth\.setup\.ts$/,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: APPS[key].url,
        appKey: key,
        ...(launchOptions ? { launchOptions } : {}),
      },
    })),
    ...APP_KEYS.map((key) => appProject(key)),
    ...APP_KEYS.map((key) => appProject(key, true)),
    {
      // Unauthenticated gate + Supabase auth flows. Auth tests skip unless
      // E2E_SUPABASE_MODE=1 and fictional-account credentials are provided.
      name: "auth",
      testMatch: /auth\.spec\.ts$/,
      use: {
        ...devices["Desktop Chrome"],
        storageState: { cookies: [], origins: [] },
        ...(launchOptions ? { launchOptions } : {}),
      },
    },
  ],
  webServer: skipWebServer
    ? undefined
    : APP_KEYS.map((key) => ({
        command: `npm run dev -w ${APPS[key].workspacePackage}`,
        url: APPS[key].url,
        reuseExistingServer: !process.env.CI,
        timeout: 180_000,
        // Force demo mode unless Supabase mode was explicitly requested:
        // blank (not unset) so a stray apps/*/.env.local cannot flip the
        // suite onto a real project. In Supabase mode the apps' own
        // .env.local / process env supplies the project.
        env: (supabaseMode
          ? {}
          : {
              NEXT_PUBLIC_SUPABASE_URL: "",
              NEXT_PUBLIC_SUPABASE_ANON_KEY: "",
            }) as Record<string, string>,
      })),
});
