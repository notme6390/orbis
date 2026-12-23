#!/usr/bin/env node
/**
 * ORB-008: provision fictional Supabase auth accounts for the CI auth-e2e job.
 *
 * Creates ONE fictional account in-job via the Supabase Auth signup API
 * (publishable/anon key only — never a service-role key), verifies a real
 * password sign-in round-trip, and generates (but does not create) the
 * register-flow account plus a wrong password. Credentials are generated
 * per run, masked with ::add-mask::, and handed to later steps only via
 * $GITHUB_ENV. They are never committed, never printed unmasked, and the
 * account is fictional (@example.com) on a non-production project.
 *
 * Env in:  ORBIS_E2E_SUPABASE_URL, ORBIS_E2E_SUPABASE_PUBLISHABLE_KEY
 *          (GitHub secrets of the same names; see .github/workflows/ci.yml)
 * Env out (via $GITHUB_ENV): E2E_EMAIL, E2E_PASSWORD,
 *          E2E_REGISTER_EMAIL, E2E_REGISTER_PASSWORD, E2E_WRONG_PASSWORD
 *
 * Requires email confirmation OFF on the test project (fictional users
 * only, as on orbis-dev). The password sign-in below is the authoritative
 * check: if confirmation is ON it fails with email_not_confirmed and this
 * reports that classification instead of letting UI specs fail mysteriously.
 * Accounts accumulate per run by design (unique per run/attempt); prune
 * the fictional e2e users on the test project periodically.
 */
import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const url = (process.env.ORBIS_E2E_SUPABASE_URL || "").replace(/\/$/, "");
const key = process.env.ORBIS_E2E_SUPABASE_PUBLISHABLE_KEY || "";
if (!url || !key) {
  console.error("ORBIS_E2E_SUPABASE_URL / ORBIS_E2E_SUPABASE_PUBLISHABLE_KEY not set");
  process.exit(2);
}
if (!/^https:\/\//.test(url)) {
  console.error("ORBIS_E2E_SUPABASE_URL must be https");
  process.exit(2);
}

