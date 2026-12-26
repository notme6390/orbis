// Directive 028C.2A: trusted snapshot completeness + statement parity.
import fs from "fs"; import path from "path"; import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { calculateTrueBalance } from "../truebalance/calculate";
import type { TrueBalanceInput } from "../truebalance/types";
const R = (n: number) => n * 100;
const migDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../supabase/migrations");
const migrations = fs.readdirSync(migDir).sort();
const base = (p: Partial<TrueBalanceInput>): TrueBalanceInput => ({
  asOf: "2026-01-21", horizonEnd: "2026-02-21", remainingDays: 31,
  accounts: [{ id: "a1", kind: "cash", grossPaise: R(45000), eligible: true }],
  obligations: [], reserves: [], commitments: [], ...p });
const trusted = (p: Partial<TrueBalanceInput>) => base({ snapshotMode: "trusted_workspace",
  workspaceId: "ws1", workspaceType: "personal",
  accounts: [{ id: "a1", workspaceId: "ws1", kind: "cash", grossPaise: R(45000), eligible: true }], ...p });
const emi = (p: object) => ({ id: "o1", workspaceId: "ws1", classification: "emi" as const,
  protectionMode: "schedule" as const, outstandingPaise: R(30000), ...p });
const code = (fn: () => unknown) => { try { fn(); return ""; } catch (e: any) { return e.code as string; } };

describe("028C.2A Task A trusted schedule completeness", () => {
  it("mandatory: 45k cash, 30k EMI, one upcoming 100 instalment, no completeness -> unavailable", () => {
    expect(code(() => calculateTrueBalance(trusted({ obligations: [emi({
      instalments: [{ id: "i1", dueOn: "2026-02-01", amountPaise: R(100) }] })] }))))
      .toBe("INSUFFICIENT_INFORMATION");
  });
  it("complete through horizon accepted; complete-through before horizon unavailable", () => {
    const ok = calculateTrueBalance(trusted({ obligations: [emi({
      scheduleCompleteness: "complete", scheduleCompleteThrough: "2026-02-21",
      instalments: [{ id: "i1", dueOn: "2026-02-01", amountPaise: R(100) }] })] }));
    expect(ok.safeToSpendPaise).toBe(R(44900));
    expect(code(() => calculateTrueBalance(trusted({ obligations: [emi({
      scheduleCompleteness: "complete", scheduleCompleteThrough: "2026-02-20",
      instalments: [{ id: "i1", dueOn: "2026-02-01", amountPaise: R(100) }] })] }))))
      .toBe("INSUFFICIENT_INFORMATION");
  });
  it("verified-empty and explicit partial preserved in trusted mode", () => {
    expect(calculateTrueBalance(trusted({ obligations: [emi({
      scheduleCompleteness: "verified_empty", scheduleStatus: "verified_empty" })] })).safeToSpendPaise).toBe(R(45000));
    expect(calculateTrueBalance(trusted({ obligations: [{ ...emi({}), protectionMode: "explicit_partial" as const,
      protectedPaise: R(5000) }] })).safeToSpendPaise).toBe(R(40000));
  });
  it("standalone compatibility: same instalment without completeness still calculates", () => {
    expect(calculateTrueBalance(base({ obligations: [emi({
      instalments: [{ id: "i1", dueOn: "2026-02-01", amountPaise: R(100) }] })] })).safeToSpendPaise).toBe(R(44900));
  });
});

