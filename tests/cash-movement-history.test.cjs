const {test}=require('node:test'),assert=require('node:assert/strict');
const {setupPO,ids}=require('./helpers/po-connected-db.cjs');
const UI=require('../cash-movement-history.js');
test('cash history hides bank choices without permission and escapes saved notes',()=>{
 const accounts=[{id:'b',kind:'bank'},{id:'c',kind:'cih'},{id:'p',kind:'petty'},{id:'n',kind:'person',archived:true}];
 assert.deepEqual(UI.visibleAccounts({accounts,bank_visible:false}).map(a=>a.id),['c','p','n']);assert.equal(UI.visibleAccounts({accounts,bank_visible:true}).length,4);
 assert.equal(UI.esc('<img onerror="x">'), '&lt;img onerror=&quot;x&quot;&gt;');
});
test('cash history and corrections: real database preserves originals and atomic balances',{skip:!process.env.BWC_PGLITE_PATH},async t=>{
 const {db,q,scalar,read}=await setupPO();let bank,cih,petty,person;const day='2026-12-04';
 const actor=async id=>{await db.exec('reset role');await db.query("select set_config('test.user',$1,false)",[id]);await db.exec('set role authenticated')};
 const owner=()=>actor(ids.user),staff=()=>actor(ids.staff);
 const transfer=(from,to,amount,ref,id=crypto.randomUUID())=>scalar('select bwc_funds_mutate($1,$2,$3,$4)',[ids.branch,id,'transfer',JSON.stringify({from,to,amount,date:day,reference:ref,confirmed:true})]).then(()=>id);
 const correction=(original,patch={},id=crypto.randomUUID())=>scalar('select bwc_funds_correct_transfer($1,$2,$3)',[ids.branch,id,JSON.stringify({original,mode:'reverse',date:day,reason:'Verified fictional encoding mistake',confirmed:true,...patch})]);
 const history=(account,from=null,to=null,offset=0,branch=ids.branch)=>scalar('select bwc_funds_movement_history($1,$2,$3,$4,$5)',[branch,account,from,to,offset]);
 const fingerprints=async()=>{await db.exec('reset role');const out={};for(const table of ['invoices','invoice_payments','expenses','cash_transactions','bwc_fund_accounts','bwc_fund_entries','bwc_fund_requests'])out[table]=await q(`select to_jsonb(x) data from ${table} x order by id`);return out};
 const balances=async()=>{await db.exec('reset role');return q('select id,bwc_fund_balance(id) balance from bwc_fund_accounts order by id')};
 try{
  await db.exec(`alter table business_memberships add column role text default 'staff';create table profiles(id uuid,full_name text,email text);
   insert into business_memberships(business_id,user_id,status,permissions,role) values('${ids.business}','${ids.user}','active','{}','owner');
   create or replace function can_manage_expense_branch(uuid,uuid) returns boolean language sql stable as $$select is_business_owner($1) or (auth.uid()='${ids.staff}'::uuid and $2='${ids.branch}'::uuid)$$;
   create or replace function can_view_invoice_branch(uuid,uuid) returns boolean language sql stable as $$select can_manage_invoice_branch($1,$2)$$;`);
  for(const f of ['104_purchase_order_cash_categories.sql','106_cash_funds.sql','107_cash_fund_connections.sql','109_cash_fund_retry_safe_receipts.sql','110_late_invoice_owner_review.sql','111_invoice_payment_receivers.sql'])await db.exec(read(f));
  await db.query('insert into bwc_fund_workspaces(branch_id,business_id,active) values($1,$2,true)',[ids.branch,ids.business]);
  for(const [kind,name,amount] of [['bank','CIB',10000],['cih','CIH',0],['petty','Petty Cash',0],['person','Named holder',2000]])await db.query("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date) values($1,$2,$3,$4,'2026-12-04')",[ids.branch,kind,name,amount]);
  for(const r of await q('select id,kind from bwc_fund_accounts')){if(r.kind==='bank')bank=r.id;if(r.kind==='cih')cih=r.id;if(r.kind==='petty')petty=r.id;if(r.kind==='person')person=r.id;}
  await db.query("insert into cash_transactions(business_id,branch_id,cash_account,direction,amount,transaction_date,created_by,notes) values($1,$2,'CIB','In',3000,'2026-12-03',$3,'Original cash collection'),($1,$2,'Petty Cash','In',392,'2026-12-03',$3,'Legacy petty balance')",[ids.business,ids.branch,ids.user]);
  await owner();const beforeTransfer=await transfer(cih,petty,100,'PRE-INSTALL-TRANSFER');const before=await fingerprints();await db.exec(read('112_cash_movement_history.sql'));
  await t.test('installation preserves every existing tested row and posts nothing',async()=>assert.deepEqual(await fingerprints(),before));
  await t.test('legacy and connected entries combine with accurate dates, totals, running balances and paging',async()=>{
   await owner();const h=await history(petty);assert.equal(h.total,2);assert.equal(h.closing,492);assert.equal(h.cash_in,492);assert.equal(h.cash_out,0);assert.equal(h.rows[0].can_correct,true);
   const f=await history(petty,day,day);assert.equal(f.opening,392);assert.equal(f.cash_in,100);assert.equal(f.closing,492);assert.equal(f.rows[0].balance,492);
   const empty=await history(petty,'2026-12-05','2026-12-05');assert.equal(empty.opening,492);assert.equal(empty.total,0);assert.equal(empty.closing,492);
   assert.equal((await history(petty,null,null,1)).rows.length,1);await assert.rejects(history(petty,'2026-12-05',day),/date range/);
  });
  await t.test('Petty Cash accepts money from bank, CIH and names and returns money to each',async()=>{
   const start=await balances();await owner();for(const [i,source] of [bank,cih,person].entries()){await transfer(source,petty,50,'PETTY-IN-'+i);await transfer(petty,source,50,'PETTY-RETURN-'+i);}
   assert.deepEqual(await balances(),start);await owner();assert.equal((await history(petty)).cash_out,150);
  });
  await t.test('reverse keeps original entries immutable, links its reason and retries exactly once',async()=>{
   await db.exec('reset role');const id=crypto.randomUUID(),original=await q('select to_jsonb(e) data from bwc_fund_entries e where request_id=$1 order by id',[beforeTransfer]);assert.equal(original.length,2);await owner();
   const result=await correction(beforeTransfer,{},id);assert.deepEqual(await correction(beforeTransfer,{},id),result);
   await assert.rejects(correction(beforeTransfer),/already corrected/);await assert.rejects(correction(beforeTransfer,{reason:'Changed inputs should fail'},id),/different inputs/);
   const h=await history(petty);assert.equal(h.closing,392);assert.equal(h.rows.find(r=>r.transfer_id===beforeTransfer).status,'Reversed');assert.equal(h.rows.find(r=>r.transfer_id===beforeTransfer).can_correct,false);
   assert.equal(h.rows.filter(r=>r.type==='Correction').length,1);await db.exec('reset role');assert.deepEqual(await q('select to_jsonb(e) data from bwc_fund_entries e where request_id=$1 order by id',[beforeTransfer]),original);
  });
  await t.test('replacement is atomic, posts the right destination and itself supports a later correction',async()=>{
   await owner();const original=await transfer(person,petty,100,'REPLACE-ORIGINAL'),before=await balances();await owner();
   const result=await correction(original,{mode:'replace',replacement:{from:person,to:cih,amount:80,reference:'REPLACE-CORRECTED'}});
   const after=await balances(),balance=(rows,id)=>Number(rows.find(r=>r.id===id).balance);
   assert.equal(balance(after,person),balance(before,person)+20);assert.equal(balance(after,petty),balance(before,petty)-100);assert.equal(balance(after,cih),balance(before,cih)+80);
   await owner();assert.equal((await history(petty)).rows.find(r=>r.transfer_id===original).status,'Replaced');await correction(result.replacement);
  });
  await t.test('invalid replacement rolls back reversal, request and audit row together',async()=>{
   await owner();const original=await transfer(cih,petty,10,'INVALID-REPLACEMENT'),before=await fingerprints();await owner();
   await assert.rejects(correction(original,{mode:'replace',replacement:{from:person,to:cih,amount:999999,reference:'FAIL-CORRECTION'}}),/Insufficient/);
   assert.deepEqual(await fingerprints(),before);await owner();await correction(original);
  });
  await t.test('correction cannot overdraw receiving account or precede original date; wrong targets fail',async()=>{
   await owner();const original=await transfer(bank,petty,500,'SPENT-TRANSFER');await transfer(petty,cih,850,'SPENT-PETTY');const before=await fingerprints();await owner();
   await assert.rejects(correction(original),/Insufficient/);await assert.rejects(correction(original,{date:'2026-12-03'}),/correction date/);
   await assert.rejects(correction(original,{date:'9999-12-31'}),/correction date/);await assert.rejects(correction(original,{confirmed:false}),/confirm/);
   await assert.rejects(correction(crypto.randomUUID()),/existing connected transfer/);assert.deepEqual(await fingerprints(),before);
  });
  await t.test('staff can read permitted funds but not bank history, correction metadata or correction actions',async()=>{
   await staff();const h=await history(petty);assert.ok(h.rows.every(r=>!r.can_correct&&!r.transfer_id&&!r.transfer));await assert.rejects(history(bank),/private/);
   await assert.rejects(history(petty,null,null,0,ids.other),/Branch access|private/);await assert.rejects(correction(beforeTransfer),/Only the business owner/);
   await assert.rejects(transfer(bank,petty,1,'STAFF-BANK-OUT'),/Only the owner/);await transfer(person,petty,1,'STAFF-NAME-IN');await transfer(petty,person,1,'STAFF-PETTY-OUT');
   await assert.rejects(q('select * from bwc_fund_transfer_corrections'),/permission denied/);await assert.rejects(q('delete from bwc_fund_transfer_corrections'),/permission denied/);
  });
  await t.test('anonymous and direct API reads/writes are denied; historical expenses/cash/invoices unchanged',async()=>{
   await db.exec('reset role;set role anon');await assert.rejects(history(petty),/permission denied/);await assert.rejects(correction(beforeTransfer),/permission denied/);
   const after=await fingerprints();for(const table of ['cash_transactions','expenses','invoices','invoice_payments'])assert.deepEqual(after[table],before[table]);
  });
 }finally{await db.close();}
});