const runTag = `${process.env.GITHUB_RUN_ID || "local"}-${process.env.GITHUB_RUN_ATTEMPT || "1"}-${randomBytes(4).toString("hex")}`;
const password = () => `${randomBytes(24).toString("base64url")}Aa1!`;
const creds = {
  E2E_EMAIL: `orbis-e2e-${runTag}@example.com`,
  E2E_PASSWORD: password(),
  E2E_REGISTER_EMAIL: `orbis-e2e-reg-${runTag}@example.com`,
  E2E_REGISTER_PASSWORD: password(),
  E2E_WRONG_PASSWORD: password(),
};
// Mask before any use so no later step/log line can echo them.
for (const value of Object.values(creds)) console.log(`::add-mask::${value}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function authPost(path, body) {
  // Bounded retry only for transient rate-limit/server responses from
  // the shared fictional test project (push+PR runs provision at once).
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${url}/auth/v1/${path}`, {
      method: "POST",
      headers: { apikey: key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if ((res.status !== 429 && res.status < 500) || attempt >= 4) {
      return { status: res.status, data };
    }
    console.log(`Auth ${path} HTTP ${res.status}; retry ${attempt}/3 after backoff`);
    await sleep(attempt * 15000);
  }
}
// Error detail without echoing the request (email/password) back into logs.
const errDetail = ({ status, data }) =>
  `HTTP ${status} ${data.error_code || data.code || ""} ${String(data.msg || data.message || "").slice(0, 160)}`.trim();

const signup = await authPost("signup", { email: creds.E2E_EMAIL, password: creds.E2E_PASSWORD });
// GoTrue REST shapes: with confirmation OFF, signup returns a session
// object with TOP-LEVEL access_token/refresh_token and a nested user;
// with confirmation ON it returns the user object alone. (The nested
// session.access_token shape is the supabase-js client wrapper, not REST.)
const signupUser = signup.data.user ?? (signup.data.id ? signup.data : null);
if (signup.status >= 400 || !signupUser) {
  console.error(`Fictional signup failed: ${errDetail(signup)}`);
  process.exit(1);
}
// Mask any signup session tokens (top-level REST or nested), but do NOT
// exit when signup carries no session: the password sign-in verification
// below is authoritative and fails genuinely (email_not_confirmed) if
// confirmation is ON for this project.
const signupAccessToken = signup.data.access_token ?? signup.data.session?.access_token;
const signupRefreshToken = signup.data.refresh_token ?? signup.data.session?.refresh_token;
if (signupAccessToken) console.log(`::add-mask::${signupAccessToken}`);
if (signupRefreshToken) console.log(`::add-mask::${signupRefreshToken}`);

const login = await authPost("token?grant_type=password", {
  email: creds.E2E_EMAIL,
  password: creds.E2E_PASSWORD,
});
if (login.status >= 400 || !login.data.access_token) {
  const code = login.data.error_code || login.data.code || "";
  if (code === "email_not_confirmed") {
    console.error(
      `Fictional sign-in verification failed [email_not_confirmed]: ${errDetail(login)} — ` +
        "email confirmation appears to be ON for this project. The auth-e2e job needs a " +
        "non-production project with confirmation off for fictional users " +
        "(see docs/audit/ORB_008_013_AUTH_E2E.md).",
    );
  } else {
    console.error(`Fictional sign-in verification failed: ${errDetail(login)}`);
  }
  process.exit(1);
}
console.log(`::add-mask::${login.data.access_token}`);
if (login.data.refresh_token) console.log(`::add-mask::${login.data.refresh_token}`);

// Directive 015.1/016: POS/One no longer auto-create a business
// workspace on session load (removed staff must see access-revoked).
// Provision the fictional account's business workspace explicitly via
// the create_workspace RPC with its own session (publishable key only),
// mirroring the explicit first-run creation a real owner performs.
const wsRes = await fetch(`${url}/rest/v1/rpc/create_workspace`, {
  method: "POST",
  headers: {
    apikey: key,
    Authorization: `Bearer ${login.data.access_token}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    p_type: "business",
    p_name: "My Business",
    p_idempotency_key: `e2e-provision-${runTag}`,
    p_timezone: "Asia/Kolkata",
  }),
});
const wsData = await wsRes.json().catch(() => ({}));
if (wsRes.status >= 400 || !wsData) {
  console.error(
    `Fictional business workspace provisioning failed: HTTP ${wsRes.status} ` +
      `${wsData.code || ""} ${String(wsData.message || "").slice(0, 160)}`.trim(),
  );
  process.exit(1);
}
console.log("Fictional business workspace provisioned explicitly (create_workspace RPC).");

// Directive 016.1: Money/One also require a PERSONAL workspace. It is
// normally created by the handle_new_user signup trigger, but verify
// explicitly and create only if missing — never duplicate (Money/One
// pick the first personal membership). Explicit provisioning for the
// fictional account only; ordinary users still get no auto-create on
// session load and removed staff still see access-revoked.
const memberRes = await fetch(
  `${url}/rest/v1/workspace_memberships?select=workspace_id,workspaces!inner(type)`,
  { headers: { apikey: key, Authorization: `Bearer ${login.data.access_token}` } },
);
const memberships = await memberRes.json().catch(() => []);
if (memberRes.status >= 400 || !Array.isArray(memberships)) {
  console.error(`Fictional membership verification failed: HTTP ${memberRes.status}`);
  process.exit(1);
}
const hasPersonal = memberships.some((m) => {
  const w = Array.isArray(m.workspaces) ? m.workspaces[0] : m.workspaces;
  return w?.type === "personal";
});
if (!hasPersonal) {
  const perRes = await fetch(`${url}/rest/v1/rpc/create_workspace`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${login.data.access_token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      p_type: "personal",
      p_name: "Personal",
      p_idempotency_key: `e2e-provision-personal-${runTag}`,
      p_timezone: "Asia/Kolkata",
    }),
  });
  const perData = await perRes.json().catch(() => ({}));
  if (perRes.status >= 400 || !perData) {
    console.error(
      `Fictional personal workspace provisioning failed: HTTP ${perRes.status} ` +
        `${perData.code || ""} ${String(perData.message || "").slice(0, 160)}`.trim(),
    );
    process.exit(1);
  }
  console.log("Fictional personal workspace provisioned explicitly (signup trigger had not created one).");
} else {
  console.log("Fictional personal workspace verified (signup trigger).");
}

if (!process.env.GITHUB_ENV) {
  console.error("GITHUB_ENV not set — refusing to print generated credentials. Run in CI.");
  process.exit(2);
}
appendFileSync(
  process.env.GITHUB_ENV,
  Object.entries(creds).map(([k, v]) => `${k}=${v}\n`).join(""),
);
console.log("Fictional auth account provisioned and sign-in verified (credentials masked, in $GITHUB_ENV only).");
