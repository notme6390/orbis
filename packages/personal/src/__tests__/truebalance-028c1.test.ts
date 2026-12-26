import { describe, expect, it } from "vitest";
import { calculateTrueBalance } from "../truebalance/calculate";
import type { TrueBalanceInput } from "../truebalance/types";
const R=(n:number)=>n*100;
const base=(p:Partial<TrueBalanceInput>):TrueBalanceInput=>({asOf:"2026-01-01",horizonEnd:"2026-01-31",remainingDays:10,
 accounts:[{id:"a1",kind:"cash",grossPaise:R(45000),eligible:true}],obligations:[],reserves:[],commitments:[],...p});
const emi=(p:object)=>({id:"o1",classification:"emi" as const,protectionMode:"schedule" as const,outstandingPaise:R(100000),...p});
describe("ORB-180 schedule completeness",()=>{
 it("zero overdue alone insufficient",()=>{expect(()=>calculateTrueBalance(base({obligations:[emi({overduePaise:0})]}))).toThrow(/zero overdue/);});
 it("historical paid only insufficient",()=>{expect(()=>calculateTrueBalance(base({obligations:[emi({instalments:[{id:"i1",dueOn:"2025-12-01",amountPaise:R(8700),paidPaise:R(8700)}]})]}))).toThrow(/historical/);});
 it("complete through horizon accepted",()=>{const x=calculateTrueBalance(base({obligations:[emi({scheduleCompleteness:"complete",scheduleCompleteThrough:"2026-01-31",instalments:[{id:"i1",dueOn:"2026-01-15",amountPaise:R(8700)}]})]}));expect(x.safeToSpendPaise).toBe(R(36300));});
 it("complete-through before horizon insufficient",()=>{expect(()=>calculateTrueBalance(base({obligations:[emi({scheduleCompleteness:"complete",scheduleCompleteThrough:"2026-01-15",instalments:[{id:"i1",dueOn:"2026-01-15",amountPaise:R(8700)}]})]}))).toThrow(/before horizon/);});
 it("incomplete explicit insufficient",()=>{expect(()=>calculateTrueBalance(base({obligations:[emi({scheduleCompleteness:"incomplete",overduePaise:R(100)})]}))).toThrow(/incomplete/);});
 it("verified_empty completeness protects zero",()=>{const x=calculateTrueBalance(base({obligations:[emi({scheduleCompleteness:"verified_empty",instalments:[]})]}));expect(x.safeToSpendPaise).toBe(R(45000));});
});
describe("ORB-181 trusted snapshot",()=>{
 it("trusted requires workspace attribution",()=>{expect(()=>calculateTrueBalance(base({snapshotMode:"trusted_workspace",workspaceId:"ws1"}))).toThrow(/attribution/);});
 it("trusted consistent accepted",()=>{const x=calculateTrueBalance(base({snapshotMode:"trusted_workspace",workspaceId:"ws1",workspaceType:"personal",accounts:[{id:"a1",workspaceId:"ws1",kind:"cash",grossPaise:R(45000),eligible:true}]}));expect(x.safeToSpendPaise).toBe(R(45000));});
 it("trusted business workspace rejected",()=>{expect(()=>calculateTrueBalance(base({snapshotMode:"trusted_workspace",workspaceId:"ws1",workspaceType:"business",accounts:[{id:"a1",workspaceId:"ws1",kind:"cash",grossPaise:R(1),eligible:true}]}))).toThrow(/personal/);});
 it("trusted cross-workspace obligation rejected",()=>{expect(()=>calculateTrueBalance(base({snapshotMode:"trusted_workspace",workspaceId:"ws1",accounts:[{id:"a1",workspaceId:"ws1",kind:"cash",grossPaise:R(45000),eligible:true}],obligations:[{id:"o1",workspaceId:"ws2",classification:"personal_borrowing",outstandingPaise:R(100)}]}))).toThrow(/another workspace/);});
 it("local fixture adapter still works without workspace",()=>{expect(calculateTrueBalance(base({snapshotMode:"local_fixture"})).safeToSpendPaise).toBe(R(45000));});
});
describe("ORB-182 statement warnings",()=>{
 it("legacy inferred statement mode warns on missing due date",()=>{const x=calculateTrueBalance(base({obligations:[{id:"o1",outstandingPaise:R(30000),statementDuePaise:R(12000)}]}));expect(x.warnings.map(w=>w.code)).toContain("STATEMENT_DUE_DATE_MISSING");});
 it("due date present: no warning",()=>{const x=calculateTrueBalance(base({obligations:[{id:"o1",classification:"credit_card_statement",outstandingPaise:R(30000),statementDuePaise:R(12000),statementDueOn:"2026-01-20"}]}));expect(x.warnings.map(w=>w.code)).not.toContain("STATEMENT_DUE_DATE_MISSING");});
});
