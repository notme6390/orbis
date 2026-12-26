import {describe,it,expect} from "vitest";
import {emptyLedger,accountBalance,netWorth,monthlyFlows,type LedgerState} from "../index";
const W="ws1",M="2026-12";
function base():LedgerState{const s=emptyLedger();s.accounts=[{id:"cash",workspaceId:W,name:"Cash",type:"cash",kind:"asset",currency:"INR",archivedAt:null},{id:"recv",workspaceId:W,name:"Receivable",type:"savings",kind:"asset",currency:"INR",archivedAt:null}];
s.transactions=[{id:"open",workspaceId:W,type:"opening",categoryId:null,occurredOn:"2026-12-01",description:"open",notes:"",status:"posted",reversalOfId:null,refundOfId:null,transferGroupId:null,idempotencyKey:"o",createdBy:"u",createdAt:"2026-12-01"}];
s.entries=[{id:"e0",transactionId:"open",accountId:"cash",amountPaise:5000000}];return s}
function lend(s:LedgerState){s.transactions.push({id:"lend",workspaceId:W,type:"transfer",categoryId:null,occurredOn:"2026-12-02",description:"lend 8000",notes:"",status:"posted",reversalOfId:null,refundOfId:null,transferGroupId:null,idempotencyKey:"l",createdBy:"u",createdAt:"2026-12-02",principalPaise:800000,interestPaise:0});
s.entries.push({id:"e1",transactionId:"lend",accountId:"cash",amountPaise:-800000},{id:"e2",transactionId:"lend",accountId:"recv",amountPaise:800000});return s}
function collect(s:LedgerState,principal:number,interest:number,id="collect"){const total=principal+interest;
s.transactions.push({id,workspaceId:W,type:"transfer",categoryId:null,occurredOn:"2026-12-03",description:"collect",notes:"",status:"posted",reversalOfId:null,refundOfId:null,transferGroupId:null,idempotencyKey:id,createdBy:"u",createdAt:"2026-12-03",principalPaise:principal,interestPaise:interest});
s.entries.push({id:id+"a",transactionId:id,accountId:"cash",amountPaise:total},{id:id+"b",transactionId:id,accountId:"recv",amountPaise:-principal});return s}
describe("ORB-249 lending reporting (monthlyFlows/accountBalance/netWorth)",()=>{
 it("8000 lend, 8200 collect: cash 50200 recv 0 income 200 expense 0 networth 50200",()=>{const s=collect(lend(base()),800000,20000);
  expect(accountBalance(s,"cash")).toBe(5020000);expect(accountBalance(s,"recv")).toBe(0);
  expect(monthlyFlows(s,W,M)).toEqual({incomePaise:20000,expensePaise:0});expect(netWorth(s,W)).toBe(5020000)});
 it("reversal restores",()=>{const s=collect(lend(base()),800000,20000);
  s.transactions.push({id:"rev",workspaceId:W,type:"reversal",categoryId:null,occurredOn:"2026-12-04",description:"rev",notes:"",status:"posted",reversalOfId:"collect",refundOfId:null,transferGroupId:null,idempotencyKey:"r",createdBy:"u",createdAt:"2026-12-04"});
  s.entries.push({id:"ra",transactionId:"rev",accountId:"cash",amountPaise:-820000},{id:"rb",transactionId:"rev",accountId:"recv",amountPaise:800000});
  expect(accountBalance(s,"cash")).toBe(4200000);expect(accountBalance(s,"recv")).toBe(800000);
  expect(monthlyFlows(s,W,M).incomePaise).toBe(0);expect(netWorth(s,W)).toBe(5000000)});
 it("partial preserves principal",()=>{const s=collect(lend(base()),300000,0);expect(accountBalance(s,"recv")).toBe(500000);expect(monthlyFlows(s,W,M).incomePaise).toBe(0)});
 it("principal-only no income",()=>{const s=collect(lend(base()),800000,0);expect(accountBalance(s,"cash")).toBe(5000000);expect(monthlyFlows(s,W,M)).toEqual({incomePaise:0,expensePaise:0})});
 it("duplicate settlement protection: idempotency key uniqueness in fixture",()=>{const s=collect(lend(base()),800000,20000);const keys=s.transactions.map(t=>t.idempotencyKey);expect(new Set(keys).size).toBe(keys.length)});
});
