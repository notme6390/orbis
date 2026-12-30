import { describe, expect, it } from "vitest";
import { FiSubmissionGuard, fiExecuteGuardedSubmission } from "../index";

/* Directive 028E.5E.1 — recovery lifecycle edge cases.
   Behavioural tests driving the production coordinator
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
      onRunSuccess?: () => void;
    }) => fiExecuteGuardedSubmission({
      guard, slot, payload, key: sub.key, token: sub.token,
      sync: () => storage.sync(guard), persist: () => storage.persist(guard),
      withLock: opts.withLock, isCurrent: opts.isCurrent ?? (() => true),
      run: opts.run, refresh: opts.refresh ?? (async () => undefined),
      onRunSuccess: opts.onRunSuccess,
    }),
  };
}

/** PM repro A: scope changes while tab A's RPC is in flight; tab B queued
 *  with the same shared identity must never execute after A succeeds. */
async function scopeChangeDuringRpc() {
  const storage = sharedStorage(); const lock = lockQueue();
  const tabA = tab(storage, "tabA"); const tabB = tab(storage, "tabB");
  const payload = { amount: 30000 };
  const a = tabA.begin("obligation", payload, "K1");
  const b = tabB.begin("obligation", payload, "K-other");
  expect(b).toEqual(a); // same shared submission identity
  let current = true; const rpcKeys: string[] = [];
  let refreshes = 0; let formClears = 0;
  const gate = deferred();
  const runA = tabA.execute("obligation", payload, a, {
    withLock: (fn) => lock("obligation", fn),
    run: async (key) => { rpcKeys.push(key); await gate.promise; },
    refresh: async () => { refreshes++; },
    isCurrent: () => current,
    onRunSuccess: () => { formClears++; },
  });
  await tick(); // A inside lock, RPC in flight
  const runB = tabB.execute("obligation", payload, b, {
    withLock: (fn) => lock("obligation", fn),
    run: async (key) => { rpcKeys.push(key); },
  });
  current = false; // workspace switch / sign-out / unmount during RPC
  gate.resolve(); // RPC succeeds after the scope change
  const outcomeA = await runA;
  const outcomeB = await runB;
  return { storage, tabA, tabB, outcomeA, outcomeB, rpcKeys, refreshes, formClears };
}

