import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAuthGateController,
  AUTH_GATE_NETWORK_MESSAGE,
  type AuthGateUpdate,
  type AuthGateUser,
} from "../auth-gate";

/**
 * ORB-120 (Directive 016 Phase B): Money + One AuthGate INITIAL_SESSION
 * aligned with the POS server-verification guard, hardened so a delayed
 * getUser() validation cannot restore a signed-out or previous account.
 * The same controller drives all three app shells (wiring asserted
 * below), so the race matrix runs once per app.
 */

const APPS = ["money", "pos", "one"] as const;
const A: AuthGateUser = { id: "user-a", email: "a@example.in" };
const B: AuthGateUser = { id: "user-b", email: "b@example.in" };
const EXPIRED = "Session could not be verified (expired or network failure). Sign in again.";

function harness() {
  const updates: AuthGateUpdate[] = [];
  const gate = createAuthGateController((u) => updates.push(u));
  return { gate, updates, last: () => updates[updates.length - 1] };
}

describe.each(APPS)("ORB-120 AuthGate (%s)", () => {
  it("INITIAL_SESSION never mounts protected content before validation", () => {
    const { gate, updates, last } = harness();
    const validation = gate.beginValidation();
    gate.authEvent("INITIAL_SESSION", A); // locally stored, unverified
    expect(updates).toHaveLength(0); // still neutral "Checking session…"
    gate.validationResolved(validation, A); // server verified
    expect(last()).toEqual({ user: A, checking: false });
  });

  it("expired stored session ends at sign-in with the failure message", () => {
    const { gate, updates, last } = harness();
    const validation = gate.beginValidation();
    gate.authEvent("INITIAL_SESSION", A);
    gate.validationResolved(validation, null, EXPIRED);
    expect(updates).toHaveLength(1);
    expect(last()).toEqual({ user: null, checking: false, message: EXPIRED });
  });

  it("anonymous (no stored session) ends at sign-in silently", () => {
    const { gate, last } = harness();
    const validation = gate.beginValidation();
    gate.authEvent("INITIAL_SESSION", null);
    gate.validationResolved(validation, null, null);
    expect(last()).toEqual({ user: null, checking: false });
    expect(last()).not.toHaveProperty("message");
  });

  it("delayed validation cannot restore a signed-out account", () => {
    const { gate, updates, last } = harness();
    const validation = gate.beginValidation();
    gate.authEvent("INITIAL_SESSION", A);
    gate.authEvent("SIGNED_OUT", null); // e.g. another tab, mid-validation
    expect(last()).toEqual({ user: null, checking: false });
    gate.validationResolved(validation, A); // stale success: discarded
    gate.validationFailed(validation); // stale failure: no message either
    expect(updates).toHaveLength(1);
    expect(last().user).toBeNull();
  });

  it("delayed validation cannot overwrite an account change", () => {
    const { gate, updates, last } = harness();
    const validation = gate.beginValidation();
    gate.authEvent("INITIAL_SESSION", A);
    gate.authEvent("SIGNED_IN", B); // account changed mid-validation
    gate.validationResolved(validation, A); // stale previous account
    gate.validationResolved(validation, null, EXPIRED); // stale expiry
    expect(updates).toHaveLength(1);
    expect(last()).toEqual({ user: B, checking: false });
  });

  it("server-validated events apply at once and supersede validation", () => {
    for (const event of [
      "SIGNED_IN", "TOKEN_REFRESHED", "USER_UPDATED",
      "PASSWORD_RECOVERY", "MFA_CHALLENGE_VERIFIED",
    ]) {
      const { gate, updates, last } = harness();
      const validation = gate.beginValidation();
      gate.authEvent(event, B);
      expect(last()).toEqual({ user: B, checking: false });
      gate.validationResolved(validation, A);
      expect(updates).toHaveLength(1);
      expect(last().user).toEqual(B);
    }
  });

  it("sign-out clears a mounted session; INITIAL_SESSION cannot restore it", () => {
    const { gate, updates, last } = harness();
    const validation = gate.beginValidation();
    gate.validationResolved(validation, A);
    gate.authEvent("SIGNED_OUT", null);
    expect(last()).toEqual({ user: null, checking: false });
    gate.authEvent("INITIAL_SESSION", A); // stale local replay
    expect(updates).toHaveLength(2);
    expect(last().user).toBeNull();
  });

  it("network failure shows the verify message; stale failure is ignored", () => {
    const { gate, last } = harness();
    const validation = gate.beginValidation();
    gate.validationFailed(validation);
    expect(last()).toEqual({
      user: null, checking: false, message: AUTH_GATE_NETWORK_MESSAGE,
    });

    const second = harness();
    const stale = second.gate.beginValidation();
    second.gate.authEvent("SIGNED_IN", B);
    second.gate.validationFailed(stale);
    expect(second.updates).toHaveLength(1);
    expect(second.last()).toEqual({ user: B, checking: false });
  });

  it("unknown events are not trusted with a session", () => {
    const { gate, updates } = harness();
    gate.beginValidation();
    gate.authEvent("SOME_FUTURE_EVENT", A);
    expect(updates).toHaveLength(0);
  });

  it("no updates after dispose (unmount)", () => {
    const { gate, updates } = harness();
    const validation = gate.beginValidation();
    gate.dispose();
    gate.validationResolved(validation, A);
    gate.authEvent("SIGNED_IN", A);
    expect(updates).toHaveLength(0);
  });
});

describe("ORB-120 shell wiring (all three apps)", () => {
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)), "../../../..",
  );
  const shell = (app: string) =>
    readFileSync(path.join(root, `apps/${app}/src/lib/shell.tsx`), "utf8");

  it.each(APPS)("%s shell drives the shared controller", (app) => {
    const src = shell(app);
    expect(src).toContain("createAuthGateController");
    expect(src).toContain("gate.authEvent(event,");
    expect(src).toContain("gate.beginValidation()");
    expect(src).toContain("gate.validationResolved(");
    expect(src).toContain("gate.validationFailed(validation)");
    expect(src).toContain("gate.dispose()");
    // No app-local INITIAL_SESSION handling left to drift.
    expect(src).not.toContain('event === "INITIAL_SESSION"');
    expect(src).not.toContain("sessionVerified");
    // Preserved surfaces: demo entry, TEST banner, neutral loading.
    expect(src).toContain("orbis-demo-user");
    expect(src).toContain("<TestEnvironmentBanner />");
    expect(src).toContain("Checking session…");
    expect(src).toContain("sessionFailureMessage(error?.name)");
  });

  it("money, pos and one shells are byte-identical (no auth drift)", () => {
    expect(shell("money")).toBe(shell("pos"));
    expect(shell("one")).toBe(shell("pos"));
  });
});
