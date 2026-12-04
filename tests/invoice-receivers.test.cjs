const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {setupPO,ids}=require('./helpers/po-connected-db.cjs'),Q=require('../invoice-outbox.js'),UI=require('../invoice-payment-receivers.js');
test('receiver selection has no default, is branch-specific and required only for paid digital receipts',()=>{
 const state={branch:'A',enabled:true,accounts:[{id:'one',name:'Receiver A'},{id:'two',name:'Receiver B'}]};
 for(const method of ['GCash','Maya','Online banking','Bank transfer','Credit card','Card']){
  assert.equal(UI.digital(method),true);assert.throws(()=>UI.choose(state,'A',method,10,''),/Choose who/);
  assert.deepEqual(UI.choose(state,'A',method,10,'two'),{id:'two',name:'Receiver B'});
  assert.throws(()=>UI.choose(state,'B',method,10,'two'),/loading/);
 }
 assert.equal(UI.choose(null,'A','Cash',10,''),null);assert.equal(UI.choose(null,'A','Check',10,''),null);assert.equal(UI.choose(null,'A','GCash',0,''),null);
 assert.equal(UI.choose({...state,enabled:false},'A','GCash',10,''),null);
});
test('outbox keeps old fingerprints unchanged and retains explicit new receiver through backup',()=>{
 const scope={userId:ids.staff,businessId:ids.business,branchId:ids.branch};
 const x={isNewInvoice:true,method:'GCash',paid:50,paymentDate:'2026-12-04',services:[],parts:[]};
 const old=Q.request(scope,x,crypto);assert.deepEqual(Q.args(old).p_payment,{amount:50,date:'2026-12-04'});
 const chosen=Q.request(scope,{...x,paymentReceiver:ids.user,paymentReceiverName:'Actual holder'},crypto);
 assert.equal(Q.args(chosen).p_payment.receiver_account_id,ids.user);assert.equal(chosen.invoice.paymentReceiverName,'Actual holder');
 assert.equal(Q.args(JSON.parse(JSON.stringify(chosen))).p_payment.receiver_account_id,ids.user);
});
test('explicit invoice receivers preserve all balances/history and post each payment once',{skip:!process.env.BWC_PGLITE_PATH},async t=>{
 const {db,q,scalar,read}=await setupPO();let cih,bank,a,b,legacy,oldApproved;
 const actor=async who=>{await db.exec('reset role');await db.query("select set_config('test.user',$1,false)",[who]);await db.exec('set role authenticated')};
 const owner=()=>actor(ids.user),staff=()=>actor(ids.staff);
 const invoke=(name,args)=>scalar('select '+name+'('+Object.keys(args).map((_,i)=>'$'+(i+1)).join(',')+')',Object.values(args).map(v=>typeof v==='object'?JSON.stringify(v):v));
 const make=(patch={})=>Q.request({userId:ids.staff,businessId:ids.business,branchId:ids.branch},{isNewInvoice:true,client:'Fictional client',contact:'QA',address:'QA',make:'QA Unit',yearModel:'2026',color:'WHITE',plate:'QA-'+crypto.randomUUID().slice(0,5),date:'2026-12-04',paymentDate:'2026-12-04',admin:'QA Staff',method:'GCash',source:'QA',services:[{n:'Repair',a:1000}],parts:[],total:1000,paid:100,...patch},crypto);
 const upload=(r,manual=false)=>{const args=Q.args(r);if(manual)args.p_payment.late_review_upload=true;return invoke('create_invoice_from_outbox',args)};
 const request=r=>invoke('bwc_request_late_invoice_review',Q.args(r));
 const approve=(r,account,treatment='add')=>invoke('bwc_decide_late_invoice_review',{p_branch:ids.branch,p_request:r.requestId,p_input:{decision:'approve',account,treatment,reason:'Fictional receipt and exact receiver verified.',confirmed:true}});
 const balances=async()=>{await db.exec('reset role');return q('select id,bwc_fund_balance(id) balance from bwc_fund_accounts order by id')};
 try{
  await db.exec(`alter table business_memberships add column role text default 'staff';create table profiles(id uuid,full_name text,email text);
   insert into profiles values('${ids.user}','QA Owner','owner@example.invalid'),('${ids.staff}','QA Staff','staff@example.invalid');
   insert into business_memberships(business_id,user_id,status,permissions,role) values('${ids.business}','${ids.user}','active','{}','owner');
   create or replace function can_manage_invoice_branch(uuid,uuid) returns boolean language sql stable as $f$select is_business_owner($1) or (auth.uid()='${ids.staff}'::uuid and $2='${ids.branch}'::uuid)$f$;
   create or replace function can_view_invoice_branch(uuid,uuid) returns boolean language sql stable as $f$select can_manage_invoice_branch($1,$2)$f$;`);
  for(const name of ['104_purchase_order_cash_categories.sql','106_cash_funds.sql','107_cash_fund_connections.sql','109_cash_fund_retry_safe_receipts.sql','110_late_invoice_owner_review.sql'])await db.exec(read(name));
  await db.query('insert into bwc_fund_workspaces(branch_id,business_id,active) values($1,$2,true)',[ids.branch,ids.business]);
  for(const [kind,name,amount,digital] of [['cih','CIH',0,false],['bank','CIB',10000,false],['person','Receiver A',2000,true],['person','Receiver B',3000,false]])await db.query("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date,digital_default) values($1,$2,$3,$4,'2026-12-04',$5)",[ids.branch,kind,name,amount,digital]);
  cih=await scalar("select id from bwc_fund_accounts where kind='cih'");bank=await scalar("select id from bwc_fund_accounts where kind='bank'");a=await scalar("select id from bwc_fund_accounts where name='Receiver A'");b=await scalar("select id from bwc_fund_accounts where name='Receiver B'");
  await staff();legacy=await upload(make());oldApproved=make({date:'2026-12-03',paymentDate:'2026-12-03'});await request(oldApproved);await owner();await approve(oldApproved,b);
  const before=await balances(),oldPayments=await q('select to_jsonb(x) data from invoice_payments x order by id'),oldReviews=await q('select * from bwc_late_invoice_reviews order by request_id'),oldAccounts=await q('select * from bwc_fund_accounts order by id');
  await db.exec(read('111_invoice_payment_receivers.sql'));
  await t.test('installation changes no historical rows or balances and preserves pending approvals',async()=>{
   assert.deepEqual(await balances(),before);assert.deepEqual(await q("select to_jsonb(x)-'receiver_account_id'-'receiver_account_name' data from invoice_payments x order by id"),oldPayments);assert.deepEqual(await q('select * from bwc_late_invoice_reviews order by request_id'),oldReviews);assert.deepEqual(await q('select * from bwc_fund_accounts order by id'),oldAccounts);
   await staff();const snapshots=await scalar('select bwc_invoice_payment_accounts($1,$2)',[ids.branch,legacy.invoice_id]);assert.equal(snapshots[0].name,'Receiver A');
   const names=await scalar('select bwc_invoice_receivers($1)',[ids.branch]);assert.deepEqual(names.accounts.map(x=>x.name),['Receiver A','Receiver B']);assert.doesNotMatch(JSON.stringify(names),/balance|opening|digital_default|CIB/);
  });
  await t.test('no selection, foreign accounts, bank accounts and archived names never create a digital receipt',async()=>{
   await staff();for(const dest of [undefined,bank,ids.other])await assert.rejects(upload(make({paymentReceiver:dest})),/Choose the payment receiver/);
   await db.exec('reset role');await db.query('update bwc_fund_accounts set archived=true where id=$1',[b]);await staff();await assert.rejects(upload(make({paymentReceiver:b})),/Choose the payment receiver/);await db.exec('reset role');await db.query('update bwc_fund_accounts set archived=false where id=$1',[b]);assert.deepEqual(await balances(),before);
  });
  await t.test('each digital method goes to explicitly selected B, never former default A, and retries are exact',async()=>{
   for(const method of ['GCash','Maya','Online banking','Credit card']){
    await staff();const r=make({method,paymentReceiver:b}),result=await upload(r);assert.deepEqual(await upload(r),result);
    await db.exec('reset role');const p=(await q('select * from invoice_payments where invoice_id=$1',[result.invoice_id]))[0];assert.equal(p.receiver_account_id,b);assert.equal(p.receiver_account_name,'Receiver B');assert.equal(p.payment_method,method);
   }
   assert.equal(Number(await scalar('select bwc_fund_balance($1)',[a])),2100);assert.equal(Number(await scalar('select bwc_fund_balance($1)',[b])),3400);
  });
  await t.test('partial payments can use different receivers and receipt labels stay frozen after rename',async()=>{
   await staff();const base=make({paymentReceiver:b}),saved=await upload(base),id=crypto.randomUUID(),input={invoice_id:saved.invoice_id,amount:50,date:'2026-12-04',method:'Maya',receiver_account_id:a};
   const first=await invoke('bwc_funds_record_payment',{p_branch:ids.branch,p_request:id,p_input:input});assert.deepEqual(await invoke('bwc_funds_record_payment',{p_branch:ids.branch,p_request:id,p_input:input}),first);
   await assert.rejects(invoke('bwc_funds_record_payment',{p_branch:ids.branch,p_request:id,p_input:{...input,receiver_account_id:b}}),/different inputs/);
   await assert.rejects(invoke('bwc_funds_record_payment',{p_branch:ids.branch,p_request:crypto.randomUUID(),p_input:{...input,receiver_account_id:null}}),/Choose the payment receiver/);
   await db.exec('reset role');await db.query("update bwc_fund_accounts set name='Receiver B renamed' where id=$1",[b]);
   const p=await q('select receiver_account_name from invoice_payments where invoice_id=$1 order by created_at',[saved.invoice_id]);assert.deepEqual(p.map(x=>x.receiver_account_name),['Receiver B','Receiver A']);
   await assert.rejects(db.query("update invoice_payments set receiver_account_name='Fake' where invoice_id=$1",[saved.invoice_id]),/saved cash destination/);
  });
  await t.test('cash always routes to CIH and checks wait for clearing, not named funds',async()=>{
   for(const [method,dest] of [['Cash',cih],['Check',bank]]){
    await staff();const saved=await upload(make({method,paymentReceiver:b}));await db.exec('reset role');assert.equal(await scalar('select receiver_account_id from invoice_payments where invoice_id=$1',[saved.invoice_id]),dest);
   }
   assert.equal(Number(await scalar('select bwc_fund_balance($1)',[cih])),100);assert.equal(Number(await scalar('select bwc_fund_balance($1)',[bank])),10000);
  });
  await t.test('old approved pre-opening copy still requires manual retry and goes to approved account',async()=>{
   await staff();await assert.rejects(upload(oldApproved),/explicitly Retry/);const saved=await upload(oldApproved,true);assert.deepEqual(await upload(oldApproved,true),saved);
   await db.exec('reset role');assert.equal(await scalar('select receiver_account_id from invoice_payments where invoice_id=$1',[saved.invoice_id]),b);assert.equal(await scalar('select payment_date::text from invoice_payments where invoice_id=$1',[saved.invoice_id]),'2026-12-03');
  });
  await t.test('old current-day pending copy has owner review instead of automatic default fallback',async()=>{
   const r=make();await staff();await assert.rejects(upload(r),/require owner review/);await request(r);await owner();await assert.rejects(approve(r,b,'included'),/on or after/);await approve(r,b);await staff();await assert.rejects(upload(r),/explicitly Retry/);const saved=await upload(r,true);
   await db.exec('reset role');assert.equal(await scalar('select receiver_account_id from invoice_payments where invoice_id=$1',[saved.invoice_id]),b);const entry=await scalar("select entry_date::text from bwc_fund_entries where source_key='invoice-payment:'||(select id from invoice_payments where invoice_id=$1)",[saved.invoice_id]);assert.equal(entry,'2026-12-04');
  });
  await t.test('new pre-opening request supports explicit receiver and included-opening review without extra cash',async()=>{
   const r=make({paymentDate:'2026-12-03',paymentReceiver:b});const before=await balances();await staff();await assert.rejects(upload(r),/before the cash account/);await request(r);await owner();await approve(r,b,'included');await staff();await upload(r,true);assert.deepEqual(await balances(),before);
  });
  await t.test('new default assignments are rejected and private/cross-branch data stays private',async()=>{
   await owner();await assert.rejects(invoke('bwc_funds_mutate',{p_branch:ids.branch,p_request:crypto.randomUUID(),p_action:'holder_add',p_input:{name:'No default',digital_default:true,amount:0,date:'2026-12-04',reference:'QA zero',confirmed:true}}),/no longer used/);
   await staff();await assert.rejects(scalar('select bwc_invoice_receivers($1)',[ids.other]),/access/);await assert.rejects(scalar('select bwc_invoice_payment_accounts($1,$2)',[ids.other,legacy.invoice_id]),/access/);await assert.rejects(q('select * from bwc_fund_payment_routes'),/permission denied/);
   await db.exec('reset role;set role anon');await assert.rejects(scalar('select bwc_invoice_receivers($1)',[ids.branch]),/permission denied/);await db.exec('reset role');
  });
 }finally{await db.close()}
});
