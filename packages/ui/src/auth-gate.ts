/**
 * ORB-120 (Directive 016 Phase B): shared AuthGate session state machine
 * for Orbis Money, POS and One.
 *
 * Model (POS ORB-088/111 guard, aligned to all three apps and hardened):
 * - INITIAL_SESSION replays the locally stored session WITHOUT server
 *   validation, so it never mounts protected content and never ends the
 *   neutral "Checking session…" state. Only the server validation
 *   (supabase auth.getUser()) or a server-validated auth event may set
 *   the user. An expired stored session therefore cannot flash a
 *   workspace load.
 * - SIGNED_IN / TOKEN_REFRESHED / USER_UPDATED / PASSWORD_RECOVERY /
 *   MFA_CHALLENGE_VERIFIED are server-validated events and apply at
 *   once; SIGNED_OUT (including another tab) clears immediately.
 * - Every applied auth event advances a generation counter. A delayed
 *   getUser() validation carries the generation it started in; if a
 *   sign-out or account change landed meanwhile, the stale validation
 *   result is discarded instead of restoring the signed-out or
 *   previous account. Disposal (unmount) discards it too.
 * - Messages: `message` is present in an update only when the gate
 *   itself must show one (expired/unverifiable session, network
 *   failure). Auth events and stale results leave any form message
 *   (register / reset / sign-in errors) untouched, as before.
 */

export interface AuthGateUser { id: string; email: string }

export interface AuthGateUpdate {
  user: AuthGateUser | null;
  checking: boolean;
  /** Present only when the gate must replace the visible message. */
  message?: string;
}

export const AUTH_GATE_NETWORK_MESSAGE =
  "Session could not be verified — check your connection and sign in again.";

/** Events that carry a server-validated session and may mount the app. */
const SERVER_VALIDATED_EVENTS = new Set([
  "SIGNED_IN",
  "TOKEN_REFRESHED",
  "USER_UPDATED",
  "PASSWORD_RECOVERY",
  "MFA_CHALLENGE_VERIFIED",
]);

export interface AuthGateController {
  /** Start server validation; returns the token its result must carry. */
  beginValidation(): number;
  /** Apply a getUser() result unless a newer auth event superseded it. */
  validationResolved(
    token: number,
    user: AuthGateUser | null,
    failureMessage?: string | null,
  ): void;
  /** Apply a getUser() transport failure (network) unless superseded. */
  validationFailed(token: number): void;
  /** Apply an onAuthStateChange event. INITIAL_SESSION is ignored. */
  authEvent(event: string, sessionUser: AuthGateUser | null): void;
  /** Unmount: no further updates are emitted. */
  dispose(): void;
}

export function createAuthGateController(
  onUpdate: (update: AuthGateUpdate) => void,
): AuthGateController {
  let generation = 0;
  let disposed = false;

  const isCurrent = (token: number) => !disposed && token === generation;

  return {
    beginValidation() {
      return generation;
    },
    validationResolved(token, user, failureMessage) {
      if (!isCurrent(token)) return; // stale: signed out / account changed
      if (user) {
        onUpdate({ user, checking: false });
      } else if (failureMessage) {
        onUpdate({ user: null, checking: false, message: failureMessage });
      } else {
        // Anonymous (no stored session): silent, show the sign-in form.
        onUpdate({ user: null, checking: false });
      }
    },
    validationFailed(token) {
      if (!isCurrent(token)) return;
      onUpdate({
        user: null,
        checking: false,
        message: AUTH_GATE_NETWORK_MESSAGE,
      });
    },
    authEvent(event, sessionUser) {
      if (disposed) return;
      // Locally replayed, not server-validated: never mount, never
      // clear, never end neutral loading. getUser() decides.
      if (event === "INITIAL_SESSION") return;
      if (event === "SIGNED_OUT") {
        generation += 1; // invalidate any in-flight validation
        onUpdate({ user: null, checking: false });
        return;
      }
      if (SERVER_VALIDATED_EVENTS.has(event)) {
        generation += 1; // invalidate any in-flight validation
        onUpdate({ user: sessionUser, checking: false });
      }
      // Unknown events are ignored rather than trusted with a session.
    },
    dispose() {
      disposed = true;
      generation += 1;
    },
  };
}