describe("028C.2A Task B statement parity (engine)", () => {
  const card = (p: object) => ({ id: "c1", classification: "credit_card_statement" as const,
    protectionMode: "statement" as const, outstandingPaise: R(20000), statementDuePaise: R(10000), ...p });
  it("due before / on / after horizon, overdue, missing date", () => {
    expect(calculateTrueBalance(base({ obligations: [card({ statementDueOn: "2026-02-01" })] })).protectedObligationsPaise).toBe(R(10000));
    expect(calculateTrueBalance(base({ obligations: [card({ statementDueOn: "2026-02-21" })] })).protectedObligationsPaise).toBe(R(10000));
    expect(calculateTrueBalance(base({ obligations: [card({ statementDueOn: "2026-03-01" })] })).protectedObligationsPaise).toBe(0);
    expect(calculateTrueBalance(base({ obligations: [card({ statementDueOn: "2026-03-01", overduePaise: R(2000) })] })).protectedObligationsPaise).toBe(R(2000));
    const missing = calculateTrueBalance(base({ obligations: [card({})] }));
    expect(missing.protectedObligationsPaise).toBe(R(10000));
    expect(missing.warnings.some((w) => w.code === "STATEMENT_DUE_DATE_MISSING")).toBe(true);
  });
  it("reserve overlap: linked reserve larger than after-horizon statement still deducts once via max", () => {
    const x = calculateTrueBalance(base({ obligations: [card({ statementDueOn: "2026-03-01" })],
      reserves: [{ id: "r1", amountPaise: R(4000), status: "active", obligationId: "c1" }] }));
    expect(x.protectedObligationsPaise).toBe(R(4000));
    expect(x.independentReservesPaise).toBe(0);
  });
});

describe("028C.2A Task B/E SQL statement coverage + fresh install", () => {
  it("fresh 1-18: SQL coverage capacity matches horizon rule; after-horizon statement cannot fund earlier commitment", async () => {
    const db = new PGlite({ extensions: { pgcrypto } });
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create schema auth; create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
      create or replace function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('test.uid',true),'')::uuid $$;`);
    for (const f of migrations.slice(0, 18)) await db.exec(fs.readFileSync(path.join(migDir, f), "utf8"));
    const owner = "11111111-1111-1111-1111-111111111111";
    await db.query(`insert into auth.users(id,email) values($1,'o@example.com')`, [owner]);
    const as = async (sql: string, p: unknown[] = []) => {
      await db.query(`select set_config('test.uid',$1,false)`, [owner]);
      await db.exec(`set role authenticated`);
      try { return (await db.query(sql, p)).rows as Record<string, any>[]; }
      finally { await db.exec(`reset role`); } };
    const one = async (sql: string, p: unknown[] = []) => (await as(sql, p))[0];
    const su = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows as Record<string, any>[];
    const ws = (await one(`select public.create_workspace('personal','Me','ws-c2a','Asia/Kolkata') id`)).id;
    const cash = (await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Cash','cash','asset') returning id`, [ws]))[0].id;
    const ob = (await one(`select public.fi_create_obligation($1,'payable',$2,null,$3,true,'2026-01-02','card-c2a','credit_card_statement',null) id`,
      [ws, R(20000), cash])).id;
    // statement 10k due 2027-03-01 (after Feb-2027 commitment horizon; future vs current_date)
    await one(`select public.fi_set_protection($1,$2,'statement',null,$3,'2027-03-01')`, [ws, ob, R(10000)]);
    const cap = async (h: string | null) => Number((await su(
      `select public.fi_effective_protected_paise($1,$2::date) v`, [ob, h]))[0].v);
    expect(await cap("2027-02-21")).toBe(0);          // due after horizon
    expect(await cap("2027-03-01")).toBe(R(10000));   // due exactly on horizon
    expect(await cap("2027-03-02")).toBe(R(10000));   // due before horizon
    expect(await cap(null)).toBe(R(10000));           // no horizon: full statement
    const commit = (await one(`select public.fi_record_commitment($1,'feb27','Feb',$2,'2027-02-01') id`, [ws, R(5000)])).id;
    let err = ""; try { await one(`select public.fi_allocate_coverage($1,$2,$3,null,$4) id`, [ws, commit, ob, R(1)]); }
    catch (e: any) { err = String(e.message); }
    expect(err).toMatch(/capacity|exceed/i);
    // missing due date: full statement protected (engine policy parity)
    await one(`select public.fi_set_protection($1,$2,'statement',null,$3,null)`, [ws, ob, R(10000)]);
    expect(await cap("2027-02-21")).toBe(R(10000));
    await db.close();
  }, 120000);
});
