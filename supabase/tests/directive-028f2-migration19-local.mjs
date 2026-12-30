// 028F.2 dedicated migration-19 PGlite suite. Fictional only, no network.
import fs from "fs"; import path from "path"; import { fileURLToPath } from "url";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const files = fs.readdirSync(dir).sort();
const M19 = "20261229000100_directive_028f1_managed_debt_integrity.sql";
let pass=0, fail=0;
const ok=(c,l)=>{console.log(c?"PASS":"FAIL",l); c?pass++:fail++;};
async function boot(upto19=true){
  const db=new PGlite({extensions:{pgcrypto}});
  await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;
  create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
  create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid',true),'')::uuid $$;`);
  for(const f of files){ if(!upto19 && f===M19) continue;
    await db.exec(fs.readFileSync(path.join(dir,f),"utf8")); console.log("OK",f); }
  return db;
}
const OWNER="11111111-1111-1111-1111-111111111111", OUT="22222222-2222-2222-2222-222222222222";
async function fixture(db){
  await db.query(`insert into auth.users(id,email) values($1,'o@x.invalid'),($2,'x@x.invalid') on conflict do nothing`,[OWNER,OUT]);
  const as=async(uid,sql,p=[])=>{await db.query(`select set_config('test.uid',$1,false)`,[uid]);await db.exec(`set role authenticated`);try{return await db.query(sql,p);}finally{await db.exec(`reset role`);}};
  const one=async(uid,sql,p)=>(await as(uid,sql,p)).rows[0];
  const ws=(await one(OWNER,`select public.create_workspace('personal','F2','ws-f2','Asia/Kolkata') id`)).id;
  const cash=(await one(OWNER,`select public.create_account_with_opening($1,'Cash','cash','asset',1500000,'2026-12-29','cash1') id`,[ws])).id;
  const bank=(await one(OWNER,`select public.create_account_with_opening($1,'Bank','bank','asset',500000,'2026-12-29','bank1') id`,[ws])).id;
  return {as,one,ws,cash,bank};
}
const bal=async(db,acc)=>(await db.query(`select coalesce(sum(amount_paise),0)::bigint n from public.entries where account_id=$1`,[acc])).rows[0].n;
// A fresh 1-19 + behaviour
{
  const db=await boot(true); const {as,one,ws,cash,bank}=await fixture(db);
  const debt=(await one(OWNER,`select public.create_debt_with_liability($1,'Loan','Fictional',3000000,3000000,0,0,5,'debt1',$2,3000000) id`,[ws,cash])).id;
  const loan=(await db.query(`select account_id from public.debts where id=$1`,[debt])).rows[0].account_id;
  ok(Number(await bal(db,cash))===4500000,"A cash 45k after borrow");
  // transfer into/out of managed denied
  for(const [l,from,to] of [["into",cash,loan],["out of",loan,cash]]){
    try{await as(OWNER,`select public.post_transfer($1,$2,$3,1000,'2026-12-29','x',$4)`,[ws,from,to,"t-"+l]);ok(false,"A transfer "+l+" denied");}
    catch(e){ok(/linked to a debt/.test(e.message),"A transfer "+l+" denied");}
  }
  // unrelated transfer permitted
  await as(OWNER,`select public.post_transfer($1,$2,$3,100000,'2026-12-29','move','t-ok')`,[ws,bank,cash]);
  ok(Number(await bal(db,cash))===4600000,"A unrelated transfer permitted");
  // valid partial + interest, replay, changed payload
  const pay=(total,interest,key,uid=OWNER)=>one(uid,`select public.record_debt_payment($1,$2,$3,$4,$5,null,'2026-12-29',$6) id`,[ws,debt,cash,total,interest,key]);
  const p1=await pay(1100000,100000,"pay1");
  ok(Number((await db.query(`select outstanding_paise n from public.debts where id=$1`,[debt])).rows[0].n)===2000000,"A principal+interest outstanding 20k");
  const dup=await pay(1100000,100000,"pay1"); ok(dup.id===p1.id,"A duplicate replay same id");
  try{await pay(1200000,100000,"pay1");ok(false,"A changed payload denied");}catch(e){ok(/different payload/.test(e.message),"A changed payload denied");}
  // outsider denied
  try{await pay(1000,0,"pay-out",OUT);ok(false,"A outsider denied");}catch(e){ok(/not a workspace writer/.test(e.message),"A outsider denied: "+String(e.message).slice(0,60));}
  // complete, reverse, settle again
  const p2=await pay(2000000,0,"pay2");
  ok(Number((await db.query(`select outstanding_paise n from public.debts where id=$1`,[debt])).rows[0].n)===0,"A full settlement");
  await one(OWNER,`select public.reverse_transaction($1,'test','rev1','2026-12-29') id`,[p2.id]);
  ok(Number((await db.query(`select outstanding_paise n from public.debts where id=$1`,[debt])).rows[0].n)===2000000,"A reversal restores outstanding");
  try{await one(OWNER,`select public.reverse_transaction($1,'again','rev2','2026-12-29') id`,[p2.id]);ok(false,"A duplicate reversal denied");}catch(e){ok(/already reversed/.test(e.message),"A duplicate reversal denied: "+String(e.message).slice(0,60));}
  await pay(2000000,0,"pay3");
  ok(Number((await db.query(`select outstanding_paise n from public.debts where id=$1`,[debt])).rows[0].n)===0,"A settle again");
  // D re-apply migration 19
  await db.exec(fs.readFileSync(path.join(dir,M19),"utf8")); ok(true,"D migration19 reapply ok");
  await db.close();
}
// B/C upgrade with inconsistent historical debt
{
  const db=await boot(false); const {as,one,ws,cash}=await fixture(db);
  const debt=(await one(OWNER,`select public.create_debt_with_liability($1,'Loan','Fictional',3000000,3000000,0,0,5,'debt1',$2,3000000) id`,[ws,cash])).id;
  const loan=(await db.query(`select account_id from public.debts where id=$1`,[debt])).rows[0].account_id;
  const hist=(await one(OWNER,`select public.post_transfer($1,$2,$3,3000000,'2026-12-29','historical ordinary repayment','hist1') id`,[ws,cash,loan])).id;
  ok(Number(await bal(db,cash))===1500000 && Number(await bal(db,loan))===0,"C historical cash15k liability0 outstanding30k");
  await db.exec(fs.readFileSync(path.join(dir,M19),"utf8")); console.log("OK upgrade",M19);
  try{await one(OWNER,`select public.record_debt_payment($1,$2,$3,1000000,0,null,'2026-12-29','badpay') id`,[ws,debt,cash]);ok(false,"C inconsistent payment denied");}
  catch(e){ok(/reconciliation required/.test(e.message),"C inconsistent payment denied");}
  ok(Number(await bal(db,cash))===1500000,"C no partial mutation");
  // historical recovery: exact reversal of incorrect transfer
  await one(OWNER,`select public.reverse_transaction($1,'recovery','rev-hist','2026-12-29') id`,[hist]);
  ok(Number(await bal(db,cash))===4500000 && Number(await bal(db,loan))===-3000000,"C historical transfer reversal recovers consistency");
  const p=await one(OWNER,`select public.record_debt_payment($1,$2,$3,1000000,0,null,'2026-12-29','goodpay') id`,[ws,debt,cash]);
  ok(!!p.id,"C payment works after recovery");
  await db.close();
}
console.log(`RESULT pass=${pass} fail=${fail}`);
process.exit(fail?1:0);
