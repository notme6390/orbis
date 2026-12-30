import { describe, expect, it } from "vitest";
import { accountBalance, createAccountWithOpening, createDebtWithLiability, emptyLedger, monthlyFlows, netWorth, recordDebtPayment, reverseTransaction, type LedgerState } from "../index";
import { calculateTrueBalance } from "../truebalance/index";
const WS="ws",ON="2026-12-29";
const safe=(cash:number,out:number)=>calculateTrueBalance({workspaceId:WS,snapshotMode:"local_fixture",workspaceType:"personal",asOf:ON,horizonEnd:"2027-01-28",planning:{mode:"calendar_month"},accounts:[{id:"cash",workspaceId:WS,kind:"cash",grossPaise:cash,eligible:true}],obligations:out?[{id:"o1",workspaceId:WS,classification:"personal_borrowing",protectionMode:"full",outstandingPaise:out,sourceDebtId:"debt"}]:[],reserves:[],commitments:[]}).safeToSpendPaise;
describe("028F.2 production lifecycle",()=>{
 it("15k borrow30k repay complete reverse settle, safe/NW 15k",()=>{
  let s:LedgerState=emptyLedger();s.workspaces=[{id:WS,type:"personal",name:"P",timezone:"Asia/Kolkata",archivedAt:null}];
  const c=createAccountWithOpening(s,{workspaceId:WS,name:"Cash",type:"cash",openingPaise:1500000,openingOn:ON,actorId:"u",idempotencyKey:"o"});s=c.state;
  expect(safe(1500000,0)).toBe(1500000);
  const d=createDebtWithLiability(s,{workspaceId:WS,name:"Loan",lender:"F",principalPaise:3000000,outstandingPaise:3000000,interestRateBps:0,emiPaise:0,dueDay:5,openedOn:ON,proceedsAccountId:c.account.id,proceedsPaise:3000000,actorId:"u",idempotencyKey:"d"});s=d.state;
  const chk=(cash:number,out:number)=>{expect(accountBalance(s,c.account.id)).toBe(cash);expect(s.debts[0].outstandingPaise).toBe(out);expect(netWorth(s,WS)).toBe(1500000);expect(safe(cash,out)).toBe(1500000);};
  chk(4500000,3000000);
  const pay=(total:number,key:string)=>{const r=recordDebtPayment(s,{workspaceId:WS,debtId:d.debt.id,fromAccountId:c.account.id,totalPaise:total,interestPaise:0,categoryId:null,occurredOn:ON,actorId:"u",idempotencyKey:key});s=r.state;return r;};
  pay(1000000,"p1");chk(3500000,2000000);
  const fin=pay(2000000,"p2");chk(1500000,0);
  const rev=reverseTransaction(s,{workspaceId:WS,transactionId:fin.transaction.id,actorId:"u",occurredOn:ON,idempotencyKey:"r1",reason:"test"});s=rev.state;chk(3500000,2000000);
  pay(2000000,"p3");chk(1500000,0);
  const f=monthlyFlows(s,WS,"2026-12");expect(f.incomePaise).toBe(0);expect(f.expensePaise).toBe(0);
  // replay after settlement
  const dup=recordDebtPayment(s,{workspaceId:WS,debtId:d.debt.id,fromAccountId:c.account.id,totalPaise:2000000,interestPaise:0,categoryId:null,occurredOn:ON,actorId:"u",idempotencyKey:"p3"});
  expect(dup.duplicate).toBe(true);
 });
 it("duplicate sourceDebtId specific reason",()=>{
  expect(()=>calculateTrueBalance({workspaceId:WS,snapshotMode:"local_fixture",workspaceType:"personal",asOf:ON,horizonEnd:"2027-01-28",planning:{mode:"calendar_month"},accounts:[{id:"cash",workspaceId:WS,kind:"cash",grossPaise:4500000,eligible:true}],obligations:[{id:"o1",workspaceId:WS,classification:"personal_borrowing",protectionMode:"full",outstandingPaise:3000000,sourceDebtId:"d1"},{id:"o2",workspaceId:WS,classification:"personal_borrowing",protectionMode:"full",outstandingPaise:3000000,sourceDebtId:"d1"}],reserves:[],commitments:[]})).toThrow(/Duplicate source debt/);
 });
});
