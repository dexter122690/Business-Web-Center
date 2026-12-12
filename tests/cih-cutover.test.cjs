const {test}=require('node:test'),assert=require('node:assert/strict');
const {setupPO,ids}=require('./helpers/po-connected-db.cjs');
test('verified CIH cutover preserves history and consistently starts every current calculation',{skip:!process.env.BWC_PGLITE_PATH},async t=>{
 const {db,q,scalar,read}=await setupPO();let cih,petty,bank,person,other;
 const balance=a=>scalar('select bwc_fund_balance($1)',[a]).then(Number);
 const ledger=a=>scalar('select bwc_funds_ledger($1,$2)',[ids.branch,a]);
 const expense=(amount,date='2026-11-25')=>scalar('select bwc_funds_record_expenses($1,$2,$3)',[ids.branch,crypto.randomUUID(),JSON.stringify([{description:'QA only',supplier_name:'QA',category:'Salaries & Wages',quantity:1,unit_amount:amount,expense_date:date,payment_method:'Fund:'+cih}])]);
 const records=async()=>{const r={};for(const table of ['bwc_fund_accounts','bwc_fund_entries','bwc_fund_expense_links','expenses','cash_transactions','invoice_payments'])r[table]=await q('select to_jsonb(t) r from '+table+' t order by to_jsonb(t)::text');return r;};
 try{
  await db.exec(`alter table business_memberships add column role text default 'staff';create table profiles(id uuid,full_name text,email text);insert into business_memberships(business_id,user_id,status,permissions,role) values('${ids.business}','${ids.user}','active','{}','owner');`);
  for(const file of ['104_purchase_order_cash_categories.sql','106_cash_funds.sql','107_cash_fund_connections.sql','109_cash_fund_retry_safe_receipts.sql','112_cash_movement_history.sql','120_named_fund_negative_expenses.sql'])await db.exec(read(file));
  for(const branch of [ids.branch,ids.other])await db.query('insert into bwc_fund_workspaces(branch_id,business_id,active) values($1,$2,true)',[branch,ids.business]);
  for(const [kind,amount] of [['cih',0],['petty',392],['bank',10000],['person',5000]]){
   const a=await scalar("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date) values($1,$2,$2,$3,'2026-11-01') returning id",[ids.branch,kind,amount]);
   if(kind==='cih')cih=a;else if(kind==='petty')petty=a;else if(kind==='bank')bank=a;else person=a;
  }
  other=await scalar("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date) values($1,'cih','Other CIH',0,'2026-11-01') returning id",[ids.other]);
  for(const [branch,date,amount,direction] of [[ids.branch,'2026-11-24',20000,'In'],[ids.branch,'2026-11-24',7000,'Out'],[ids.branch,'2026-11-25',2345,'In'],[ids.branch,'2026-11-25',2345,'Out'],[ids.branch,'2026-11-28',25000,'In'],[ids.branch,'2026-12-02',10000,'Out'],[ids.other,'2026-11-24',8000,'In']])await db.query("insert into cash_transactions(business_id,branch_id,cash_account,direction,amount,transaction_date,created_by) values($1,$2,'CIB',$3,$4,$5,$6)",[ids.business,branch,direction,amount,date,ids.user]);
  const preExpense=await expense(100,'2026-11-24');
  const preTransfer=crypto.randomUUID();await scalar('select bwc_funds_mutate($1,$2,$3,$4)',[ids.branch,preTransfer,'transfer',JSON.stringify({from:cih,to:person,amount:100,date:'2026-11-24',reference:'QA pre-opening',confirmed:true})]);
  const oldRecords=await records(),oldLedger=await ledger(cih),oldBalance=await balance(cih),otherBalances=await Promise.all([petty,bank,person,other].map(balance));
  await t.test('install does not activate cutovers or change any existing ledger or money',async()=>{await db.exec(read('121_cih_opening_cutover.sql'));assert.deepEqual(await records(),oldRecords);assert.deepEqual(await ledger(cih),oldLedger);assert.equal(await balance(cih),oldBalance);assert.equal(Number(await scalar('select count(*) from bwc_fund_opening_cutovers')),0)});
  const request=crypto.randomUUID();await db.query("insert into bwc_fund_requests(id,branch_id,actor,action,input) values($1,$2,$3,'owner_opening_cutover','{}')",[request,ids.branch,ids.user]);
  await db.query("insert into bwc_fund_opening_cutovers(account_id,branch_id,business_id,start_date,opening_amount,approved_by,request_id,reason,before_state) values($1,$2,$3,'2026-11-25',2345,$4,$5,'Explicit owner-confirmed opening before daily transactions','{}')",[cih,ids.branch,ids.business,ids.user,request]);
  await db.query("update bwc_fund_accounts set opening_amount=2345,opening_date='2026-11-25',opening_reference='Owner confirmed QA opening' where id=$1",[cih]);
  await t.test('opening is displayed exactly once; old money is excluded without deleting it',async()=>{
   const l=await ledger(cih);assert.equal(l.filter(r=>r.id==='opening').length,1);assert.equal(l.find(r=>r.id==='opening').amount,2345);assert.equal(l.find(r=>r.id==='opening').entry_date,'2026-11-25');assert.ok(l.every(r=>r.entry_date>='2026-11-25'));assert.equal(Number(l[0].balance),17345);assert.equal(await balance(cih),17345);
   const after=await records();for(const key of Object.keys(oldRecords).filter(k=>k!=='bwc_fund_accounts'))assert.deepEqual(after[key],oldRecords[key]);
   assert.deepEqual(await Promise.all([petty,bank,person,other].map(balance)),otherBalances);
   const snapshot=await scalar('select bwc_funds_snapshot($1)',[ids.branch]);assert.equal(snapshot.accounts.find(a=>a.id===cih).ledger_start_date,'2026-11-25');assert.equal(snapshot.accounts.find(a=>a.id===person).ledger_start_date,null);
  });
  await t.test('monthly cash movement report uses the same opening and balances',async()=>{
   const h=await scalar('select bwc_funds_movement_history($1,$2,$3,$4,0)',[ids.branch,cih,'2026-12-01','2026-12-31']);assert.equal(h.opening,27345);assert.equal(h.cash_out,10000);assert.equal(h.closing,17345);
   const earlier=await scalar('select bwc_funds_movement_history($1,$2,$3,$4,0)',[ids.branch,cih,'2026-11-01','2026-11-24']);assert.equal(earlier.total,0);assert.equal(earlier.closing,0);
  });
  await t.test('owner can read earlier history but staff/other branch/direct table access cannot',async()=>{
   await db.exec('set role authenticated');const rows=await scalar('select bwc_funds_preopening_history($1,$2)',[ids.branch,cih]);assert.equal(rows.length,4);assert.ok(rows.every(r=>r.entry_date<'2026-11-25'));
   await assert.rejects(q('select * from bwc_fund_opening_cutovers'),/permission denied/);await assert.rejects(scalar('select bwc_fund_cutover_date($1)',[cih]),/permission denied/);
   await assert.rejects(scalar('select bwc_funds_preopening_history($1,$2)',[ids.other,cih]),/No opening/);
   await db.exec(`select set_config('test.user','${ids.staff}',false);`);await assert.rejects(scalar('select bwc_funds_preopening_history($1,$2)',[ids.branch,cih]),/Only the owner/);await db.exec("reset role;select set_config('test.user','',false);");
  });
  await t.test('current and historical spend checks do not use the excluded old cash',async()=>{
   const before=await records();await assert.rejects(expense(2346),/ledger negative/);await assert.rejects(expense(18000,'2026-12-03'),/Insufficient/);await assert.rejects(expense(1,'2026-11-24'),/opening/);assert.deepEqual(await records(),before);
   await expense(345);assert.equal(await balance(cih),17000);
  });
  await t.test('new receipts and corrections remain atomic, retry-safe and on their actual dates',async()=>{
   const result=await expense(100,'2026-11-26');assert.equal(await balance(cih),16900);await db.query('update expenses set unit_amount=150 where id=$1',[result[0].id]);assert.equal(await balance(cih),16850);await db.query('delete from expenses where id=$1',[result[0].id]);assert.equal(await balance(cih),17000);
  });
  await t.test('voiding a pre-cutover expense preserves new opening and does not invent a refund',async()=>{await db.query('delete from expenses where id=$1',[preExpense[0].id]);assert.equal(await balance(cih),17000);assert.equal(await scalar('select voided from bwc_fund_expense_links where expense_id=$1',[preExpense[0].id]),true)});
  await t.test('pre-opening transfer cannot be reversed into new-period funds',async()=>{await assert.rejects(scalar('select bwc_funds_correct_transfer($1,$2,$3)',[ids.branch,crypto.randomUUID(),JSON.stringify({original:preTransfer,mode:'reverse',date:'2026-12-03',reason:'QA only reversal of old transfer',confirmed:true})]),/predates a verified opening/);assert.equal(await balance(cih),17000)});
 }finally{await db.close();}
});
