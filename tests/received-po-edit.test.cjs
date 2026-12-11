const {test}=require('node:test'),assert=require('node:assert/strict');
const {setupPO,ids}=require('./helpers/po-connected-db.cjs');
test('received PO edits keep Expenses, stock and cash aligned without receiving twice',{skip:!process.env.BWC_PGLITE_PATH},async t=>{
 const {db,q,scalar,read}=await setupPO();let serial=0,a,b,legacy,cashLegacy;
 const make=async(source,items)=>{const saved=await scalar('select save_tracker_purchase_order($1,$2,$3,$4,$5,$6,$7)',[ids.business,ids.branch,crypto.randomUUID(),null,null,JSON.stringify({po_number:String(++serial),supplier_name:'QA Supplier',order_date:'2026-11-28',payment_method:source}),JSON.stringify(items||[{description:'Liha 120',category:'Parts & Materials',quantity:5,unit_cost:12}])]);await db.query("update purchase_orders set status='Approved' where id=$1",[saved.order_id]);const p=await scalar('select purchase_order_receive_preview($1,$2,$3)',[ids.business,ids.branch,saved.order_id]);await scalar('select receive_purchase_order_to_tracker($1,$2,$3,$4,$5,$6)',[ids.business,ids.branch,saved.order_id,p.revision,'OR-'+serial,JSON.stringify(p.order.purchase_order_items.map(i=>i.destination_kind==='basecoat'?{item_id:i.id,destination_kind:'basecoat',vehicle_id:i.vehicle_id}:{item_id:i.id,material_id:ids.material,material_name:'Liha 120',stock_unit:'1PC',quantity:i.quantity}))]);return saved.order_id;};
 const preview=id=>scalar('select bwc_received_po_preview($1,$2,$3)',[ids.business,ids.branch,id]);
 const payload=p=>({header:{...p.order,receipt_number:p.receipt_number,expense_date:p.links[0].expense.expense_date},lines:p.order.purchase_order_items.map(i=>{const r=p.links.find(r=>r.purchase_order_item_id===i.id);return {item_id:i.id,description:i.description,category:i.category,quantity:Number(i.quantity),unit_cost:Number(i.unit_cost),material_id:r.material_id,stock_quantity:Number(r.stock_quantity),vehicle_id:i.vehicle_id,mix_reference:i.mix_reference};})});
 const edit=(p,d=payload(p),request=crypto.randomUUID(),branch=ids.branch)=>scalar('select bwc_edit_received_po($1,$2,$3,$4,$5,$6,$7,$8,$9)',[ids.business,branch,p.order.id,request,p.edit_revision,JSON.stringify(d.header),JSON.stringify(d.lines),'QA documented original encoding correction',true]);
 const snapshot=()=>q("select (select jsonb_agg(to_jsonb(x) order by id) from expenses x) expenses,(select jsonb_agg(to_jsonb(x) order by id) from inventory_tracker_materials x) materials,(select jsonb_agg(to_jsonb(x) order by id) from bwc_fund_entries x) entries,(select jsonb_agg(to_jsonb(x) order by id) from purchase_orders x) orders");
 try{
  await db.exec(read('104_purchase_order_cash_categories.sql'));
  legacy=await make('Authorized Manager');
  await db.query("insert into cash_transactions(business_id,branch_id,cash_account,direction,amount,transaction_date,created_by) values($1,$2,'Petty Cash','In',1000,current_date,$3)",[ids.business,ids.branch,ids.user]);cashLegacy=await make('Petty Cash');
  for(const n of ['106_cash_funds.sql','107_cash_fund_connections.sql','109_cash_fund_retry_safe_receipts.sql'])await db.exec(read(n));
  await db.query('insert into bwc_fund_workspaces(branch_id,business_id,active) values($1,$2,true)',[ids.branch,ids.business]);
  a=await scalar("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date) values($1,'person','Dexter',10000,'2026-11-25') returning id",[ids.branch]);
  b=await scalar("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date) values($1,'person','Harry',2000,'2026-11-26') returning id",[ids.branch]);
  await db.query("insert into bwc_fund_accounts(branch_id,kind,name,opening_date) values($1,'petty','Petty Cash','2026-11-25')",[ids.branch]);
  const before=await snapshot();await db.exec(read('118_received_po_edit.sql'));assert.deepEqual(await snapshot(),before);
  await t.test('connected source, quantity, description, category, dates and price update atomically with same receipt/expense IDs',async()=>{
   const po=await make('Fund:'+a),p=await preview(po),d=payload(p),id=crypto.randomUUID(),stock=Number(await scalar('select quantity from inventory_tracker_materials where id=$1',[ids.material]));
   d.header.supplier_name='QA supplier corrected';d.header.payment_method='Fund:'+b;d.header.expense_date='2026-11-28';d.lines[0].quantity=7;d.lines[0].stock_quantity=7;d.lines[0].unit_cost=15;d.lines[0].description='Corrected Liha 120';d.lines[0].category='Cost of Sales';
   const saved=await edit(p,d,id);assert.equal(Number(saved.total),105);assert.deepEqual(await edit(p,d,id),saved);await assert.rejects(edit(p,d),/changed/);
   const after=await preview(po);assert.equal(after.order.status,'Received');assert.equal(after.links[0].expense_id,p.links[0].expense_id);assert.equal(after.links[0].expense.expense_date,'2026-11-28');assert.equal(after.links[0].expense.supplier_name,'QA supplier corrected');assert.equal(Number(await scalar('select quantity from inventory_tracker_materials where id=$1',[ids.material])),stock+2);
   assert.equal(Number(await scalar('select bwc_fund_balance($1)',[a])),10000);assert.equal(Number(await scalar('select bwc_fund_balance($1)',[b])),1895);
   assert.equal(Number(await scalar('select count(*) from purchase_order_receipts where purchase_order_id=$1',[po])),1);
   await assert.rejects(db.query("update purchase_orders set payment_method='Fund:'||$1 where id=$2",[a,po]),/read-only/);
   await assert.rejects(db.query('update purchase_order_items set quantity=1 where purchase_order_id=$1',[po]),/read-only/);
  });
  await t.test('legacy Authorized Manager may be corrected and explicitly assigned without inventing an old cash refund',async()=>{
   let p=await preview(legacy),d=payload(p);d.lines[0].unit_cost=13;await edit(p,d);assert.equal(Number(await scalar('select bwc_fund_balance($1)',[a])),10000);
   p=await preview(legacy);d=payload(p);d.header.payment_method='Fund:'+a;d.header.expense_date='2026-11-28';await edit(p,d);assert.equal(Number(await scalar('select bwc_fund_balance($1)',[a])),9935);
  });
  await t.test('legacy petty-cash original row is retained and offset once when changing source',async()=>{
   const p=await preview(cashLegacy),d=payload(p),before=await q('select * from cash_transactions order by id');d.header.payment_method='Fund:'+a;d.header.expense_date='2026-11-28';await edit(p,d);assert.deepEqual(await q('select * from cash_transactions order by id'),before);
   assert.equal(Number(await scalar("select bwc_fund_balance(id) from bwc_fund_accounts where kind='petty'")),1000);assert.equal(Number(await scalar('select bwc_fund_balance($1)',[a])),9875);
  });
  await t.test('insufficient funds, bad stock, missing items, foreign source and wrong branch roll back all effects',async()=>{
   const p=await preview(legacy),base=payload(p),before=await snapshot();
   for(const mutate of [d=>{d.lines=[]},d=>{d.lines[0].quantity=-1},d=>{d.header.payment_method='Fund:'+ids.other},d=>{d.lines[0].unit_cost=999999},d=>{d.lines[0].stock_quantity=-5}]){const d=structuredClone(base);mutate(d);await assert.rejects(edit(p,d));assert.deepEqual(await snapshot(),before);}
   await assert.rejects(edit(p,base,crypto.randomUUID(),ids.other));assert.deepEqual(await snapshot(),before);
   await db.query("select set_config('test.user',$1,false)",[ids.staff]);await db.exec('set role authenticated');await assert.rejects(preview(legacy),/Only the owner/);await assert.rejects(edit(p),/Only the owner/);await db.exec('reset role');await db.query("select set_config('test.user',$1,false)",[ids.user]);
  });
  await t.test('basecoat unit, volume and price can be corrected before use; saved usage is protected',async()=>{
   const po=await make('Fund:'+a,[{description:'Basecoat',category:'Cost of Sales',quantity:1,unit_cost:300,destination_kind:'basecoat',vehicle_id:ids.unit,basecoat_ml:250}]);let p=await preview(po),d=payload(p);d.lines[0].stock_quantity=300;d.lines[0].unit_cost=350;await edit(p,d);p=await preview(po);assert.equal(Number(p.links[0].batch.volume_ml),300);assert.equal(Number(p.links[0].batch.purchase_cost),350);
   await db.query('update inventory_tracker_basecoat_batches set used_ml=100,used_cost=116.67 where id=$1',[p.links[0].basecoat_batch_id]);p=await preview(po);d=payload(p);d.lines[0].unit_cost=400;const before=await snapshot();await assert.rejects(edit(p,d),/Basecoat already used/);assert.deepEqual(await snapshot(),before);
   d=payload(p);d.lines[0].description='Basecoat label correction';await edit(p,d);assert.equal(Number((await preview(po)).links[0].batch.used_cost),116.67);
  });
  await t.test('authenticated owner can correct without private-table grants; a later retry cannot refund again',async()=>{
   const p=await preview(legacy),d=payload(p),id=crypto.randomUUID();d.header.notes='QA owner authenticated correction';
   await db.exec('set role authenticated');const result=await edit(p,d,id);assert.equal(result.ok,true);assert.deepEqual(await edit(p,d,id),result);
   await assert.rejects(q('select * from bwc_received_po_edits'),/permission denied/);await db.exec('reset role;set role anon');await assert.rejects(preview(legacy),/permission denied/);await db.exec('reset role');
  });
  await t.test('each change has retained before/after snapshots and no context remains usable after completion',async()=>{
   assert.equal(Number(await scalar('select count(*) from bwc_received_po_edits where result is null or after_state is null')),0);
   assert.equal(await scalar('select bwc_po_edit_context($1)',[legacy]),false);
   const p=await preview(legacy);await assert.rejects(db.query("update expenses set description='Direct bypass' where id=$1",[p.links[0].expense_id]),/linked/);
  });
 }finally{await db.close()}
});
