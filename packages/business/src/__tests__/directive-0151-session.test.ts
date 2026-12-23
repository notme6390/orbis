import { describe, it, expect } from "vitest";
import { workspaceAccessState, NO_WORKSPACE_MESSAGE } from "../authorization";

/**
 * Directive 015.1 PM decision: removed staff receive an
 * access-revoked / no-workspace experience; a business workspace is
 * never auto-created on session load (explicit action only).
 */
describe("015.1 workspace access state", () => {
  it("member is ready", () => {
    expect(workspaceAccessState(true)).toBe("ready");
  });
  it("removed / never-provisioned user is no-workspace, not provisioned", () => {
    expect(workspaceAccessState(false)).toBe("no-workspace");
    expect(NO_WORKSPACE_MESSAGE).toMatch(/Access revoked or no workspace/);
    expect(NO_WORKSPACE_MESSAGE).toMatch(/No new workspace has been created/);
  });
});
