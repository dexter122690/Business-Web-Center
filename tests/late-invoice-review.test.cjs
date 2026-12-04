const {test}=require('node:test'),assert=require('node:assert/strict');
const {setupPO,ids}=require('./helpers/po-connected-db.cjs');
const Q=require('../invoice-outbox.js');
test('late invoice owner review preserves dates, holds upload and reconciles once',{skip:!process.env.BWC_PGLITE_PATH},async t=>{
 const {db,q,scalar,read}=await setupPO();
 const scope={userId:ids.staff,businessId:ids.business,branchId:ids.branch,branchName:'QA'};
 const make=(patch={})=>Q.request(scope,{isNewInvoice:true,client:'QA Client',contact:'QA',address:'QA',make:'QA Unit',yearModel:'2026',color:'WHITE',plate:'QA-LATE',date:'2026-12-03',paymentDate:'2026-12-03',admin:'QA Staff',method:'Cash',source:'QA',services:[{n:'Repair',a:500}],parts:[],total:500,paid:500,...patch},crypto);
 const invoke=(name,args)=>scalar('select '+name+'('+Object.keys(args).map((_,i)=>'$'+(i+1)).join(',')+')',Object.values(args).map(v=>typeof v==='object'?JSON.stringify(v):v));
 const upload=(r,manual=false)=>{const args=Q.args(r);if(manual)args.p_payment.late_review_upload=true;return invoke('create_invoice_from_outbox',args)};
 const request=r=>invoke('bwc_request_late_invoice_review',Q.args(r));
 const actor=async who=>{await db.exec("reset role");await db.query("select set_config('test.user',$1,false)",[who]);await db.exec('set role authenticated')};
 const owner=()=>actor(ids.user),staff=()=>actor(ids.staff);
 const decide=(r,treatment='included',account=cih)=>invoke('bwc_decide_late_invoice_review',{p_branch:ids.branch,p_request:r.requestId,p_input:{decision:'approve',account,treatment,reason:'Verified original receipt and opening funds; not duplicated.',confirmed:true}});
 const list=()=>scalar('select bwc_late_invoice_review_list($1)',[ids.branch]);
 const balances=async()=>{await db.exec('reset role');return q('select id,bwc_fund_balance(id) balance from bwc_fund_accounts order by id')};
 let cih,person,bank;
 try{
  await db.exec(`alter table business_memberships add column role text default 'staff';create table profiles(id uuid,full_name text,email text);
   insert into profiles values('${ids.user}','QA Owner','owner@example.invalid'),('${ids.staff}','QA Staff','staff@example.invalid');
   insert into business_memberships(business_id,user_id,status,permissions,role) values('${ids.business}','${ids.user}','active','{}','owner');
   create or replace function can_manage_invoice_branch(uuid,uuid) returns boolean language sql stable as $fn$select is_business_owner($1) or (auth.uid()='${ids.staff}'::uuid and $2='${ids.branch}'::uuid)$fn$;
   insert into cash_transactions(business_id,branch_id,cash_account,direction,amount,transaction_date,created_by) values('${ids.business}','${ids.branch}','CIB','In',5000,'2026-12-03','${ids.user}');`);
  await db.exec(read('104_purchase_order_cash_categories.sql'));await db.exec(read('106_cash_funds.sql'));await db.exec(read('107_cash_fund_connections.sql'));
  await db.query('insert into bwc_fund_workspaces(branch_id,business_id,active) values($1,$2,true)',[ids.branch,ids.business]);
  for(const [kind,name,amount,digital] of [['cih','CIH',0,false],['bank','CIB',10000,false],['person','QA Receiver',2000,true]])await db.query("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date,digital_default) values($1,$2,$3,$4,'2026-12-04',$5)",[ids.branch,kind,name,amount,digital]);
  cih=await scalar("select id from bwc_fund_accounts where kind='cih'");bank=await scalar("select id from bwc_fund_accounts where kind='bank'");person=await scalar("select id from bwc_fund_accounts where kind='person'");
  const original=await q('select * from cash_transactions order by id'),before=await balances();
  await db.exec(read('110_late_invoice_owner_review.sql'));
  await t.test('installation and blocked old clients create no invoice or movement',async()=>{
   assert.deepEqual(await balances(),before);await staff();const record=make();
   await assert.rejects(upload(record),/before the cash account opening/);
   await assert.rejects(upload(record,true),/before the cash account opening/);
   await db.exec('reset role');assert.equal(await scalar('select count(*)::int from invoice_upload_receipts'),0);assert.equal(await scalar('select count(*)::int from bwc_fund_entries'),0);
  });
  const included=make(),duplicate=make();
  await t.test('invalid invoice dates cannot create a review that breaks the owner list',async()=>{
   await staff();const args=Q.args(make());args.p_payload.invoice_date='not-a-date';
   await assert.rejects(invoke('bwc_request_late_invoice_review',args),/date/);
   args.p_payload.invoice_date='infinity';await assert.rejects(invoke('bwc_request_late_invoice_review',args),/valid invoice/);
   args.p_payload.invoice_date=null;await assert.rejects(invoke('bwc_request_late_invoice_review',args),/valid invoice/);
   assert.equal((await list()).reviews.length,0);
  });
  await t.test('staff requests review without saving an invoice or changing money',async()=>{
   await staff();assert.equal((await request(included)).status,'pending');assert.equal((await request(included)).status,'pending');await request(duplicate);
   const data=await list();assert.equal(data.owner,false);assert.equal(data.accounts.length,0);assert.equal(data.reviews.length,2);assert.equal(data.reviews[0].same_details,true);
   assert.doesNotMatch(JSON.stringify(data),/opening_amount|bank_viewers/);
   await assert.rejects(decide(included),/Only the business owner/);
   await assert.rejects(upload(included),/on hold/);
   await db.exec('reset role');assert.equal(await scalar('select count(*)::int from invoice_upload_receipts'),0);assert.deepEqual(await balances(),before);
  });
  await t.test('owner approval keeps old-tab automatic retry blocked and prevents approving a duplicate',async()=>{
   await owner();assert.equal((await decide(included)).status,'approved');assert.equal((await decide(included)).status,'approved');
   await assert.rejects(decide(duplicate),/Identical invoice details/);
   await staff();await assert.rejects(upload(included),/explicitly Retry upload/);
   const changed={...included,invoice:{...included.invoice,paid:400}};await assert.rejects(upload(changed,true),/do not match/);
   await owner();await invoke('bwc_decide_late_invoice_review',{p_branch:ids.branch,p_request:duplicate.requestId,p_input:{decision:'reject',reason:'Duplicate copy of the same verified receipt.',confirmed:true}});
   await staff();await assert.rejects(upload(duplicate,true),/on hold/);
  });
  let saved;
  await t.test('included opening payment uploads once with real dates and no double cash',async()=>{
   await staff();saved=await upload(included,true);assert.deepEqual(await upload(included,true),saved);assert.deepEqual(await upload(included),saved);
   await db.exec('reset role');assert.deepEqual(await balances(),before);assert.deepEqual(await q('select * from cash_transactions order by id'),original);
   const invoice=(await q('select invoice_date::text,created_by,amount_paid,status from invoices where id=$1',[saved.invoice_id]))[0];
   assert.equal(invoice.invoice_date,'2026-12-03');assert.equal(invoice.created_by,ids.staff);assert.equal(invoice.status,'Paid');assert.equal(Number(invoice.amount_paid),500);
   assert.equal(await scalar('select payment_date::text from invoice_payments where invoice_id=$1',[saved.invoice_id]),'2026-12-03');
   assert.equal(await scalar('select late_review_id from bwc_fund_payment_routes where payment_id=(select id from invoice_payments where invoice_id=$1)',[saved.invoice_id]),included.requestId);
   assert.equal(await scalar('select count(*)::int from bwc_late_invoice_context'),0);
   assert.equal(await scalar('select status from bwc_late_invoice_reviews where request_id=$1',[included.requestId]),'uploaded');
   await assert.rejects(db.query('update invoice_payments set amount=400 where invoice_id=$1',[saved.invoice_id]),/saved cash destination/);
  });
  await t.test('missing digital payment adds opening reconciliation, without rewriting opening or actual dates',async()=>{
   const record=make({client:'QA Missing digital',plate:'QA-DIGITAL',method:'GCash'});
   await staff();await request(record);await owner();await decide(record,'add',person);await staff();
   const receipt=await upload(record,true);assert.deepEqual(await upload(record,true),receipt);
   await db.exec('reset role');
   const entry=(await q('select entry_date::text,amount,actor,description from bwc_fund_entries where account_id=$1',[person]))[0];
   assert.equal(entry.entry_date,'2026-12-04');assert.equal(Number(entry.amount),500);assert.equal(entry.actor,ids.user);assert.match(entry.description,/2026-12-03/);
   assert.equal(Number(await scalar('select opening_amount from bwc_fund_accounts where id=$1',[person])),2000);
   assert.equal(Number(await scalar('select bwc_fund_balance($1)',[person])),2500);
   assert.equal(await scalar('select payment_date::text from invoice_payments where invoice_id=$1',[receipt.invoice_id]),'2026-12-03');
   assert.equal(await scalar('select count(*)::int from bwc_fund_entries where account_id=$1',[person]),1);
  });
  await t.test('changing reviewed opening blocks upload and keeps every invoice line rolled back',async()=>{
   const record=make({client:'QA changed opening',plate:'QA-CHANGE'});await staff();await request(record);await owner();await decide(record,'add',bank);
   await db.exec('reset role');await db.query('update bwc_fund_accounts set opening_amount=9999 where id=$1',[bank]);
   const count=await scalar('select count(*)::int from invoices');await staff();await assert.rejects(upload(record,true),/setup changed/);
   await db.exec('reset role');assert.equal(await scalar('select count(*)::int from invoices'),count);assert.equal(await scalar('select count(*)::int from bwc_late_invoice_context'),0);await db.query('update bwc_fund_accounts set opening_amount=10000 where id=$1',[bank]);
  });
  await t.test('normal receipts and unpaid older invoices retain their existing workflow',async()=>{
   await staff();const normal=make({client:'QA Current payment',plate:'QA-CURRENT',paymentDate:'2026-12-04'});
   await upload(normal);const unpaid=make({client:'QA Unpaid earlier',plate:'QA-UNPAID',paid:0});await upload(unpaid);
   await db.exec('reset role');assert.equal(Number(await scalar('select bwc_fund_balance($1)',[cih])),5500);
  });
  await t.test('cross-account, cross-branch and direct-table / private-creator access are denied',async()=>{
   await owner();await assert.rejects(upload(included,true),/different invoice or account/);
   await staff();await assert.rejects(scalar('select bwc_late_invoice_review_list($1)',[ids.other]),/Branch access/);
   for(const table of ['bwc_late_invoice_reviews','bwc_late_invoice_context'])await assert.rejects(q('select * from '+table),/permission denied/);
   await assert.rejects(invoke('bwc_create_invoice_before_late_review',Q.args(included)),/permission denied/);
   await db.exec('reset role;set role anon');await assert.rejects(list(),/permission denied/);await db.exec('reset role');
   assert.deepEqual(await q('select * from cash_transactions order by id'),original);
  });
 }finally{await db.close()}
});
