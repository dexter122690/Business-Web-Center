const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {setupPO,ids}=require('./helpers/po-connected-db.cjs');

test('transfer references: real database distinguishes separate handovers and preserves retry/authorization guards',{skip:!process.env.BWC_PGLITE_PATH},async t=>{
 const {db,q,scalar,read}=await setupPO();
 const call=(input,id=crypto.randomUUID())=>scalar('select bwc_funds_mutate($1,$2,$3,$4)',[ids.branch,id,'transfer',JSON.stringify(input)]);
 const fingerprint=async()=>{const out={};for(const table of ['bwc_fund_requests','bwc_fund_entries','bwc_fund_accounts','bwc_fund_workspaces','cash_transactions','expenses','invoices'])out[table]=await q(`select to_jsonb(x) as data from ${table} x order by to_jsonb(x)::text`);return out};
 try{
  await db.exec(`alter table business_memberships add column role text default 'staff';create table profiles(id uuid,full_name text,email text);
   insert into business_memberships(business_id,user_id,status,permissions,role) values('${ids.business}','${ids.user}','active','{}','owner');
   create or replace function can_manage_expense_branch(uuid,uuid) returns boolean language sql stable as $$select is_business_owner($1) or (auth.uid()='${ids.staff}'::uuid and $2='${ids.branch}'::uuid)$$;
   create or replace function can_view_invoice_branch(uuid,uuid) returns boolean language sql stable as $$select can_manage_invoice_branch($1,$2)$$;`);
  for(const file of ['104_purchase_order_cash_categories.sql','106_cash_funds.sql','107_cash_fund_connections.sql','109_cash_fund_retry_safe_receipts.sql','110_late_invoice_owner_review.sql','111_invoice_payment_receivers.sql','112_cash_movement_history.sql'])await db.exec(read(file));
  await db.query('insert into bwc_fund_workspaces(branch_id,business_id,active) values($1,$2,true)',[ids.branch,ids.business]);
  const accounts={};for(const [kind,name,amount] of [['cih','CIH',0],['bank','CIB',10000],['person','Dexter',0],['petty','Petty Cash',0]])accounts[kind]=await scalar("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date) values($1,$2,$3,$4,'2026-12-04') returning id",[ids.branch,kind,name,amount]);
  await db.query("insert into cash_transactions(business_id,branch_id,cash_account,direction,amount,transaction_date,created_by) values($1,$2,'CIB','In',100000,'2026-12-03',$3)",[ids.business,ids.branch,ids.user]);
  const base={from:accounts.cih,to:accounts.bank,amount:'7100',date:'2026-12-04',reference:'REMMITED TO SIR DEXTER',confirmed:true};
  const original=await call(base),next={...base,to:accounts.person,amount:'23000',date:'2026-12-07'};
  await t.test('reproduce old bug: another date, amount and receiver are rejected by note alone',async()=>{await assert.rejects(call(next),/This transfer reference is already recorded/)});
  const before=await fingerprint(),acl=await q("select proacl::text from pg_proc where oid='bwc_funds_mutate(uuid,uuid,text,jsonb)'::regprocedure");
  await db.exec(read('114_cash_transfer_reference_scope.sql'));
  await t.test('installation and retry do not change existing records or function permissions',async()=>{
   assert.deepEqual(await fingerprint(),before);assert.deepEqual(await q("select proacl::text from pg_proc where oid='bwc_funds_mutate(uuid,uuid,text,jsonb)'::regprocedure"),acl);
   await db.exec(read('114_cash_transfer_reference_scope.sql'));assert.deepEqual(await fingerprint(),before);
  });
  let request=crypto.randomUUID(),result;
  await t.test('Dec 7 handover using the old note posts equal 23000 entries exactly once',async()=>{
   const cashBefore=Number(await scalar('select bwc_fund_balance($1)',[accounts.cih]));result=await call(next,request);
   assert.deepEqual(await call(next,request),result);assert.equal(Number(await scalar('select bwc_fund_balance($1)',[accounts.cih])),cashBefore-23000);
   assert.equal(Number(await scalar('select bwc_fund_balance($1)',[accounts.person])),23000);
   const pair=await q('select amount,entry_date::text,account_id from bwc_fund_entries where request_id=$1 order by amount',[request]);
   assert.equal(pair.length,2);assert.deepEqual(pair.map(x=>Number(x.amount)),[-23000,23000]);assert.equal(pair[0].entry_date,'2026-12-07');
   assert.equal(pair[0].account_id,accounts.cih);assert.equal(pair[1].account_id,accounts.person);
  });
  await t.test('fresh requests with same actual transfer, normalized amount/reference, cannot post again',async()=>{
   const before=await fingerprint();await assert.rejects(call(next),/same date, source, destination, amount and reference/);
   await assert.rejects(call({...next,amount:23000.00,reference:'  remmited to sir dexter  '}),/already recorded/);assert.deepEqual(await fingerprint(),before);
   await assert.rejects(call({...next,amount:23001},request),/different inputs/);
  });
  await t.test('same note is allowed when actual date, amount, source or destination differs',async()=>{
   const marker={...base,date:'2026-12-07',amount:1,reference:'Daily handover'};
   for(const change of [{},{date:'2026-12-08'},{amount:2},{from:accounts.person},{to:accounts.petty}])await call({...marker,...change});
  });
  await t.test('simultaneous fresh submissions keep only one transfer pair',async()=>{
   const input={...next,amount:3,reference:'Concurrent test'},out=await Promise.allSettled([call(input),call(input)]);
   assert.equal(out.filter(x=>x.status==='fulfilled').length,1);assert.equal(out.filter(x=>x.status==='rejected').length,1);
   assert.equal(Number(await scalar("select count(*) from bwc_fund_entries where reference='Concurrent test'")),2);
  });
  await t.test('balance, actual-date, confirmation and branch safeguards still roll back invalid attempts',async()=>{
   const before=await fingerprint();
   for(const [change,pattern] of [[{amount:999999},/Insufficient/],[{date:'2026-12-03'},/valid date|opening/],[{confirmed:false},/Confirm/],[{to:crypto.randomUUID()},/accounts/],[{from:accounts.cih,to:accounts.cih},/accounts/]])await assert.rejects(call({...next,reference:'Invalid attempt',...change}),pattern);
   assert.deepEqual(await fingerprint(),before);
  });
  await t.test('owner-only bank spending, branch access and direct table privacy remain enforced',async()=>{
   await db.query("select set_config('test.user',$1,false)",[ids.staff]);await db.exec('set role authenticated');
   await assert.rejects(call({...next,from:accounts.bank,amount:1,reference:'Staff bank withdrawal'}),/Only the owner/);
   await assert.rejects(q('select * from bwc_fund_requests'),/permission denied/);
   await assert.rejects(scalar('select bwc_funds_mutate($1,$2,$3,$4)',[ids.other,crypto.randomUUID(),'transfer',JSON.stringify(next)]),/access|activated/);
   await db.exec('reset role;set role anon');await assert.rejects(call(next),/permission denied/);await db.exec('reset role');await db.query("select set_config('test.user',$1,false)",[ids.user]);
  });
  await t.test('prior 7100 record remains byte-for-byte intact after all tests',async()=>{
   const priorRows=before.bwc_fund_entries.filter(x=>x.data.request_id===original.request_id);
   assert.deepEqual(await q('select to_jsonb(e) data from bwc_fund_entries e where request_id=$1 order by to_jsonb(e)::text',[original.request_id]),priorRows);
   assert.deepEqual(await q('select to_jsonb(x) data from expenses x order by to_jsonb(x)::text'),before.expenses);
  });
 }finally{await db.close()}
});

