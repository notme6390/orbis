import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Directive 016.1: e2e-auth provisioning exited before sign-in because it
// required signup.data.session.access_token, but GoTrue REST returns the
// session with TOP-LEVEL access_token (nested session is the supabase-js
// wrapper shape). Guard the corrected contract statically — the script is
// a top-level CI program with side effects, so it cannot be imported.
const script = readFileSync(
  path.resolve(__dirname, "../../../../e2e/scripts/provision-auth-users.mjs"),
  "utf8",
);

describe("directive 016.1 auth provisioning script", () => {
  it("accepts top-level or nested signup access token for masking", () => {
    expect(script).toContain(
      "signup.data.access_token ?? signup.data.session?.access_token",
    );
    expect(script).toContain("::add-mask::${signupAccessToken}");
  });

  it("does not exit on an absent signup session", () => {
    expect(script).not.toContain("if (!signup.data.session?.access_token)");
    expect(script).not.toContain("Signup returned no session");
  });

  it("treats password sign-in as authoritative and classifies email_not_confirmed", () => {
    expect(script).toContain('authPost("token?grant_type=password"');
    expect(script).toContain('code === "email_not_confirmed"');
    expect(script).toContain("Fictional sign-in verification failed");
  });

  it("keeps explicit workspace provisioning, no auto-create for ordinary users", () => {
    expect(script).toContain("/rest/v1/rpc/create_workspace");
    expect(script).toContain('p_type: "business"');
  });
});

describe("directive 016.1 Money shell-first + personal workspace", () => {
  const moneyApp = readFileSync(
    path.resolve(__dirname, "../../../../apps/money/src/components/App.tsx"), "utf8");
  const moneyData = readFileSync(
    path.resolve(__dirname, "../../../../apps/money/src/lib/supabase-data.ts"), "utf8");

  it("provisioning verifies personal workspace and creates only if missing", () => {
    expect(script).toContain("hasPersonal");
    expect(script).toContain('p_type: "personal"');
    expect(script).toContain("if (!hasPersonal)");
  });

  it("Money renders shell after membership, before ledger tables", () => {
    expect(moneyData).toContain("loadPersonalWorkspace");
    expect(moneyData).toContain("onWorkspace?.(workspaceId)");
    expect(moneyApp).toContain("shellScope?.userId === user.id");
    // Access-revoked preserved: no auto-create anywhere in Money load path.
    expect(moneyData).toContain("Access revoked or no workspace");
    expect(moneyData).not.toContain("create_workspace");
    expect(moneyApp).not.toContain("create_workspace");
  });

  it("Money loader passes validated user id and scopes contributions", () => {
    expect(moneyApp).toContain("db.loadPersonalLedger(user.id");
    expect(moneyData).toContain('.from("goal_contributions").select("*").eq("workspace_id", workspaceId)');
  });
});
