import { describe, expect, it } from "vitest";
import { accountBalance, createAccountWithOpening, createDebtWithLiability, emptyLedger, netWorth, recordDebtPayment, type LedgerState } from "../index";
import { calculateTrueBalance } from "../truebalance/index";
const WS="ws", ON="2026-12-29";
function setup(){let s:LedgerState=emptyLedger();s.workspaces=[{id:WS,type:"personal",name:"P",timezone:"Asia/Kolkata",archivedAt:null}];
const cash=createAccountWithOpening(s,{workspaceId:WS,name:"Cash",type:"cash",openingPaise:1500000,openingOn:ON,actorId:"u",idempotencyKey:"open"});s=cash.state;
const bank=createAccountWithOpening(s,{workspaceId:WS,name:"Bank",type:"bank",openingPaise:500000,openingOn:ON,actorId:"u",idempotencyKey:"open-bank"});s=bank.state;
const d=createDebtWithLiability(s,{workspaceId:WS,name:"Loan",lender:"Fictional",principalPaise:3000000,outstandingPaise:3000000,interestRateBps:0,emiPaise:0,dueDay:5,openedOn:ON,proceedsAccountId:cash.account.id,proceedsPaise:3000000,actorId:"u",idempotencyKey:"debt"});
return{s:d.state,cashId:cash.account.id,bankId:bank.account.id,debt:d.debt};}
const pay=(s:LedgerState,debtId:string,from:string,total:number,interest:number,key:string)=>recordDebtPayment(s,{workspaceId:WS,debtId,fromAccountId:from,totalPaise:total,interestPaise:interest,categoryId:null,occurredOn:ON,actorId:"u",idempotencyKey:key});
const base={workspaceId:WS,snapshotMode:"local_fixture" as const,workspaceType:"personal" as const,asOf:ON,horizonEnd:"2027-01-28",planning:{mode:"calendar_month" as const}};
const cashAcc=(p:number)=>[{id:"cash",workspaceId:WS,kind:"cash" as const,grossPaise:p,eligible:true}];
const ob=(id:string,p:number,sourceDebtId?:string)=>({id,workspaceId:WS,classification:"personal_borrowing" as const,protectionMode:"full" as const,outstandingPaise:p,sourceDebtId});

describe("028F.1 FI-38 inconsistent debt protection",()=>{
 it("rejects new payment when outstanding 30k liability 0, no mutation",()=>{
  const{s,cashId,debt}=setup();
  // Historical pre-guard ordinary repayment 30k: cash 45k->15k, liability 0,
  // outstanding still 30k. Constructed as historical entries only.
  const broken:LedgerState={...s,
    transactions:[...s.transactions,{id:"hist-tx",workspaceId:WS,type:"transfer",categoryId:null,occurredOn:ON,description:"Historical ordinary repayment",notes:"",status:"posted",reversalOfId:null,refundOfId:null,transferGroupId:null,idempotencyKey:"hist",createdBy:"u",createdAt:ON} as never],
    entries:[...s.entries,{id:"hist-e1",transactionId:"hist-tx",accountId:cashId,amountPaise:-3000000},{id:"hist-e2",transactionId:"hist-tx",accountId:debt.accountId!,amountPaise:3000000}]};
  expect(accountBalance(broken,cashId)).toBe(1500000);
  expect(accountBalance(broken,debt.accountId!)).toBe(0);
  const txBefore=broken.transactions.length, enBefore=broken.entries.length, auditBefore=(broken.audit??[]).length, idemBefore=JSON.stringify(broken.idempotencyRecords??[]);
  expect(()=>pay(broken,debt.id,cashId,1000000,0,"bad")).toThrow(/Reconciliation required/);
  expect(accountBalance(broken,cashId)).toBe(1500000);
  expect(broken.transactions.length).toBe(txBefore);
  expect(broken.entries.length).toBe(enBefore);
  expect((broken.audit??[]).length).toBe(auditBefore);
  expect(JSON.stringify(broken.idempotencyRecords??[])).toBe(idemBefore);
  expect(broken.debts[0].outstandingPaise).toBe(3000000);
 });
 it("payment source selection: bank source debited, cash untouched; idempotent replay",()=>{
  const{s,cashId,bankId,debt}=setup();
  const p=pay(s,debt.id,bankId,500000,0,"src");
  expect(accountBalance(p.state,bankId)).toBe(0);
  expect(accountBalance(p.state,cashId)).toBe(4500000);
  const dup=pay(p.state,debt.id,bankId,500000,0,"src");
  expect(dup.duplicate).toBe(true); expect(accountBalance(dup.state,bankId)).toBe(0);
  expect(netWorth(p.state,WS)).toBe(2000000);
 });
});
describe("028F.1 FI-36 duplicate protection (production engine)",()=>{
 it("legacy/FI single fully protected 30k: 45k-30k=15k safe",()=>{
  expect(calculateTrueBalance({...base,accounts:cashAcc(4500000),obligations:[ob("o1",3000000,"debt1")],reserves:[],commitments:[]}).safeToSpendPaise).toBe(1500000);
 });
 it("explicitly linked duplicate sourceDebtId rejected, never double deducted",()=>{
  expect(()=>calculateTrueBalance({...base,accounts:cashAcc(4500000),obligations:[ob("o1",3000000,"debt1"),ob("o2",3000000,"debt1")],reserves:[],commitments:[]})).toThrow();
 });
 it("two independent equal obligations both protected (no auto-merge)",()=>{
  expect(calculateTrueBalance({...base,accounts:cashAcc(7500000),obligations:[ob("o1",3000000),ob("o2",3000000)],reserves:[],commitments:[]}).safeToSpendPaise).toBe(1500000);
 });
 it("fully/partially reserved borrowing no double deduction",()=>{
  const full=calculateTrueBalance({...base,accounts:cashAcc(4500000),obligations:[ob("o1",3000000)],reserves:[{id:"r1",workspaceId:WS,amountPaise:3000000,status:"active",obligationId:"o1",purpose:"obligation"}],commitments:[]});
  expect(full.safeToSpendPaise).toBe(1500000);
  const part=calculateTrueBalance({...base,accounts:cashAcc(4500000),obligations:[ob("o1",3000000)],reserves:[{id:"r1",workspaceId:WS,amountPaise:1000000,status:"active",obligationId:"o1",purpose:"obligation"}],commitments:[]});
  expect(part.safeToSpendPaise).toBe(1500000);
 });
 it("partial/full/reversal/settle invariance",()=>{
  for(const[cash,out]of[[4500000,3000000],[3500000,2000000],[1500000,0],[3500000,2000000],[1500000,0]] as const){
   const obs=out?[ob("o1",out)]:[];
   expect(calculateTrueBalance({...base,accounts:cashAcc(cash),obligations:obs,reserves:[],commitments:[]}).safeToSpendPaise).toBe(1500000);
  }
 });
});