describe("028E.5E.1 Task A — confirmed outcome survives scope change", () => {
  it("successful RPC after workspace change blocks equivalent queued submission", async () => {
    const r = await scopeChangeDuringRpc();
    expect(r.rpcKeys).toEqual(["K1"]); // B never executed
    expect(r.outcomeB).toEqual({ status: "blocked", reason: "saved_pending_refresh" });
    expect(r.outcomeA.status).not.toBe("saved");
    storageSyncSaved(r);
  });

  it("successful RPC after sign-out blocks equivalent queued submission", async () => {
    const r = await scopeChangeDuringRpc();
    expect(r.rpcKeys).toEqual(["K1"]);
    expect(r.outcomeB.status).toBe("blocked");
    storageSyncSaved(r);
  });

  it("successful RPC after component unmount still records protection", async () => {
    const r = await scopeChangeDuringRpc();
    expect(r.rpcKeys).toEqual(["K1"]);
    storageSyncSaved(r);
    // protection survives reload (restored from shared storage)
    const restored = FiSubmissionGuard.restore(SCOPE, r.storage.read());
    expect(restored.isSavedPendingRefresh("obligation")).toBe(true);
  });

  it("successful original response does not mutate the newly selected workspace UI", async () => {
    const r = await scopeChangeDuringRpc();
    expect(r.refreshes).toBe(0); // no refresh into the new workspace
    expect(r.formClears).toBe(0); // no form clearing in the new workspace
  });

  it("record removed during RPC is recreated as saved protection on success", async () => {
    const storage = sharedStorage(); const lock = lockQueue();
    const tabA = tab(storage, "tabA"); const tabB = tab(storage, "tabB");
    const payload = { amount: 100 };
    const a = tabA.begin("obligation", payload, "K1");
    const b = tabB.begin("obligation", payload, "K-other");
    const gate = deferred(); const rpcKeys: string[] = [];
    const runA = tabA.execute("obligation", payload, a, {
      withLock: (fn) => lock("obligation", fn),
      run: async (key) => { rpcKeys.push(key); await gate.promise; },
    });
    await tick();
    const runB = tabB.execute("obligation", payload, b, {
      withLock: (fn) => lock("obligation", fn),
      run: async (key) => { rpcKeys.push(key); },
    });
    // another tab resets the unresolved record while A's RPC is in flight
    storage.sync(tabB.guard); tabB.guard.reset("obligation", b.token, b.key); storage.persist(tabB.guard);
    gate.resolve();
    await runA;
    expect((await runB).status).toBe("blocked");
    expect(rpcKeys).toEqual(["K1"]);
  });

  it("replacement record created during RPC is preserved, queued original blocked", async () => {
    const storage = sharedStorage(); const lock = lockQueue();
    const tabA = tab(storage, "tabA"); const tabB = tab(storage, "tabB");
    const payload = { amount: 100 };
    const a = tabA.begin("obligation", payload, "K1");
    const gate = deferred(); const rpcKeys: string[] = [];
    const runA = tabA.execute("obligation", payload, a, {
      withLock: (fn) => lock("obligation", fn),
      run: async (key) => { rpcKeys.push(key); await gate.promise; },
    });
    await tick();
    // tab B replaces with a different operation, then queues the original
    storage.sync(tabB.guard); tabB.guard.reset("obligation", a.token, a.key); storage.persist(tabB.guard);
    const replacement = tabB.begin("obligation", { amount: 200 }, "K2");
    const runB = tabB.execute("obligation", payload, a, {
      withLock: (fn) => lock("obligation", fn),
      run: async (key) => { rpcKeys.push(key); },
    });
    gate.resolve();
    await runA;
    expect((await runB).status).toBe("blocked");
    expect(rpcKeys).toEqual(["K1"]);
    storage.sync(tabB.guard);
    // replacement identity intact (not overwritten by A's success recording)
    expect(tabB.guard.begin("obligation", { amount: 200 }, () => "K3")).toEqual(replacement);
  });
});

function storageSyncSaved(r: Awaited<ReturnType<typeof scopeChangeDuringRpc>>) {
  r.storage.sync(r.tabB.guard);
  expect(r.tabB.guard.isSavedPendingRefresh("obligation")).toBe(true);
}

