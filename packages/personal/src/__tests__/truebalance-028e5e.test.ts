import { describe, expect, it } from "vitest";
import { FiSubmissionGuard, fiExecuteGuardedSubmission } from "../index";

/* Directive 028E.5E — FI-23 queued submission + FI-24 cross-tab token
   collision. Behavioural tests driving the production coordinator
   (fiExecuteGuardedSubmission, used by FinancialIntelligence.tsx) with two
   guard instances ("tabs") sharing one storage string and a serialized
   per-slot lock queue, mocked RPCs and controlled promises. */

const SCOPE = "s-test";
function sharedStorage() {
  let stored: string | null = null;
  return {
    sync: (g: FiSubmissionGuard) => g.merge(stored),
    persist: (g: FiSubmissionGuard) => { g.merge(stored); stored = g.serialize(); },
    read: () => stored,
  };
}
/** Serialized lock queue per slot, like Web Locks across tabs. */
function lockQueue() {
  const tails = new Map<string, Promise<unknown>>();
  return <T,>(slot: string, run: () => Promise<T>): Promise<T> => {
    const prev = tails.get(slot) ?? Promise.resolve();
    const next = prev.then(run, run);
    tails.set(slot, next.catch(() => undefined));
    return next;
  };
}
function deferred<T = void>() {
  let resolve!: (v: T) => void; let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

function tab(storage: ReturnType<typeof sharedStorage>, instanceId: string) {
  const guard = new FiSubmissionGuard(SCOPE, instanceId);
  storage.sync(guard);
  return {
    guard,
    begin: (slot: string, payload: unknown, key: string) => {
      storage.sync(guard);
      const begun = guard.begin(slot, payload, () => key);
      storage.persist(guard);
      return begun;
    },
    execute: (slot: string, payload: unknown, sub: { key: string; token: string }, opts: {
      withLock: <T>(run: () => Promise<T>) => Promise<T>;
      run: (key: string) => Promise<unknown>;
      refresh?: () => Promise<void>;
      isCurrent?: () => boolean;
    }) => fiExecuteGuardedSubmission({
      guard, slot, payload, key: sub.key, token: sub.token,
      sync: () => storage.sync(guard), persist: () => storage.persist(guard),
      withLock: opts.withLock, isCurrent: opts.isCurrent ?? (() => true),
      run: opts.run, refresh: opts.refresh ?? (async () => undefined),
    }),
  };
}

describe("FI-24 cross-tab token identity", () => {
  it("two concurrently initialized guards mint different tokens for different keys", () => {
    const a = new FiSubmissionGuard(SCOPE, "tabA");
    const b = new FiSubmissionGuard(SCOPE, "tabB");
    const sa = a.begin("obligation", { amount: 100 }, () => "keyA");
    const sb = b.begin("obligation", { amount: 200 }, () => "keyB");
    expect(sa.token).not.toBe(sb.token);
    // default (random) instance ids also differ
    const c = new FiSubmissionGuard(SCOPE).begin("x", {}, () => "k1");
    const d = new FiSubmissionGuard(SCOPE).begin("x", {}, () => "k2");
    expect(c.token).not.toBe(d.token);
  });

  it("PM repro: stale completion cannot clear a cross-tab replacement record", () => {
    const storage = sharedStorage();
    const tabA = tab(storage, "tabA"); const tabB = tab(storage, "tabB");
    const a = tabA.begin("obligation", { amount: 100 }, "keyA");
    // Tab B replaces the record (different payload after reset in its view):
    storage.sync(tabB.guard); tabB.guard.reset("obligation"); storage.persist(tabB.guard);
    const b = tabB.begin("obligation", { amount: 200 }, "keyB");
    expect(b.key).toBe("keyB"); expect(b.token).not.toBe(a.token);
    // merge into A: replacement wins; A's stale completion must not clear it
    storage.sync(tabA.guard);
    expect(tabA.guard.clear("obligation", a.token, a.key)).toBe(false);
    expect(tabA.guard.markSavedPendingRefresh("obligation", a.token, a.key)).toBe(false);
    expect(tabA.guard.reset("obligation", a.token, a.key)).toBe(false);
    // identity survives serialization/restoration
    const restored = FiSubmissionGuard.restore(SCOPE, storage.read());
    expect(restored.clear("obligation", a.token, a.key)).toBe(false);
    expect(restored.clear("obligation", b.token, b.key)).toBe(true);
  });
});

describe("FI-23 queued submission protection (production coordinator)", () => {
  it("PM repro: queued duplicate blocked after confirmed save + failed refresh", async () => {
    const storage = sharedStorage(); const lock = lockQueue();
    const tabA = tab(storage, "tabA"); const tabB = tab(storage, "tabB");
    const payload = { amount: 30000 };
    const a = tabA.begin("obligation", payload, "K1");
    const b = tabB.begin("obligation", payload, "K-other"); // same logical op
    expect(b.key).toBe("K1"); // shared identity
    const gate = deferred(); const rpcKeys: string[] = [];
    const runA = tabA.execute("obligation", payload, a, {
      withLock: (fn) => lock("obligation", fn),
      run: async (key) => { rpcKeys.push(key); await gate.promise; },
      refresh: async () => { throw new Error("refresh failed"); },
    });
    await tick(); // A inside lock, RPC in flight
    const runB = tabB.execute("obligation", payload, b, {
      withLock: (fn) => lock("obligation", fn),
      run: async (key) => { rpcKeys.push(key); },
    });
    gate.resolve();
    expect((await runA).status).toBe("saved_pending_refresh");
    const outcomeB = await runB;
    expect(outcomeB).toEqual({ status: "blocked", reason: "saved_pending_refresh" });
    expect(rpcKeys).toEqual(["K1"]); // B never executed the RPC
    expect(tabB.guard.isSavedPendingRefresh("obligation")).toBe(true);
  });

  it("queued duplicate blocked after confirmed save + successful refresh (no auto new submission)", async () => {
    const storage = sharedStorage(); const lock = lockQueue();
    const tabA = tab(storage, "tabA"); const tabB = tab(storage, "tabB");
    const payload = { amount: 10000 };
    const a = tabA.begin("settle:1", payload, "K1");
    const b = tabB.begin("settle:1", payload, "K-other");
    const gate = deferred(); let rpc = 0;
    const runA = tabA.execute("settle:1", payload, a, {
      withLock: (fn) => lock("settle:1", fn),
      run: async () => { rpc++; await gate.promise; },
    });
    await tick();
    const runB = tabB.execute("settle:1", payload, b, {
      withLock: (fn) => lock("settle:1", fn),
      run: async () => { rpc++; },
    });
    gate.resolve();
    expect((await runA).status).toBe("saved");
    expect(await runB).toEqual({ status: "blocked", reason: "reconciled_or_cancelled" });
    expect(rpc).toBe(1);
  });

  it("queued operation after workspace switch / sign-out never executes", async () => {
    for (const label of ["workspace", "signout"]) {
      const storage = sharedStorage(); const lock = lockQueue();
      const tabA = tab(storage, "tabA");
      const payload = { amount: 500 };
      const a = tabA.begin("reserve", payload, "K1");
      let current = true; let rpc = 0;
      const gate = deferred();
      const blocker = lock("reserve", () => gate.promise);
      const queued = tabA.execute("reserve", payload, a, {
        withLock: (fn) => lock("reserve", fn),
        run: async () => { rpc++; },
        isCurrent: () => current,
      });
      await tick();
      current = false; // workspace switched / signed out while queued
      gate.resolve(); await blocker;
      expect((await queued).status, label).toBe("stale");
      expect(rpc, label).toBe(0);
    }
  });

  it("same-key retry after ambiguous network failure reuses the original key", async () => {
    const storage = sharedStorage(); const lock = lockQueue();
    const tabA = tab(storage, "tabA");
    const payload = { amount: 700 };
    const a = tabA.begin("obligation", payload, "K1");
    const keys: string[] = [];
    const first = await tabA.execute("obligation", payload, a, {
      withLock: (fn) => lock("obligation", fn),
      run: async (key) => { keys.push(key); throw new Error("network timeout"); },
    });
    expect(first.status).toBe("failed");
    const retry = tabA.begin("obligation", payload, "K-new");
    expect(retry.key).toBe("K1");
    const second = await tabA.execute("obligation", payload, retry, {
      withLock: (fn) => lock("obligation", fn),
      run: async (key) => { keys.push(key); },
    });
    expect(second.status).toBe("saved");
    expect(keys).toEqual(["K1", "K1"]);
  });

  it("confirmed saved record remains protected against reset/clear (FI-22 regression)", async () => {
    const storage = sharedStorage(); const lock = lockQueue();
    const tabA = tab(storage, "tabA");
    const payload = { amount: 30000 };
    const a = tabA.begin("obligation", payload, "K1");
    const outcome = await tabA.execute("obligation", payload, a, {
      withLock: (fn) => lock("obligation", fn),
      run: async () => undefined,
      refresh: async () => { throw new Error("refresh failed"); },
    });
    expect(outcome.status).toBe("saved_pending_refresh");
    expect(tabA.guard.reset("obligation")).toBe(false);
    expect(tabA.guard.clear("obligation", a.token, a.key)).toBe(false);
    tabA.guard.clearAll();
    expect(tabA.guard.isSavedPendingRefresh("obligation")).toBe(true);
    expect(() => tabA.begin("obligation", payload, "K2")).toThrow(/saved successfully/);
  });

  it("concurrent unrelated slots both execute", async () => {
    const storage = sharedStorage(); const lock = lockQueue();
    const tabA = tab(storage, "tabA"); const tabB = tab(storage, "tabB");
    const a = tabA.begin("obligation", { amount: 1 }, "K1");
    const b = tabB.begin("reserve", { amount: 2 }, "K2");
    let rpc = 0;
    const [oa, ob] = await Promise.all([
      tabA.execute("obligation", { amount: 1 }, a, { withLock: (fn) => lock("obligation", fn), run: async () => { rpc++; } }),
      tabB.execute("reserve", { amount: 2 }, b, { withLock: (fn) => lock("reserve", fn), run: async () => { rpc++; } }),
    ]);
    expect(oa.status).toBe("saved"); expect(ob.status).toBe("saved"); expect(rpc).toBe(2);
  });

  it("workspace/user isolation: foreign scope records never merge or block", () => {
    const foreign = new FiSubmissionGuard("other-scope", "tabX");
    const f = foreign.begin("obligation", { amount: 1 }, () => "KF");
    foreign.markSavedPendingRefresh("obligation", f.token, f.key);
    const mine = new FiSubmissionGuard(SCOPE, "tabA");
    expect(mine.merge(foreign.serialize())).toBe(0);
    expect(mine.isSavedPendingRefresh("obligation")).toBe(false);
    expect(mine.begin("obligation", { amount: 1 }, () => "K1").key).toBe("K1");
  });
});
