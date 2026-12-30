import { describe, expect, it } from "vitest";
import { calculateFromSnapshot, tryCalculateFromSnapshot } from "../truebalance/snapshot";
import { calculateTrueBalance } from "../truebalance/calculate";
import { FiRefreshCoordinator } from "../index";

const WS = "ws-1";
// Migration-18 shaped snapshot: NO planning, NO remainingDays (FI-27 root cause).
const snap = (over: Record<string, unknown> = {}) => ({
  snapshotMode: "trusted_workspace", workspaceId: WS, workspaceType: "personal",
  asOf: "2026-12-28", horizonEnd: "2027-01-27",
  reconciliation: { status: "ok", mismatches: [] },
  accounts: [{ id: "cash", workspaceId: WS, kind: "cash", grossPaise: 4_500_000, restrictedPaise: 0, eligible: true }],
  obligations: [{ id: "ob1", workspaceId: WS, classification: "personal_borrowing", protectionMode: "full",
    outstandingPaise: 3_000_000, interestPayablePaise: 0, feesPayablePaise: null,
    protectedPaise: null, overduePaise: 0, instalments: [], statementDuePaise: null,
    statementDueOn: null, scheduleCompleteness: "incomplete", scheduleCompleteThrough: null }],
  reserves: [], commitments: [], ...over,
});
const planning = { planning: { mode: "calendar_month" as const } };

describe("FI-27 connected planning", () => {
  it("₹45,000 − ₹30,000 = ₹15,000 connected Safe-to-Spend + daily allowance", () => {
    const { result } = calculateFromSnapshot(snap(), planning);
    expect(result.safeToSpendPaise).toBe(1_500_000);
    expect(result.remainingDays).toBe(4); // 28,29,30,31 Dec inclusive
    expect(result.dailyAllowancePaise).toBe(375_000);
  });
  it("without planning context still unavailable, never optimistic", () => {
    const c = tryCalculateFromSnapshot(snap());
    expect(c.status).toBe("unavailable");
    if (c.status === "unavailable") expect(c.code).toBe("INSUFFICIENT_INFORMATION");
  });
  it("demo/connected parity for equivalent inputs", () => {
    const demo = calculateTrueBalance({ workspaceId: WS, snapshotMode: "local_fixture", workspaceType: "personal",
      asOf: "2026-12-28", horizonEnd: "2027-01-27",
      accounts: [{ id: "cash", workspaceId: WS, kind: "cash", grossPaise: 4_500_000, eligible: true }],
      obligations: [{ id: "ob1", workspaceId: WS, classification: "personal_borrowing", protectionMode: "full", outstandingPaise: 3_000_000 }],
      reserves: [], commitments: [], planning: { mode: "calendar_month" } });
    const conn = calculateFromSnapshot(snap(), planning).result;
    expect(conn.safeToSpendPaise).toBe(demo.safeToSpendPaise);
    expect(conn.dailyAllowancePaise).toBe(demo.dailyAllowancePaise);
    expect(conn.remainingDays).toBe(demo.remainingDays);
  });
  it("month-end and leap-year planning", () => {
    expect(calculateFromSnapshot(snap({ asOf: "2026-12-31" }), planning).result.remainingDays).toBe(1);
    expect(calculateFromSnapshot(snap({ asOf: "2028-02-28", horizonEnd: "2028-03-29" }), planning).result.remainingDays).toBe(2);
    expect(calculateFromSnapshot(snap({ asOf: "2026-02-28", horizonEnd: "2026-03-30" }), planning).result.remainingDays).toBe(1);
  });
  it("snapshot planning is never overridden by caller context", () => {
    const s = snap({ remainingDays: 10 });
    // caller calendar_month would derive 4; snapshot remainingDays + planning
    // disagreement must surface, not silently replace authoritative value
    expect(() => calculateFromSnapshot(s, planning)).toThrow(/disagrees/);
    expect(calculateFromSnapshot(s).result.remainingDays).toBe(10);
  });
  it("zero and negative Safe-to-Spend preserved", () => {
    const zero = snap(); (zero.accounts[0] as any).grossPaise = 3_000_000;
    expect(calculateFromSnapshot(zero, planning).result.safeToSpendPaise).toBe(0);
    const neg = snap(); (neg.accounts[0] as any).grossPaise = 1_000_000;
    const r = calculateFromSnapshot(neg, planning).result;
    expect(r.safeToSpendPaise).toBe(-2_000_000); expect(r.shortfallPaise).toBe(2_000_000);
    expect(r.dailyAllowancePaise).toBe(0);
  });
  it("overlapping reserve deducted once; daily rounding floors", () => {
    const s = snap({ reserves: [{ id: "r1", workspaceId: WS, amountPaise: 500_000, status: "active", purpose: "emergency", obligationId: "ob1", restrictedOverlapPaise: 0 }],
      commitments: [] });
    const r = calculateFromSnapshot(s, planning).result;
    // max(protected 30k, linked reserve 5k)=30k, reserve not deducted twice
    expect(r.safeToSpendPaise).toBe(1_500_000);
    const odd = snap(); (odd.accounts[0] as any).grossPaise = 4_500_001;
    const r2 = calculateFromSnapshot(odd, planning).result;
    expect(r2.dailyAllowancePaise).toBe(Math.floor(1_500_001 / 4));
  });
});

describe("FI-28 refresh coordinator", () => {
  const deferred = () => { let res!: () => void; let rej!: (e: unknown) => void;
    const p = new Promise<void>((a, b) => { res = a; rej = b; }); return { p, res, rej }; };
  it("request during in-flight queues exactly one trailing refresh (post-write read)", async () => {
    const c = new FiRefreshCoordinator(); const d1 = deferred(); const order: string[] = [];
    const first = c.request(async () => { order.push("first-start"); await d1.p; order.push("first-end"); });
    let writeCommitted = false;
    const second = c.request(async () => { order.push(writeCommitted ? "trailing-after-write" : "trailing-stale"); });
    const third = c.request(async () => { order.push("third-should-not-run"); });
    writeCommitted = true; d1.res();
    await Promise.all([first, second, third]);
    // latest queued task runs once; all queued callers settle with it
    expect(order).toEqual(["first-start", "first-end", "third-should-not-run"]);
  });
  it("trailing refresh failure rejects queued callers, coordinator reusable", async () => {
    const c = new FiRefreshCoordinator(); const d1 = deferred();
    const first = c.request(() => d1.p);
    const second = c.request(async () => { throw new Error("refresh failed"); });
    d1.res(); await first;
    await expect(second).rejects.toThrow("refresh failed");
    await c.request(async () => undefined); // reusable after failure
  });
  it("invalidate drops queued work (workspace/session change)", async () => {
    const c = new FiRefreshCoordinator(); const d1 = deferred();
    const first = c.request(() => d1.p);
    const second = c.request(async () => undefined);
    c.invalidate();
    await expect(second).rejects.toThrow(/stale/);
    d1.res(); await first;
  });
  it("sequential requests each run", async () => {
    const c = new FiRefreshCoordinator(); let n = 0;
    await c.request(async () => { n++; }); await c.request(async () => { n++; });
    expect(n).toBe(2);
  });
});