function ui(){
 const source=fs.readFileSync(path.join(__dirname,'../cash-funds-online.js'),'utf8'),window={},document={querySelector:()=>null,addEventListener(){},documentElement:{}};
 vm.runInNewContext(source.replace(/\}\)\(\);\s*$/,`window.qa={saveErrorMessage,bindSave,ready(s,c){state=s;db=c}};})();`),{window,document,localStorage:{getItem:()=>ids.branch},setTimeout(){},clearTimeout(){},MutationObserver:class{observe(){}},crypto:require('node:crypto'),FormData:class{constructor(f){return Object.entries(f.fields)}}});
 return window.qa;
}
test('duplicate guidance never tells users to retry or change the reference to bypass it',()=>{
 const api=ui();for(const message of ['This transfer reference is already recorded.','A transfer with the same date, source, destination, amount and reference is already recorded. Check Cash movement history; do not record it again.']){
  const text=api.saveErrorMessage('transfer',Error(message));assert.match(text,/Cash movement history/);assert.match(text,/No new transfer was posted by this attempt/);assert.doesNotMatch(text,/retry with/);
 }
 const unknown=api.saveErrorMessage('transfer',Error('Network timeout'));assert.match(unknown,/retry with these same inputs/);assert.doesNotMatch(unknown,/No new transfer/);
});
test('failed remittance keeps fields and request ID on same-input retry, and blocks double clicks',async()=>{
 const api=ui(),calls=[],button={disabled:false},error={textContent:''},f={fields:{from:'cih',to:'person',amount:'23000',date:'2026-12-07',reference:'REMMITED TO SIR DEXTER',confirmed:'on'},querySelector:()=>button};
 const el={querySelector:s=>s==='form'?f:error,close(){throw Error('Failed form must not close')}};
 let release;api.ready({enabled:true,branch_id:ids.branch},{rpc(name,args){calls.push(args);return new Promise(resolve=>{release=()=>resolve({error:{message:'This transfer reference is already recorded.'}})})}});
 api.bindSave(el,'transfer',x=>x);const before={...f.fields};const a=f.onsubmit({preventDefault(){}});assert.equal(button.disabled,true);await f.onsubmit({preventDefault(){}});assert.equal(calls.length,1);release();await a;
 assert.equal(button.disabled,false);assert.deepEqual(f.fields,before);assert.match(error.textContent,/Cash movement history/);
 const b=f.onsubmit({preventDefault(){}});release();await b;assert.equal(calls[0].p_request,calls[1].p_request);
 f.fields.amount='24000';const c=f.onsubmit({preventDefault(){}});release();await c;assert.notEqual(calls[1].p_request,calls[2].p_request);
});
