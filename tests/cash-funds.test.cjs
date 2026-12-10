const {test}=require('node:test');
const assert=require('node:assert/strict');
const {setupPO,ids}=require('./helpers/po-connected-db.cjs');
for(const syncVariant of ['original','live-upsert']) test('cash funds ('+syncVariant+'): real PostgreSQL privacy, money and history protections',{skip:!process.env.BWC_PGLITE_PATH},async t=>{
 const {db,q,scalar,read}=await setupPO();
 const call=(action,input,id=crypto.randomUUID())=>scalar('select bwc_funds_mutate($1,$2,$3,$4)',[ids.branch,id,action,JSON.stringify(input)]);
 const snapshot=()=>scalar('select bwc_funds_snapshot($1)',[ids.branch]);
 const balance=id=>scalar('select bwc_fund_balance($1)',[id]);
 let bank,cih,petty,person;
 try{
  await db.exec(`alter table business_memberships add column role text default 'staff';create table profiles(id uuid,full_name text,email text);
   insert into profiles values('${ids.user}','Owner','owner@example.invalid'),('${ids.staff}','Staff','staff@example.invalid');
   insert into business_memberships(business_id,user_id,status,permissions,role) values('${ids.business}','${ids.user}','active','{}','owner');
   insert into cash_transactions(business_id,branch_id,cash_account,direction,amount,transaction_date,created_by)
   values('${ids.business}','${ids.branch}','CIB','In',8000,'2026-12-03','${ids.user}'),('${ids.business}','${ids.branch}','Petty Cash','In',392,'2026-12-03','${ids.user}');`);
  const before=await q('select * from cash_transactions order by id');
  await db.exec(read('106_cash_funds.sql'));
  await t.test('install is additive and does not activate or seed financial records',async()=>{assert.deepEqual(await q('select * from cash_transactions order by id'),before);assert.deepEqual(await snapshot(),{enabled:false})});
  await db.query('insert into bwc_fund_workspaces(branch_id,business_id,active,years) values($1,$2,true,ARRAY[2026])',[ids.branch,ids.business]);
  for(const [kind,name,amount] of [['bank','CIB · Cash in Bank',200000],['cih','CIH · Cash in Hand',0],['petty','Petty Cash',0]])await db.query("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date,opening_reference) values($1,$2,$3,$4,'2026-12-04','Fixture setup')",[ids.branch,kind,name,amount]);
  let s=await snapshot();bank=s.accounts.find(a=>a.kind==='bank').id;cih=s.accounts.find(a=>a.kind==='cih').id;petty=s.accounts.find(a=>a.kind==='petty').id;
  await t.test('legacy CIH/petty balances are read, never duplicated',async()=>{assert.equal(Number(await balance(cih)),8000);assert.equal(Number(await balance(petty)),392);assert.deepEqual(await q('select * from cash_transactions order by id'),before)});
  await t.test('add holder with opening and one exclusive digital default',async()=>{await call('holder_add',{name:'Receiver A',amount:'15345',date:'2026-12-04',reference:'Verified opening',confirmed:true,digital_default:true});s=await snapshot();person=s.accounts.find(a=>a.kind==='person').id;assert.equal(Number(await balance(person)),15345);await assert.rejects(call('holder_add',{name:'Receiver B',amount:'0',date:'2026-12-04',reference:'Zero opening',confirmed:true,digital_default:true}),/Unassign/);assert.equal((await snapshot()).accounts.filter(a=>a.kind==='person').length,1)});
  await t.test('transfer posts equal debit/credit exactly once on retry',async()=>{const id=crypto.randomUUID(),input={from:cih,to:person,amount:'1000',date:'2026-12-04',reference:'HANDOVER-1',confirmed:true};const r=await call('transfer',input,id);assert.deepEqual(await call('transfer',input,id),r);assert.equal(Number(await balance(cih)),7000);assert.equal(Number(await balance(person)),16345);await assert.rejects(call('transfer',{...input,amount:1001},id),/different inputs/);await assert.rejects(call('transfer',input),/already recorded/)});
  await t.test('failed transfers and false confirmations roll back everything',async()=>{const count=await scalar('select count(*) from bwc_fund_entries');await assert.rejects(call('transfer',{from:cih,to:person,amount:9000,date:'2026-12-04',reference:'OVERSPEND',confirmed:true}),/Insufficient/);await assert.rejects(call('transfer',{from:cih,to:person,amount:1,date:'2026-12-04',reference:'NO CONFIRM'}),/Confirm/);assert.equal(await scalar('select count(*) from bwc_fund_entries'),count)});
  await t.test('used openings and nonzero/default names cannot be removed',async()=>{const a=(await snapshot()).accounts.find(a=>a.id===person);await assert.rejects(call('opening',{account:person,version:a.version,amount:1,date:'2026-12-04',reference:'Edit opening',confirmed:true}),/locked/);await assert.rejects(call('archive',{account:person,version:a.version}),/zero-balance/)});
  await t.test('zero opening can be changed before activity, without additive duplicate',async()=>{let a=(await snapshot()).accounts.find(a=>a.id===bank);await call('opening',{account:bank,version:a.version,amount:210000,date:'2026-12-04',reference:'Recount bank opening',confirmed:true});assert.equal(Number(await balance(bank)),210000);a=(await snapshot()).accounts.find(a=>a.id===bank);await call('opening',{account:bank,version:a.version,amount:200000,date:'2026-12-04',reference:'Confirmed bank opening',confirmed:true});assert.equal(Number(await balance(bank)),200000)});
  await t.test('yearly sharing has exact splits, immutable approved amounts and no draft cash out',async()=>{s=await snapshot();const holders=[{id:'a',name:'Dexter',bps:6000},{id:'b',name:'Harry',bps:2500},{id:'c',name:'Wilbert',bps:1500}];await call('shareholders',{revision:s.revision,holders});await call('sharing_save',{month:'2026-11-01',amount:100000,revision:0});s=await snapshot();const d=s.bank.sharing[0];assert.deepEqual(d.allocations.map(x=>x.amount),[60000,25000,15000]);assert.equal(Number(await balance(bank)),200000);await call('sharing_approve',{month:'2026-11-01',revision:d.revision,date:'2026-12-04',reference:'SHARE-NOV',confirmed:true});assert.equal(Number(await balance(bank)),100000);await assert.rejects(call('sharing_approve',{month:'2026-11-01',revision:d.revision,date:'2026-12-04',reference:'SHARE-NOV-AGAIN',confirmed:true}),/already approved/);s=await snapshot();await call('shareholders',{revision:s.revision,holders:[{id:'a',name:'Renamed',bps:10000}]});assert.deepEqual((await snapshot()).bank.sharing[0].allocations.map(x=>x.amount),[60000,25000,15000]);const rounding=await scalar('select bwc_fund_split(0.01,$1)',[JSON.stringify(holders)]);assert.equal(rounding.reduce((sum,x)=>sum+Number(x.amount),0),0.01)});
  await t.test('contingency is only an allocation; new years keep earlier records',async()=>{await call('contingency',{month:'2026-11-01',amount:30000,revision:0});s=await snapshot();await call('contingency',{month:'2026-11-01',amount:31000,revision:s.bank.contingency[0].revision});await call('year',{year:2027});assert.equal(Number(await balance(bank)),100000);s=await snapshot();assert.deepEqual(s.bank.years,[2026,2027]);assert.equal(s.bank.contingency.length,1);assert.equal(s.bank.contingency[0].amount,31000);assert.equal(s.bank.sharing[0].amount,100000)});
  await t.test('non-owner receives no bank balance, opening, private sheets or direct-table access',async()=>{await db.exec(`select set_config('test.user','${ids.staff}',false);set role authenticated;`);s=await snapshot();assert.equal(s.owner,false);assert.equal(s.bank_visible,false);assert.equal(s.bank,undefined);assert.equal(s.accounts.find(a=>a.kind==='bank').balance,null);assert.equal(s.accounts.find(a=>a.kind==='bank').opening_amount,null);for(const table of ['bwc_fund_entries','bwc_fund_accounts','bwc_fund_requests','bwc_fund_sharing'])await assert.rejects(q('select * from '+table),/permission denied/);await assert.rejects(scalar('select bwc_funds_ledger($1,$2)',[ids.branch,bank]),/private/);await assert.rejects(call('year',{year:2028}),/owner/);await db.exec("reset role;select set_config('test.user','',false);")});
  await t.test('viewer approval is branch-specific and never gives write permission',async()=>{s=await snapshot();await call('viewers',{revision:s.revision,users:[ids.staff]});await db.exec(`select set_config('test.user','${ids.staff}',false);set role authenticated;`);s=await snapshot();assert.equal(s.bank_visible,true);assert.equal(s.accounts.find(a=>a.kind==='bank').balance,100000);await assert.rejects(call('contingency',{month:'2026-12-01',amount:1,revision:0}),/owner/);await assert.rejects(scalar('select bwc_funds_snapshot($1)',[ids.other]),/not available/);await db.exec("reset role;select set_config('test.user','',false);")});
  await t.test('anonymous cannot call either read or write RPC',async()=>{await db.exec('set role anon');await assert.rejects(snapshot(),/permission denied/);await assert.rejects(call('year',{year:2028}),/permission denied/);await db.exec('reset role')});
  await t.test('all old cash rows are byte-for-byte unchanged after new activity',async()=>assert.deepEqual(await q('select * from cash_transactions order by id'),before));

  await t.test('named deposits and withdrawals conserve funds and appear on both ledgers once',async()=>{
   const startBank=Number(await balance(bank)),startPerson=Number(await balance(person)),startCIH=await balance(cih),startPetty=await balance(petty);
   const expenseCount=await scalar('select count(*) from expenses'),request=crypto.randomUUID();
   const input={from:person,to:bank,amount:'321.45',date:'2026-12-04',reference:'NAMED-DEPOSIT-1',confirmed:true};
   const result=await call('transfer',input,request);
   assert.deepEqual(await call('transfer',input,request),result);
   assert.equal(Number(await balance(bank)),startBank+321.45);
   assert.equal(Number(await balance(person)),startPerson-321.45);
   const pair=await q('select account_id,amount,reference,description from bwc_fund_entries where request_id=$1 order by amount',[request]);
   assert.equal(pair.length,2);assert.equal(pair.reduce((sum,r)=>sum+Number(r.amount),0),0);
   assert.equal(pair[0].account_id,person);assert.equal(pair[1].account_id,bank);
   const withdrawal=crypto.randomUUID();
   await call('transfer',{from:bank,to:person,amount:'123.45',date:'2026-12-04',reference:'NAMED-WITHDRAWAL-1',confirmed:true},withdrawal);
   assert.equal(Number(await balance(bank)),startBank+198);
   assert.equal(Number(await balance(person)),startPerson-198);
   for(const id of [person,bank]){
    const rows=await scalar('select bwc_funds_ledger($1,$2)',[ids.branch,id]);
    const deposit=rows.find(r=>r.reference==='NAMED-DEPOSIT-1'),withdraw=rows.find(r=>r.reference==='NAMED-WITHDRAWAL-1');
    assert.equal(Number(deposit.amount),id===person?-321.45:321.45);
    assert.equal(Number(withdraw.amount),id===person?123.45:-123.45);
   }
   assert.equal(await balance(cih),startCIH);assert.equal(await balance(petty),startPetty);
   assert.equal(await scalar('select count(*) from expenses'),expenseCount);
   assert.deepEqual(await q('select * from cash_transactions order by id'),before);
  });
  await t.test('expense editor may deposit a named fund but cannot withdraw or learn bank balance',async()=>{
   const current=await snapshot();await call('viewers',{revision:current.revision,users:[]});
   await db.exec(`create or replace function can_manage_expense_branch(uuid,uuid) returns boolean language sql stable as $fn$select is_business_owner($1) or (auth.uid()='${ids.staff}'::uuid and $2='${ids.branch}'::uuid)$fn$;`);
   const startBank=Number(await balance(bank)),startPerson=Number(await balance(person)),count=await scalar('select count(*) from bwc_fund_entries');
   try{
    await db.exec(`select set_config('test.user','${ids.staff}',false);set role authenticated;`);
    const staffState=await snapshot();assert.equal(staffState.bank_visible,false);
    assert.equal(staffState.accounts.find(a=>a.id===bank).balance,null);
    assert.equal(staffState.accounts.find(a=>a.id===person).can_spend,true);
    assert.equal(staffState.accounts.find(a=>a.id===bank).can_spend,false);
    await assert.rejects(call('transfer',{from:bank,to:person,amount:10,date:'2026-12-04',reference:'STAFF-WITHDRAW-DENIED',confirmed:true}),/Only the owner/);
    await call('transfer',{from:person,to:bank,amount:10,date:'2026-12-04',reference:'STAFF-DEPOSIT-OK',confirmed:true});
    await assert.rejects(scalar('select bwc_funds_ledger($1,$2)',[ids.branch,bank]),/private/);
    assert.equal((await snapshot()).accounts.find(a=>a.id===bank).balance,null);
   }finally{await db.exec("reset role;select set_config('test.user','',false);create or replace function can_manage_expense_branch(uuid,uuid) returns boolean language sql stable as $fn$select is_business_owner($1)$fn$;")}
   assert.equal(Number(await balance(bank)),startBank+10);assert.equal(Number(await balance(person)),startPerson-10);
   assert.equal(await scalar('select count(*) from bwc_fund_entries'),count+2);
  });
  await t.test('invalid named-bank transfers never leave a one-sided movement',async()=>{
   const count=await scalar('select count(*) from bwc_fund_entries'),amount=await balance(person);
   for(const patch of [{amount:9999999},{date:'2026-12-03'},{to:person},{to:crypto.randomUUID()},{confirmed:false}]){
    await assert.rejects(call('transfer',{from:person,to:bank,amount:10,date:'2026-12-04',reference:'INVALID-NAMED-TRANSFER',confirmed:true,...patch}));
    assert.equal(await scalar('select count(*) from bwc_fund_entries'),count);
    assert.equal(await balance(person),amount);
   }
  });
  await db.exec(read('104_purchase_order_cash_categories.sql'));
  if(syncVariant==='live-upsert')await db.exec(`create unique index cash_transactions_branch_source_test on cash_transactions(branch_id,source_key);create or replace function public.sync_invoice_payment_cash(p_invoice_id uuid,p_branch_id uuid) returns jsonb language plpgsql security definer set search_path=public as $fn$
  declare v_invoice public.invoices%rowtype;v_rows integer;begin
  select * into v_invoice from public.invoices where id=p_invoice_id and branch_id=p_branch_id for update;
  if not found then raise exception 'Invoice was not found in the selected branch.';end if;
  if auth.uid() is not null and not public.can_manage_invoice_branch(v_invoice.business_id,p_branch_id) then raise exception 'You do not have permission to update invoice payments in this branch.';end if;
  delete from public.cash_transactions c where c.business_id=v_invoice.business_id and c.branch_id=p_branch_id and (c.source_key='invoice-cash:'||v_invoice.id::text or (c.source_key like 'invoice-payment-cash:'||v_invoice.id::text||':%' and not exists(select 1 from public.invoice_payments p where p.invoice_id=v_invoice.id and lower(trim(p.payment_method))='cash' and c.source_key='invoice-payment-cash:'||v_invoice.id::text||':'||p.id::text)));
  insert into public.cash_transactions(business_id,branch_id,cash_account,direction,amount,transaction_date,source_key,reference_number,notes,created_by)
  select v_invoice.business_id,p_branch_id,'CIB','In',p.amount,p.payment_date,'invoice-payment-cash:'||v_invoice.id::text||':'||p.id::text,'INV-'||lpad(v_invoice.invoice_number::text,5,'0'),'Cash payment for invoice - '||coalesce(v_invoice.client_name,'Client'),p.created_by
  from public.invoice_payments p where p.invoice_id=v_invoice.id and p.business_id=v_invoice.business_id and p.branch_id=p_branch_id and lower(trim(p.payment_method))='cash'
  on conflict(branch_id,source_key) do update set amount=excluded.amount,transaction_date=excluded.transaction_date where cash_transactions.amount is distinct from excluded.amount or cash_transactions.transaction_date is distinct from excluded.transaction_date;
  get diagnostics v_rows=row_count;return jsonb_build_object('ok',true,'cash_records_synced',v_rows);end;$fn$;`);
  await db.exec(read('107_cash_fund_connections.sql'));
  const invoice=await scalar(`insert into invoices(business_id,branch_id,client_name,contact_number,client_address,vehicle_make,vehicle_year_model,vehicle_color,plate_number,invoice_date,assigned_admin,payment_method,client_source,total_amount,created_by)
   values($1,$2,'QA client','000','QA','TEST','2026','WHITE','TEST','2026-12-04','QA','Cash','Test',10000,$3) returning id`,[ids.business,ids.branch,ids.user]);
  const payment=(method,amount=100)=>scalar("insert into invoice_payments(invoice_id,business_id,branch_id,payment_date,amount,payment_method,created_by) values($1,$2,$3,'2026-12-04',$4,$5,$6) returning id",[invoice,ids.business,ids.branch,amount,method,ids.user]);
  await t.test('future cash is posted atomically once; legacy sync cannot duplicate it',async()=>{const b=Number(await balance(cih));await payment('Cash');assert.equal(Number(await balance(cih)),b+100);await scalar('select sync_invoice_payment_cash($1,$2)',[invoice,ids.branch]);assert.equal(Number(await balance(cih)),b+100);assert.deepEqual(await q('select * from cash_transactions order by id'),before)});
  await t.test('all four digital methods use the one named receiver and preserve history',async()=>{const b=Number(await balance(person));for(const method of ['Online banking','GCash','Maya','Credit card'])await payment(method);assert.equal(Number(await balance(person)),b+400);const routed=await scalar('select payment_id from bwc_fund_payment_routes where account_id=$1 limit 1',[person]);await assert.rejects(db.query('update invoice_payments set amount=1 where id=$1',[routed]),/saved cash destination/);await assert.rejects(db.query('delete from invoice_payments where id=$1',[routed]),/saved cash destination/)});
  await t.test('a pending check does not increase bank; clearing posts it once',async()=>{const b=Number(await balance(bank)),id=await payment('Check',250);assert.equal(Number(await balance(bank)),b);const args=[ids.branch,id,'2026-12-04','BANK-CHECK-1',true];await scalar('select bwc_funds_clear_check($1,$2,$3,$4,$5)',args);await scalar('select bwc_funds_clear_check($1,$2,$3,$4,$5)',args);assert.equal(Number(await balance(bank)),b+250)});
  await t.test('expense amount and source save atomically with its immutable source name',async()=>{const b=Number(await balance(person));const id=await scalar("insert into expenses(business_id,branch_id,expense_date,description,category,quantity,unit_amount,payment_method,created_by) values($1,$2,'2026-12-04','QA expense','Cost of Sales',1,225,$3,$4) returning id",[ids.business,ids.branch,'Fund:'+person,ids.user]);assert.equal(Number(await balance(person)),b-225);assert.equal(await scalar('select cash_fund_name from expenses where id=$1',[id]),'Receiver A');await db.query('update expenses set unit_amount=200 where id=$1',[id]);assert.equal(Number(await balance(person)),b-200);const count=await scalar('select count(*) from expenses');await assert.rejects(db.query("insert into expenses(business_id,branch_id,expense_date,description,category,quantity,unit_amount,payment_method,created_by) values($1,$2,'2026-12-04','Too much','Cost of Sales',1,999999,$3,$4)",[ids.business,ids.branch,'Fund:'+person,ids.user]),/Insufficient/);assert.equal(await scalar('select count(*) from expenses'),count)});
  await t.test('actual PO receive keeps stock/expense links and deducts the chosen fund once',async()=>{const b=Number(await balance(person));const po=await scalar('select save_tracker_purchase_order($1,$2,$3,$4,$5,$6,$7)',[ids.business,ids.branch,crypto.randomUUID(),null,null,JSON.stringify({po_number:'FUND-1',supplier_name:'QA supplier',order_date:'2026-12-04',payment_method:'Fund:'+person}),JSON.stringify([{description:'Liha 120',category:'Cost of Sales',quantity:5,unit_cost:15}])]);await db.query("update purchase_orders set status='Approved' where id=$1",[po.order_id]);const pr=await scalar('select purchase_order_receive_preview($1,$2,$3)',[ids.business,ids.branch,po.order_id]);assert.equal(pr.cash.source,'Receiver A');const args=[ids.business,ids.branch,po.order_id,pr.revision,'QA-PO-RECEIPT',JSON.stringify(pr.order.purchase_order_items.map(i=>({item_id:i.id,material_id:ids.material,material_name:'Liha 120',stock_unit:'1PC',quantity:i.quantity})))];await scalar('select receive_purchase_order_to_tracker($1,$2,$3,$4,$5,$6)',args);assert.equal(Number(await balance(person)),b-75);await scalar('select receive_purchase_order_to_tracker($1,$2,$3,$4,$5,$6)',args);assert.equal(Number(await balance(person)),b-75)});
  await db.exec(`create table payroll_periods(id uuid primary key,business_id uuid,branch_id uuid,status text,issued_at timestamptz);
   create table payslips(id uuid primary key,business_id uuid,branch_id uuid,payroll_period_id uuid,payslip_number text,net_pay numeric,status text,payment_source text,issued_at timestamptz);`);
  await db.exec(read('108_cash_fund_salary.sql'));
  await db.exec(read('109_cash_fund_retry_safe_receipts.sql'));
  await t.test('atomic salary issue deducts once and a failed issue stays approved',async()=>{
   const period=crypto.randomUUID(),slip=crypto.randomUUID(),failed=crypto.randomUUID();
   await db.query("insert into payroll_periods values($1,$2,$3,'approved',null)",[period,ids.business,ids.branch]);
   await db.query("insert into payslips values($1,$2,$3,$4,'QA-SALARY',500,'approved',null,null),($5,$2,$3,$4,'QA-TOO-MUCH',999999,'approved',null,null)",[slip,ids.business,ids.branch,period,failed]);
   const b=Number(await balance(person)),args=[ids.branch,slip,'Fund:'+person,'2026-12-04'];
   await scalar('select bwc_funds_issue_payslip($1,$2,$3,$4)',args);
   await scalar('select bwc_funds_issue_payslip($1,$2,$3,$4)',args);
   assert.equal(Number(await balance(person)),b-500);
   await assert.rejects(scalar('select bwc_funds_issue_payslip($1,$2,$3,$4)',[ids.branch,failed,'Fund:'+person,'2026-12-04']),/Insufficient/);
   assert.equal(await scalar('select status from payslips where id=$1',[failed]),'approved');
   assert.equal(await scalar("select count(*) from expenses where reference_number=$1",['PAYSLIP:'+failed]),0);
  });
  await t.test('installment request is atomic and retry-safe with current balance validation',async()=>{
   const b=Number(await balance(person)),req=crypto.randomUUID(),input={invoice_id:invoice,amount:25,date:'2026-12-04',method:'GCash',reference:'QA-INST'};
   const args=[ids.branch,req,JSON.stringify(input)],r=await scalar('select bwc_funds_record_payment($1,$2,$3)',args);
   assert.deepEqual(await scalar('select bwc_funds_record_payment($1,$2,$3)',args),r);
   assert.equal(Number(await balance(person)),b+25);
   await assert.rejects(scalar('select bwc_funds_record_payment($1,$2,$3)',[ids.branch,req,JSON.stringify({...input,amount:26})]),/different inputs/);
   await assert.rejects(scalar('select bwc_funds_record_payment($1,$2,$3)',[ids.branch,crypto.randomUUID(),JSON.stringify({...input,amount:99999})]),/exceeds/);
   assert.equal(Number(await balance(person)),b+25);
  });
  await t.test('multi-item expense request retries once and rolls back every item on insufficient funds',async()=>{
   const b=Number(await balance(person)),req=crypto.randomUUID(),item={expense_date:'2026-12-04',supplier_name:'QA',receipt_number:'QA-RETRY',category:'Cost of Sales',description:'QA material',quantity:1,unit_amount:25,payment_method:'Fund:'+person};
   const args=[ids.branch,req,JSON.stringify([item,item])],r=await scalar('select bwc_funds_record_expenses($1,$2,$3)',args);
   assert.deepEqual(await scalar('select bwc_funds_record_expenses($1,$2,$3)',args),r);assert.equal(r.length,2);assert.equal(Number(await balance(person)),b-50);
   const count=await scalar('select count(*) from expenses');
   await assert.rejects(scalar('select bwc_funds_record_expenses($1,$2,$3)',[ids.branch,crypto.randomUUID(),JSON.stringify([item,{...item,unit_amount:999999}])]),/Insufficient/);
   assert.equal(await scalar('select count(*) from expenses'),count);assert.equal(Number(await balance(person)),b-50);
  });
  await t.test('late expense encoding keeps the actual date and posts once after newer activity',async()=>{
   const b=Number(await balance(person)),count=await scalar('select count(*) from expenses');
   const item={expense_date:'2026-12-10',supplier_name:'Late-encoding QA',receipt_number:'LATE-NEWER',category:'Salaries & Wages',description:'Fixture only',quantity:1,unit_amount:30,payment_method:'Fund:'+person};
   await scalar('select bwc_funds_record_expenses($1,$2,$3)',[ids.branch,crypto.randomUUID(),JSON.stringify([item])]);
   const late={...item,expense_date:'2026-12-05',receipt_number:'LATE-EARLIER',unit_amount:20};
   const args=[ids.branch,crypto.randomUUID(),JSON.stringify([late])],saved=await scalar('select bwc_funds_record_expenses($1,$2,$3)',args);
   assert.deepEqual(await scalar('select bwc_funds_record_expenses($1,$2,$3)',args),saved);
   assert.equal(Number(await balance(person)),b-50);
   assert.equal(await scalar('select expense_date::text from expenses where id=$1',[saved[0].id]),'2026-12-05');
   assert.equal(await scalar("select entry_date::text from bwc_fund_entries where source_key=$1",['expense:'+saved[0].id+':1']),'2026-12-05');
   assert.equal(await scalar('select count(*) from expenses'),count+2);
   for(const [patch,error] of [[{expense_date:'2026-12-03'},/opening/],[{unit_amount:999999999},/Insufficient/]]){
    await assert.rejects(scalar('select bwc_funds_record_expenses($1,$2,$3)',[ids.branch,crypto.randomUUID(),JSON.stringify([{...late,...patch}])]),error);
    assert.equal(Number(await balance(person)),b-50);assert.equal(await scalar('select count(*) from expenses'),count+2);
   }
  });
  await t.test('new money RPCs deny outsiders and privileged bank spending',async()=>{
   await db.exec(`select set_config('test.user','${ids.staff}',false);set role authenticated;`);
   await assert.rejects(scalar('select bwc_funds_record_expenses($1,$2,$3)',[ids.branch,crypto.randomUUID(),'[]']),/access/);
   await assert.rejects(scalar('select bwc_funds_record_payment($1,$2,$3)',[ids.other,crypto.randomUUID(),'{}']),/access/);
   await db.exec("reset role;select set_config('test.user','',false);");
  });
 }finally{await db.close()}
});
