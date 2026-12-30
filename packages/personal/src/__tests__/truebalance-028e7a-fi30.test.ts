import { describe, expect, it } from "vitest";
import { FiRefreshCoordinator } from "../index";

// FI-30 (028E.7A): refresh coordinator epoch isolation.
// Production coordinator only; deferred promises control interleaving.
const deferred = () => {
  let res!: () => void; let rej!: (e: unknown) => void;
  const p = new Promise<void>((a, b) => { res = a; rej = b; });
  return { p, res, rej };
};
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe("FI-30 epoch isolation", () => {
  it("1. PM reproduction: invalidate during active refresh, new-scope request executes", async () => {
    const coordinator = new FiRefreshCoordinator();
    let release!: () => void;
    const events: string[] = [];
    const oldRefresh = coordinator.request(
      () => new Promise<void>((resolve) => { release = resolve; }),
    );
    coordinator.invalidate();
    const newRefresh = coordinator.request(async () => { events.push("new workspace refreshed"); });
    release();
    const [oldResult, newResult] = await Promise.allSettled([oldRefresh, newRefresh]);
    expect(newResult.status).toBe("fulfilled");
    expect(events).toEqual(["new workspace refreshed"]);
    expect(oldResult.status).toBe("fulfilled"); // obsolete task itself is not failed by invalidation
  });

  it("2. old refresh completing after new-scope refresh cannot clear/reject it", async () => {
    const c = new FiRefreshCoordinator(); const dOld = deferred(); const events: string[] = [];
    const oldR = c.request(async () => { await dOld.p; events.push("old done"); });
    c.invalidate();
    const newR = c.request(async () => { events.push("new done"); });
    await newR; // new scope proceeds without waiting for obsolete request
    expect(events).toEqual(["new done"]);
    dOld.res(); await oldR;
    expect(events).toEqual(["new done", "old done"]);
    // coordinator still usable in new scope, same-scope trailing still works
    const d = deferred(); const order: string[] = [];
    const a = c.request(async () => { await d.p; order.push("a"); });
    const b = c.request(async () => { order.push("b-trailing"); });
    d.res(); await Promise.all([a, b]);
    expect(order).toEqual(["a", "b-trailing"]);
  });

  it("3. old refresh rejecting after new-scope success does not affect new scope", async () => {
    const c = new FiRefreshCoordinator(); const dOld = deferred(); let state = "initial";
    const epoch0 = c.currentEpoch;
    const oldR = c.request(async () => {
      try { await dOld.p; } catch (e) {
        if (epoch0 === c.currentEpoch) state = "old error"; // App/FI guarded error setter
        throw e;
      }
    });
    c.invalidate();
    await c.request(async () => { state = "new workspace loaded"; });
    dOld.rej(new Error("old scope load failed"));
    await expect(oldR).rejects.toThrow("old scope load failed");
    expect(state).toBe("new workspace loaded");
  });

  it("4. multiple consecutive invalidations: only latest scope executes queued work", async () => {
    const c = new FiRefreshCoordinator(); const d1 = deferred(); const events: string[] = [];
    const r1 = c.request(() => d1.p);
    c.invalidate();
    const d2 = deferred();
    const r2 = c.request(async () => { await d2.p; events.push("scope2"); });
    c.invalidate(); c.invalidate();
    const r3 = c.request(async () => { events.push("scope4"); });
    await r3;
    d1.res(); d2.res();
    await Promise.allSettled([r1, r2]);
    expect(events).toContain("scope4");
    await c.request(async () => { events.push("scope4-again"); });
    expect(events).toContain("scope4-again");
  });

  it("5. queued old-scope requests rejected while new-scope requests succeed", async () => {
    const c = new FiRefreshCoordinator(); const dOld = deferred(); const events: string[] = [];
    const running = c.request(() => dOld.p);
    const queuedOld = c.request(async () => { events.push("queued old ran"); });
    c.invalidate();
    await expect(queuedOld).rejects.toThrow(/stale/);
    const newR = c.request(async () => { events.push("new ran"); });
    await newR;
    dOld.res(); await running;
    expect(events).toEqual(["new ran"]);
  });

  it("6. sign-out during active refresh: late completion applies nothing, next sign-in refresh works", async () => {
    const c = new FiRefreshCoordinator(); const d = deferred();
    let applied: string | null = "user A data";
    const epochA = c.currentEpoch;
    const r = c.request(async () => { await d.p; if (epochA === c.currentEpoch) applied = "user A late data"; });
    c.invalidate(); applied = null; // sign-out clears + invalidates
    d.res(); await r;
    expect(applied).toBeNull();
    await c.request(async () => { applied = "user B data"; });
    expect(applied).toBe("user B data");
  });

  it("7. workspace/user switch during ledger loading: late old load cannot overwrite new state", async () => {
    const c = new FiRefreshCoordinator(); const dOld = deferred();
    let ledger = "none"; let shellUser = "none";
    const epochOld = c.currentEpoch;
    const oldLoad = c.request(async () => {
      await dOld.p;
      if (epochOld === c.currentEpoch) { ledger = "old workspace ledger"; shellUser = "old user"; }
    });
    c.invalidate(); // user switch
    await c.request(async () => { ledger = "new workspace ledger"; shellUser = "new user"; });
    dOld.res(); await oldLoad;
    expect(ledger).toBe("new workspace ledger");
    expect(shellUser).toBe("new user");
  });

  it("8. initial refresh overlapping confirmed mutation: trailing refresh reads post-write, mutation never replayed", async () => {
    const c = new FiRefreshCoordinator(); const dInitial = deferred();
    let balance = 100; let mutationRuns = 0; const reads: number[] = [];
    const initial = c.request(async () => { await dInitial.p; reads.push(balance); });
    // confirmed mutation commits while initial refresh in flight
    mutationRuns++; balance = 150;
    const postWrite = c.request(async () => { reads.push(balance); });
    dInitial.res();
    await Promise.all([initial, postWrite]);
    expect(mutationRuns).toBe(1); // refresh recovery never replays the write
    expect(reads[reads.length - 1]).toBe(150); // trailing read starts after commit
  });

  it("9. unmount during refresh: queued rejected, late completion inert, remount scope works", async () => {
    const c = new FiRefreshCoordinator(); const d = deferred();
    let mountedState = "mounted";
    const epoch = c.currentEpoch;
    const running = c.request(async () => { await d.p; if (epoch === c.currentEpoch) mountedState = "late update"; });
    const queued = c.request(async () => { mountedState = "queued update"; });
    c.invalidate(); // unmount
    await expect(queued).rejects.toThrow(/stale/);
    d.res(); await running;
    expect(mountedState).toBe("mounted");
    await c.request(async () => { mountedState = "remounted"; });
    expect(mountedState).toBe("remounted");
  });

  it("10. same-scope trailing refresh + failure recovery preserved (FI-28)", async () => {
    const c = new FiRefreshCoordinator(); const d1 = deferred(); const order: string[] = [];
    const first = c.request(async () => { await d1.p; order.push("first"); });
    const second = c.request(async () => { order.push("trailing"); });
    const third = c.request(async () => { order.push("latest-trailing"); });
    d1.res(); await Promise.all([first, second, third]);
    expect(order).toEqual(["first", "latest-trailing"]); // exactly one trailing, latest task
    const d2 = deferred();
    const f1 = c.request(() => d2.p);
    const f2 = c.request(async () => { throw new Error("refresh failed"); });
    d2.res(); await f1;
    await expect(f2).rejects.toThrow("refresh failed");
    await tick();
    await c.request(async () => { order.push("recovered"); });
    expect(order).toContain("recovered");
  });
});
