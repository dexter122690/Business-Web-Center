const {test}=require('node:test'),assert=require('node:assert/strict');
const {setupPO,ids}=require('./helpers/po-connected-db.cjs'),Q=require('../invoice-outbox.js'),UI=require('../invoice-receiver-review.js');
test('existing receipt review preserves actual date/amount/method and requires explicit confirmation',()=>{
 const p={id:'pay',amount:'10616.65',date:'2026-11-28',method:'Credit card',assigned:false};
 assert.throws(()=>UI.input('inv',p,'','Verified',true),/Choose who/);
 assert.throws(()=>UI.input('inv',p,'dexter','Verified',false),/Confirm/);
 assert.throws(()=>UI.input('inv',{...p,assigned:true},'dexter','Verified',true),/no saved receiver/);
 assert.deepEqual(UI.input('inv',p,'dexter','Verified card receipt',true),{invoice_id:'inv',payment_id:'pay',amount:10616.65,date:'2026-11-28',method:'Credit card',receiver_account_id:'dexter',reason:'Verified card receipt',confirmed:true});
 const html=UI.markup({payments:[p,{...p,id:'pay2',receiver:'<script>Harry</script>',assigned:true}]});
 assert.match(html,/savedReceiverPayment/);assert.match(html,/10616.65|10,616.65/);assert.match(html,/Admin assigned is not/);assert.doesNotMatch(html,/<script>/);
});
test('legacy digital receiver assignment is owner-only, atomic and retry safe',{skip:!process.env.BWC_PGLITE_PATH},async t=>{
 const {db,q,scalar,read}=await setupPO();
 const actor=async id=>{await db.exec('reset role');await db.query("select set_config('test.user',$1,false)",[id]);await db.exec('set role authenticated');};
 try{
  await db.exec(`alter table business_memberships add column role text default 'staff';create table profiles(id uuid,full_name text,email text);
   create or replace function can_manage_invoice_branch(uuid,uuid) returns boolean language sql stable as $$select is_business_owner($1) or (auth.uid()='${ids.staff}'::uuid and $2='${ids.branch}'::uuid)$$;
   create or replace function can_view_invoice_branch(uuid,uuid) returns boolean language sql stable as $$select can_manage_invoice_branch($1,$2)$$;`);
  for(const n of ['104_purchase_order_cash_categories.sql','106_cash_funds.sql','107_cash_fund_connections.sql','109_cash_fund_retry_safe_receipts.sql','110_late_invoice_owner_review.sql','111_invoice_payment_receivers.sql'])await db.exec(read(n));
  // These old receipts predate cash-fund activation; no inferred destination.
  const invoiceIds=[];
  for(const method of ['Credit card','GCash','Maya','Online banking','Cash']){
   const req=Q.request({userId:ids.user,businessId:ids.business,branchId:ids.branch},{isNewInvoice:true,client:'QA fictional client',contact:'QA',address:'QA',make:'QA',yearModel:'2026',color:'RED',plate:'QA',date:'2026-11-28',paymentDate:'2026-11-28',admin:'Harry',method,source:'QA',services:[{n:'QA',a:10616.65}],parts:[],total:10616.65,paid:10616.65},crypto);
   const args=Q.args(req);const result=await scalar('select create_invoice_from_outbox('+Object.keys(args).map((_,n)=>'$'+(n+1)).join(',')+')',Object.values(args).map(v=>typeof v==='object'?JSON.stringify(v):v));invoiceIds.push(result.invoice_id);
  }
  await db.query('insert into bwc_fund_workspaces(branch_id,business_id,active) values($1,$2,true),($3,$2,true)',[ids.branch,ids.business,ids.other]);
  const a=await scalar("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date) values($1,'person','Dexter',73038,'2026-11-25') returning id",[ids.branch]);
  const b=await scalar("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date) values($1,'person','Harry',27236,'2026-11-26') returning id",[ids.branch]);
  const bank=await scalar("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date) values($1,'bank','CIB',138817,'2026-11-24') returning id",[ids.branch]);
  const other=await scalar("insert into bwc_fund_accounts(branch_id,kind,name,opening_date) values($1,'person','Other branch','2026-11-25') returning id",[ids.other]);
  const before=await q('select to_jsonb(x) data from invoice_payments x order by id'),invoicesBefore=await q('select * from invoices order by id'),cashBefore=await q('select * from cash_transactions order by id');
  await db.exec(read('117_legacy_invoice_receiver_assignment.sql'));assert.deepEqual(await q('select to_jsonb(x) data from invoice_payments x order by id'),before);
  const pay=(await q('select * from invoice_payments where invoice_id=$1',[invoiceIds[0]]))[0];
  const input={invoice_id:invoiceIds[0],payment_id:pay.id,amount:Number(pay.amount),date:'2026-11-28',method:'Credit card',receiver_account_id:a,reason:'Owner verified missing historical card settlement',confirmed:true};
  const call=(patch={},request=crypto.randomUUID(),branch=ids.branch)=>scalar('select bwc_assign_invoice_receiver($1,$2,$3)',[branch,request,JSON.stringify({...input,...patch})]);
  await t.test('read access exposes names only, not balances; staff cannot assign; branch and anonymous guards hold',async()=>{
   await actor(ids.staff);const review=await scalar('select bwc_invoice_receiver_review($1,$2)',[ids.branch,invoiceIds[0]]);assert.equal(review.can_assign,false);assert.equal(review.payments[0].assigned,false);assert.doesNotMatch(JSON.stringify(review),/opening_amount|opening_date|73038|138817/);
   await assert.rejects(call(),/Only the branch business owner/);await assert.rejects(scalar('select bwc_invoice_receiver_review($1,$2)',[ids.other,invoiceIds[0]]),/access/);
   await db.exec('reset role;set role anon');await assert.rejects(call(),/permission denied/);await actor(ids.user);
  });
  await t.test('no default, stale receipt, cross-branch/bank/archived/pre-opening and missing confirmation all reject',async()=>{
   for(const dest of ['',bank,other])await assert.rejects(call({receiver_account_id:dest}));
   await assert.rejects(call({amount:1}),/changed/);await assert.rejects(call({date:'2026-11-27'}),/changed/);await assert.rejects(call({method:'GCash'}),/changed/);await assert.rejects(call({confirmed:false}),/Confirm/);
   await db.exec('reset role');await db.query('update bwc_fund_accounts set archived=true where id=$1',[b]);await actor(ids.user);await assert.rejects(call({receiver_account_id:b}),/active named/);
   await db.exec('reset role');await db.query("update bwc_fund_accounts set archived=false,opening_date='2026-12-04' where id=$1",[b]);await actor(ids.user);await assert.rejects(call({receiver_account_id:b}),/before the selected account opening/);
  });
  await t.test('credit card assigns once, unchanged payment count/amount/date, same retry never adds twice',async()=>{
   const id=crypto.randomUUID(),result=await call({},id);assert.equal(result.receiver,'Dexter');assert.deepEqual(await call({},id),result);await assert.rejects(call({receiver_account_id:b},id),/different inputs/);await assert.rejects(call(),/already has a saved receiver/);
   await db.exec('reset role');assert.equal(Number(await scalar('select bwc_fund_balance($1)',[a])),83654.65);assert.equal(Number(await scalar('select bwc_fund_balance($1)',[b])),27236);assert.equal(Number(await scalar('select bwc_fund_balance($1)',[bank])),138817);
   assert.deepEqual(await q('select * from invoices order by id'),invoicesBefore);assert.deepEqual(await q('select * from cash_transactions order by id'),cashBefore);
   const after=await q('select to_jsonb(x) data from invoice_payments x order by id');assert.equal(after.length,before.length);for(let n=0;n<after.length;n++){let old={...before[n].data},next={...after[n].data};for(const key of ['receiver_account_id','receiver_account_name']){delete old[key];delete next[key];}assert.deepEqual(next,old);}
   assert.equal(await scalar('select count(*) from bwc_fund_entries'),1);await assert.rejects(db.query("update invoice_payments set receiver_account_id=$1 where id=$2",[b,pay.id]),/saved cash destination/);
  });
  await t.test('other digital methods work but cash is not reclassified as a named receipt',async()=>{
   for(let n=1;n<4;n++){const p=(await q('select * from invoice_payments where invoice_id=$1',[invoiceIds[n]]))[0];await actor(ids.user);await call({invoice_id:invoiceIds[n],payment_id:p.id,method:p.payment_method});await db.exec('reset role');}
   const p=(await q('select * from invoice_payments where invoice_id=$1',[invoiceIds[4]]))[0];await actor(ids.user);await assert.rejects(call({invoice_id:invoiceIds[4],payment_id:p.id,method:'Cash'}),/Only an existing positive digital/);
  });
 }finally{await db.close()}
});