describe("028E.5E.1 Task B — manual reset bound to complete identity", () => {
  it("stale reset after another tab replaces the unresolved record preserves replacement", () => {
    const storage = sharedStorage();
    const tabA = tab(storage, "tabA"); const tabB = tab(storage, "tabB");
    const original = tabA.begin("obligation", { amount: 100 }, "K1");
    // tab A presents Reset for the original unresolved submission
    const captured = tabA.guard.capturePending("obligation");
    expect(captured).toEqual({ scope: SCOPE, slot: "obligation", key: original.key, token: original.token });
    // tab B replaces the record with a newer unresolved submission
    storage.sync(tabB.guard); tabB.guard.reset("obligation", original.token, original.key); storage.persist(tabB.guard);
    const replacement = tabB.begin("obligation", { amount: 200 }, "K2");
    // tab A's stale reset action revalidates storage, then must refuse
    storage.sync(tabA.guard);
    expect(tabA.guard.resetIdentity(captured!)).toBe(false);
    storage.persist(tabA.guard);
    storage.sync(tabB.guard);
    expect(tabB.guard.begin("obligation", { amount: 200 }, () => "K3")).toEqual(replacement);
  });

  it("valid reset of the original unresolved submission succeeds", () => {
    const storage = sharedStorage();
    const tabA = tab(storage, "tabA");
    tabA.begin("obligation", { amount: 100 }, "K1");
    const captured = tabA.guard.capturePending("obligation");
    storage.sync(tabA.guard);
    expect(tabA.guard.resetIdentity(captured!)).toBe(true);
    storage.persist(tabA.guard);
    // a deliberate new submission may now mint a fresh key
    expect(tabA.begin("obligation", { amount: 100 }, "K2").key).toBe("K2");
  });

  it("confirmed saved record refuses identity-bound manual reset (FI-22)", async () => {
    const storage = sharedStorage(); const lock = lockQueue();
    const tabA = tab(storage, "tabA");
    const payload = { amount: 30000 };
    const a = tabA.begin("obligation", payload, "K1");
    const captured = tabA.guard.capturePending("obligation");
    const outcome = await tabA.execute("obligation", payload, a, {
      withLock: (fn) => lock("obligation", fn),
      run: async () => undefined,
      refresh: async () => { throw new Error("refresh failed"); },
    });
    expect(outcome.status).toBe("saved_pending_refresh");
    storage.sync(tabA.guard);
    expect(tabA.guard.resetIdentity(captured!)).toBe(false);
    expect(tabA.guard.isSavedPendingRefresh("obligation")).toBe(true);
    expect(tabA.guard.capturePending("obligation")).toBeNull(); // no reset offered for saved
  });

  it("foreign-scope reset identity is refused", () => {
    const storage = sharedStorage();
    const tabA = tab(storage, "tabA");
    const a = tabA.begin("obligation", { amount: 1 }, "K1");
    expect(tabA.guard.resetIdentity({ scope: "other", slot: "obligation", key: a.key, token: a.token })).toBe(false);
    expect(tabA.guard.begin("obligation", { amount: 1 }, () => "K2")).toEqual(a);
  });
});

describe("028E.5E.1 regression preservation", () => {
  it("ambiguous failure retains original retry identity, even after scope change", async () => {
    const storage = sharedStorage(); const lock = lockQueue();
    const tabA = tab(storage, "tabA");
    const payload = { amount: 700 };
    const a = tabA.begin("obligation", payload, "K1");
    let current = true; const gate = deferred();
    const first = tabA.execute("obligation", payload, a, {
      withLock: (fn) => lock("obligation", fn),
      run: async () => { await gate.promise; throw new Error("network timeout"); },
      isCurrent: () => current,
    });
    await tick(); current = false; gate.resolve();
    expect((await first).status).toBe("failed");
    const retry = tabA.begin("obligation", payload, "K-new");
    expect(retry).toEqual(a); // same key + token reused
  });

  it("refresh failure after confirmed write preserves protection (FI-22)", async () => {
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
    expect(tabA.guard.reset("obligation", a.token, a.key)).toBe(false);
    expect(() => tabA.begin("obligation", payload, "K2")).toThrow(/saved successfully/);
  });

  it("queued duplicate + token collision regressions still hold", async () => {
    const storage = sharedStorage(); const lock = lockQueue();
    const tabA = tab(storage, "tabA"); const tabB = tab(storage, "tabB");
    const payload = { amount: 10000 };
    const a = tabA.begin("settle:1", payload, "K1");
    const b = tabB.begin("settle:1", payload, "K-other");
    const gate = deferred(); let rpc = 0;
    const runA = tabA.execute("settle:1", payload, a, {
      withLock: (fn) => lock("settle:1", fn),
      run: async () => { rpc++; await gate.promise; },
      refresh: async () => { throw new Error("refresh failed"); },
    });
    await tick();
    const runB = tabB.execute("settle:1", payload, b, {
      withLock: (fn) => lock("settle:1", fn),
      run: async () => { rpc++; },
    });
    gate.resolve();
    expect((await runA).status).toBe("saved_pending_refresh");
    expect(await runB).toEqual({ status: "blocked", reason: "saved_pending_refresh" });
    expect(rpc).toBe(1);
    // token collision: independent guards mint distinct tokens
    const t1 = new FiSubmissionGuard(SCOPE, "x").begin("s", {}, () => "ka");
    const t2 = new FiSubmissionGuard(SCOPE, "y").begin("s", {}, () => "kb");
    expect(t1.token).not.toBe(t2.token);
  });
});
