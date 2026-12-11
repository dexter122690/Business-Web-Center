const {test}=require('node:test'),assert=require('node:assert/strict');
const {setupPO,ids}=require('./helpers/po-connected-db.cjs');

test('named-fund negative expense policy is explicit, branch scoped, atomic and expense-only',{skip:!process.env.BWC_PGLITE_PATH},async t=>{
 const {db,q,scalar,read}=await setupPO();let harry,dexter,bank,cih,petty,otherHarry;
 const balance=id=>scalar('select bwc_fund_balance($1)',[id]).then(Number);
 const item=(account,amount=14367,date='2026-12-03')=>({expense_date:date,supplier_name:'Fictional QA payee',receipt_number:'QA-ONLY',category:'Salaries & Wages',description:'Fictional 3 UNITS PMS',quantity:1,unit_amount:amount,payment_method:'Fund:'+account});
 const save=(items,request=crypto.randomUUID(),branch=ids.branch)=>scalar('select bwc_funds_record_expenses($1,$2,$3)',[branch,request,JSON.stringify(items)]);
 const data=async()=>{const r={};for(const table of ['bwc_fund_accounts','bwc_fund_entries','bwc_fund_requests','bwc_fund_expense_links','expenses','cash_transactions','invoices','invoice_payments','purchase_orders','purchase_order_items','inventory_tracker_materials'])r[table]=await q('select to_jsonb(t) row from '+table+' t order by to_jsonb(t)::text');return r;};
 try{
  await db.exec(`alter table business_memberships add column role text default 'staff';create table profiles(id uuid,full_name text,email text);
   insert into profiles values('${ids.user}','Owner','owner@example.invalid'),('${ids.staff}','Staff','staff@example.invalid');
   insert into business_memberships(business_id,user_id,status,permissions,role) values('${ids.business}','${ids.user}','active','{}','owner');`);
  for(const file of ['104_purchase_order_cash_categories.sql','106_cash_funds.sql','107_cash_fund_connections.sql','109_cash_fund_retry_safe_receipts.sql','118_received_po_edit.sql','119_received_po_remove_items.sql'])await db.exec(read(file));
  for(const branch of [ids.branch,ids.other])await db.query('insert into bwc_fund_workspaces(branch_id,business_id,active) values($1,$2,true)',[branch,ids.business]);
  for(const [kind,name] of [['person','Harry'],['person','Dexter'],['bank','CIB'],['cih','CIH'],['petty','Petty Cash']]){
   const id=await scalar("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date) values($1,$2,$3,$4,'2026-11-26') returning id",[ids.branch,kind,name,name==='Harry'?33597:100]);
   if(name==='Harry')harry=id;else if(name==='Dexter')dexter=id;else if(kind==='bank')bank=id;else if(kind==='cih')cih=id;else petty=id;
  }
  otherHarry=await scalar("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date) values($1,'person','Harry',100,'2026-11-26') returning id",[ids.other]);
  for(const [date,amount] of [['2026-12-02',-21654],['2026-12-04',20014],['2026-12-05',-31120],['2026-12-07',28444]])await db.query("insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor) values($1,$2,$3,'QA','Fictional fixture',$4,$5)",[harry,date,amount,'qa:'+date,ids.user]);
  const originalSpend=await scalar("select pg_get_functiondef('bwc_fund_require_spend(uuid,uuid,numeric,date)'::regprocedure)");
  await t.test('migration changes no existing money/records, enables nobody, preserves PO trigger and original transfer guard',async()=>{
   const before=await data();await db.exec(read('120_named_fund_negative_expenses.sql'));assert.deepEqual(await data(),before);
   assert.equal(await scalar("select pg_get_functiondef('bwc_fund_require_spend(uuid,uuid,numeric,date)'::regprocedure)"),originalSpend);
   assert.match(await scalar("select pg_get_functiondef('bwc_fund_sync_expense()'::regprocedure)"),/bwc_po_edit_context/);
   assert.equal(Number(await scalar('select count(*) from bwc_fund_expense_policies')),0);
   await assert.rejects(save([item(harry)]),/ledger negative/);assert.deepEqual(await data(),before);
  });
  await db.query('insert into bwc_fund_expense_policies(account_id,business_id,branch_id,allow_negative,approved_by,reason) values($1,$2,$3,true,$4,$5)',[harry,ids.business,ids.branch,ids.user,'Explicit owner approval for expenses only while historical cash-ins are reconciled.']);
  await t.test('approved 14367 backdated receipt posts once, preserves dates/opening and leaves every other fund alone',async()=>{
   const opening=await q('select * from bwc_fund_accounts order by id'),others=await Promise.all([bank,cih,petty,dexter].map(balance));
   assert.equal(await balance(harry),29281);const request=crypto.randomUUID(),input=[item(harry)];
   await db.exec('set role authenticated');const result=await save(input,request);assert.deepEqual(await save(input,request),result);
   await assert.rejects(save([item(harry,1)],request),/different inputs/);await db.exec('reset role');
   assert.equal(await balance(harry),14914);assert.deepEqual(await q('select * from bwc_fund_accounts order by id'),opening);
   assert.deepEqual(await Promise.all([bank,cih,petty,dexter].map(balance)),others);
   assert.equal(Number(await scalar('select count(*) from bwc_fund_entries where source_key like $1',['expense:'+result[0].id+':%'])),1);
   assert.equal(await scalar('select expense_date::text from expenses where id=$1',[result[0].id]),'2026-12-03');
   const ledger=await scalar('select bwc_funds_ledger($1,$2)',[ids.branch,harry]);assert.equal(ledger.find(r=>r.entry_date==='2026-12-05').balance,-13530);
  });
  await t.test('current negative expense balances are allowed only on this account, not just historical ones',async()=>{
   await save([item(harry,20000,'2026-12-08')]);assert.equal(await balance(harry),-5086);
   for(const account of [dexter,bank,cih,petty])await assert.rejects(save([item(account,101)]),/Insufficient/);
   await assert.rejects(save([item(otherHarry,101)],crypto.randomUUID(),ids.other),/Insufficient/);
  });
  await t.test('transfers still reject insufficient/historically negative funds; no cash is manufactured',async()=>{
   const before=await data();await assert.rejects(scalar('select bwc_funds_mutate($1,$2,$3,$4)',[ids.branch,crypto.randomUUID(),'transfer',JSON.stringify({from:harry,to:cih,amount:1,date:'2026-12-08',reference:'QA-only-transfer',confirmed:true})]),/Insufficient/);
   assert.deepEqual(await data(),before);
  });
  await t.test('opening date, invalid amount, branch and archived-source checks remain in force',async()=>{
   await assert.rejects(save([item(harry,1,'2026-11-25')]),/opening/);
   for(const amount of [0,-1,'NaN','Infinity',1.001])await assert.rejects(save([item(harry,amount)]));
   await assert.rejects(save([item(harry,1)],crypto.randomUUID(),ids.other),/active payment source/);
   await db.query('update bwc_fund_accounts set archived=true where id=$1',[harry]);await assert.rejects(save([item(harry,1)]),/active payment source/);
   await db.query('update bwc_fund_accounts set archived=false where id=$1',[harry]);
  });
  await t.test('receipt with invalid later item rolls back earlier negative expense, ledger and retry request',async()=>{
   const before=await data();await assert.rejects(save([item(harry,50),item(dexter,101)]),/Insufficient/);assert.deepEqual(await data(),before);
  });
  await t.test('correction reverses old amount and deducts new amount once; deletion retains reversal history',async()=>{
   const before=await balance(harry),result=await save([item(harry,25)]),id=result[0].id;
   await db.query('update expenses set unit_amount=40 where id=$1',[id]);assert.equal(await balance(harry),before-40);
   await db.query('delete from expenses where id=$1',[id]);assert.equal(await balance(harry),before);
   assert.equal(await scalar('select voided from bwc_fund_expense_links where expense_id=$1',[id]),true);
  });
  await t.test('staff still needs expense edit access; no browser can write policy or invoke private helper',async()=>{
   await db.exec(`select set_config('test.user','${ids.staff}',false);set role authenticated;`);
   await assert.rejects(save([item(harry,1)]),/Expenses edit access/);
   for(const sql of ['select * from bwc_fund_expense_policies',"update bwc_fund_expense_policies set allow_negative=true","select bwc_fund_require_expense_spend('"+harry+"','"+ids.branch+"',1,'2026-12-03')"])await assert.rejects(q(sql),/permission denied/);
   const s=await scalar('select bwc_funds_snapshot($1)',[ids.branch]);assert.equal(s.accounts.find(a=>a.id===harry).allow_negative_expenses,true);assert.equal(s.accounts.find(a=>a.id===bank).balance,null);assert.equal(s.accounts.find(a=>a.id===bank).allow_negative_expenses,false);
   await db.exec('reset role');
   await db.exec(`create or replace function can_manage_expense_branch(uuid,uuid) returns boolean language sql stable as $$select is_business_owner($1) or (auth.uid()='${ids.staff}' and $2='${ids.branch}')$$;set role authenticated;`);
   await save([item(harry,1)]);await db.exec("reset role;select set_config('test.user','',false);");
   await db.exec('set role anon');await assert.rejects(save([item(harry,1)]),/permission denied/);await db.exec('reset role');
  });
  await t.test('disabled/mismatched policy cannot bypass funds validation; a non-person policy has no effect',async()=>{
   await db.query('update bwc_fund_expense_policies set allow_negative=false where account_id=$1',[harry]);await assert.rejects(save([item(harry,1)]),/Insufficient/);
   await db.query('update bwc_fund_expense_policies set allow_negative=true,branch_id=$2 where account_id=$1',[harry,ids.other]);await assert.rejects(save([item(harry,1)]),/Insufficient/);
   await db.query('insert into bwc_fund_expense_policies(account_id,business_id,branch_id,allow_negative,approved_by,reason) values($1,$2,$3,true,$4,$5)',[bank,ids.business,ids.branch,ids.user,'Fictional invalid bank policy for guard test']);await assert.rejects(save([item(bank,101)]),/Insufficient/);
  });
 }finally{await db.close();}
});
