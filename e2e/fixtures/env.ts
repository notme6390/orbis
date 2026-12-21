import path from "node:path";

/**
 * Environment contract for the Playwright suite.
 *
 * Default: demo mode. The three Next.js dev servers are started locally by
 * playwright.config.ts (ports 3001/3002/3003) with Supabase env vars blanked,
 * so the suite runs with no Supabase project and only fictional seed data.
 *
 * Supabase/auth mode is opt-in and env-driven only — never commit real
 * credentials. Use a fictional test account on a non-production project:
 *   E2E_SUPABASE_MODE=1
 *   E2E_EMAIL=e2e-owner@example.com        (fictional test account)
 *   E2E_PASSWORD=...                       (from your secret store)
 *   E2E_MONEY_URL / E2E_POS_URL / E2E_ONE_URL  (optional; preview URLs)
 *   E2E_SKIP_WEBSERVER=1                   (when targeting deployed previews)
 * Optional, each individually guarded in e2e/auth.spec.ts:
 *   E2E_AUTH_FAILURE=1        wrong-password attempt (one try, fictional acct)
 *   E2E_ALLOW_RESET=1         password-reset email to the fictional account
 *   E2E_ALLOW_REGISTER=1      register E2E_REGISTER_EMAIL / E2E_REGISTER_PASSWORD
 *
 * CI (ORB-008, .github/workflows/ci.yml job `e2e-auth`): no stored test
 * password exists. The job provisions a fictional account in-job via the
 * Supabase signup API (e2e/scripts/provision-auth-users.mjs) from the
 * GitHub secrets ORBIS_E2E_SUPABASE_URL /
 * ORBIS_E2E_SUPABASE_PUBLISHABLE_KEY (publishable key only), masks the
 * generated credentials, and runs only the `auth` project with
 * trace/screenshot/video off. Without those secrets the job skips with a
 * notice instead of failing. See docs/audit/ORB_008_013_AUTH_E2E.md.
 */

export type AppKey = "money" | "pos" | "one";

export interface AppInfo {
  key: AppKey;
  /** Heading / app name shown in the shell and auth gate. */
  name: string;
  port: number;
  url: string;
  workspacePackage: string;
  /** localStorage key holding demo state (used by corruption/recovery tests). */
  demoStorageKey: string;
  storageStatePath: string;
}

const url = (envName: string, port: number) =>
  process.env[envName]?.replace(/\/$/, "") || `http://127.0.0.1:${port}`;

export const APPS: Record<AppKey, AppInfo> = {
  money: {
    key: "money",
    name: "Orbis Money",
    port: 3001,
    url: url("E2E_MONEY_URL", 3001),
    workspacePackage: "@orbis/money-app",
    demoStorageKey: "orbis-money-demo-v1",
    storageStatePath: path.resolve("e2e/.auth/money.json"),
  },
  pos: {
    key: "pos",
    name: "Orbis POS",
    port: 3002,
    url: url("E2E_POS_URL", 3002),
    workspacePackage: "@orbis/pos-app",
    demoStorageKey: "orbis-pos-demo-v1",
    storageStatePath: path.resolve("e2e/.auth/pos.json"),
  },
  one: {
    key: "one",
    name: "Orbis One",
    port: 3003,
    url: url("E2E_ONE_URL", 3003),
    workspacePackage: "@orbis/one-app",
    demoStorageKey: "orbis-one-demo-v1",
    storageStatePath: path.resolve("e2e/.auth/one.json"),
  },
};

export const APP_KEYS = Object.keys(APPS) as AppKey[];

/** Fictional demo profile name — not a real person. */
export const DEMO_NAME = process.env.E2E_DEMO_NAME || "E2E Demo User";

export const supabaseMode = process.env.E2E_SUPABASE_MODE === "1";

/** Env-based fictional test-account credentials (auth specs skip without them). */
export const authEmail = process.env.E2E_EMAIL || "";
export const authPassword = process.env.E2E_PASSWORD || "";
export const hasAuthCredentials = Boolean(supabaseMode && authEmail && authPassword);

export const skipWebServer =
  process.env.E2E_SKIP_WEBSERVER === "1" ||
  Boolean(process.env.E2E_MONEY_URL || process.env.E2E_POS_URL || process.env.E2E_ONE_URL);
