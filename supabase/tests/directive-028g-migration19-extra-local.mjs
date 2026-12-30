
// 028G strengthened negatives (PGlite, fictional)
import fs from "fs"; import path from "path"; import {fileURLToPath} from "url";
import {PGlite} from "@electric-sql/pglite"; import {pgcrypto} from "@electric-sql/pglite/contrib/pgcrypto";
const dir=path.join(path.dirname(fileURLToPath(import.meta.url)),"..","migrations");
const db=new PGlite({extensions:{pgcrypto}}); let pass=0,fail=0; const ok=(c,l)=>{console.log(c?"PASS":"FAIL",l);c?pass++:fail++};
await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid',true),'')::uuid $$;`);
for(const f of fs.readdirSync(dir).sort()) await db.exec(fs.readFileSync(path.join(dir,f),"utf8"));
const O="11111111-1111-1111-1111-111111111111",X="22222222-2222-2222-2222-222222222222";
await db.query(`insert into auth.users values($1,'o@x.invalid'),($2,'x@x.invalid')`,[O,X]);
const as=async(u,s,p=[])=>{await db.query(`select set_config('test.uid',$1,false)`,[u]);await db.exec(`set role authenticated`);try{return await db.query(s,p)}finally{await db.exec(`reset role`)}};
const one=async(u,s,p)=>(await as(u,s,p)).rows[0];
const ws=(await one(O,`select public.create_workspace('personal','G','ws-g','Asia/Kolkata') id`)).id;
const cash=(await one(O,`select public.create_account_with_opening($1,'Cash','cash','asset',1500000,'2026-12-29','c1') id`,[ws])).id;
const debt=(await one(O,`select public.create_debt_with_liability($1,'Loan','Fict',3000000,3000000,0,0,5,'d1',$2,3000000) id`,[ws,cash])).id;
const loan=(await db.query(`select account_id from public.debts where id=$1`,[debt])).rows[0].account_id;
const deny=async(l,fn,re)=>{try{await fn();ok(false,l)}catch(e){ok(re.test(e.message),l+" ["+String(e.message).slice(0,70)+"]")}};
const cat=(await db.query(`insert into public.categories(workspace_id,name,kind) values($1,'Interest','expense') returning id`,[ws])).rows[0].id;
await deny("generic expense on managed denied by debt guard (valid category)",()=>one(O,`select public.post_transaction($1,'expense',$2,$3,1000,'2026-12-29','x','g1') id`,[ws,loan,cat]),/This account is linked to a debt\. Use Record Payment/);
await deny("anonymous/no-uid payment denied",()=>one("",`select public.record_debt_payment($1,$2,$3,1000,0,null,'2026-12-29','anon1') id`,[ws,debt,cash]),/not a workspace writer/);
await deny("cross-workspace payment account denied",async()=>{const ws2=(await one(X,`select public.create_workspace('personal','X','ws-x','Asia/Kolkata') id`)).id;const c2=(await one(X,`select public.create_account_with_opening($1,'C','cash','asset',100000,'2026-12-29','cx') id`,[ws2])).id;await one(O,`select public.record_debt_payment($1,$2,$3,1000,0,null,'2026-12-29','xw1') id`,[ws,debt,c2])},/active asset account/);
await deny("invalid category denied",()=>one(O,`select public.record_debt_payment($1,$2,$3,2000,1000,'99999999-9999-9999-9999-999999999999','2026-12-29','cat1') id`,[ws,debt,cash]),/interest category/);
const before=(await db.query(`select (select count(*) from public.transactions) t,(select count(*) from public.entries) e,(select count(*) from public.audit_records) a`)).rows[0];
await deny("overpayment denied atomically",()=>one(O,`select public.record_debt_payment($1,$2,$3,4000000,0,null,'2026-12-29','over1') id`,[ws,debt,cash]),/exceeds outstanding/);
const after=(await db.query(`select (select count(*) from public.transactions) t,(select count(*) from public.entries) e,(select count(*) from public.audit_records) a`)).rows[0];
ok(JSON.stringify(before)===JSON.stringify(after),"rejected payment: tx/entries/audit unchanged");
const grants=(await db.query(`select proname,prosecdef,proconfig from pg_proc where proname in ('record_debt_payment','guard_managed_debt_entry') order by 1`)).rows;
console.log("FUNCTIONS",JSON.stringify(grants)); ok(grants.length===2&&grants.every(g=>g.prosecdef),"security definer preserved");
console.log(`RESULT pass=${pass} fail=${fail}`); process.exit(fail?1:0);
