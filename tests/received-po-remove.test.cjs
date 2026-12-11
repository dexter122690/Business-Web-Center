const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {setupPO,ids}=require('./helpers/po-connected-db.cjs');

test('received PO removal is atomic, audited and restores only the original payment source',{skip:!process.env.BWC_PGLITE_PATH},async t=>{
 const {db,q,scalar,read}=await setupPO();let serial=100,a,b,petty,bank,cih,legacy,legacyPetty,legacyCih;
 const make=async(source,items)=>{
  const saved=await scalar('select save_tracker_purchase_order($1,$2,$3,$4,$5,$6,$7)',[ids.business,ids.branch,crypto.randomUUID(),null,null,JSON.stringify({po_number:String(++serial),supplier_name:'Removal QA',order_date:'2026-11-28',payment_method:source}),JSON.stringify(items||[{description:'Liha 120',category:'Cost of Sales',quantity:5,unit_cost:12}])]);
  await db.query("update purchase_orders set status='Approved' where id=$1",[saved.order_id]);
  const p=await scalar('select purchase_order_receive_preview($1,$2,$3)',[ids.business,ids.branch,saved.order_id]);
  await scalar('select receive_purchase_order_to_tracker($1,$2,$3,$4,$5,$6)',[ids.business,ids.branch,saved.order_id,p.revision,'REMOVE-QA-'+serial,JSON.stringify(p.order.purchase_order_items.map(i=>i.destination_kind==='basecoat'?{item_id:i.id,destination_kind:'basecoat',vehicle_id:i.vehicle_id}:{item_id:i.id,material_id:ids.material,material_name:'Liha 120',stock_unit:'1PC',quantity:i.quantity}))]);return saved.order_id;
 };
 const preview=id=>scalar('select bwc_received_po_preview($1,$2,$3)',[ids.business,ids.branch,id]);
 const payload=p=>({header:{...p.order,receipt_number:p.receipt_number,expense_date:p.links[0]?.expense.expense_date||p.removed_items[0]?.expense_date},lines:p.order.purchase_order_items.map(i=>{const r=p.links.find(r=>r.purchase_order_item_id===i.id);return {item_id:i.id,description:i.description,category:i.category,quantity:Number(i.quantity),unit_cost:Number(i.unit_cost),stock_quantity:Number(r.stock_quantity),material_id:r.material_id,vehicle_id:i.vehicle_id,mix_reference:i.mix_reference,remove:false};})});
 const edit=(p,d,request=crypto.randomUUID(),branch=ids.branch)=>scalar('select bwc_edit_received_po($1,$2,$3,$4,$5,$6,$7,$8,$9)',[ids.business,branch,p.order.id,request,p.edit_revision,JSON.stringify(d.header),JSON.stringify(d.lines),'Incorrect duplicate item on supplier receipt; original deduction cancelled',true]);
 const balance=id=>scalar('select bwc_fund_balance($1)',[id]).then(Number);
 const state=async()=>{const result={};for(const table of ['purchase_orders','purchase_order_items','purchase_order_receipt_lines','expenses','inventory_tracker_materials','inventory_tracker_basecoat_batches','bwc_fund_entries','bwc_fund_expense_links','cash_transactions','bwc_received_po_edits','bwc_received_po_removed_lines'])result[table]=await q('select to_jsonb(t) row from '+table+' t order by to_jsonb(t)::text');return result;};
 try{
  await db.exec(read('104_purchase_order_cash_categories.sql'));
  legacy=await make('Authorized Manager');
  for(const name of ['Petty Cash','CIB'])await db.query("insert into cash_transactions(business_id,branch_id,cash_account,direction,amount,transaction_date,created_by) values($1,$2,$3,'In',1000,current_date,$4)",[ids.business,ids.branch,name,ids.user]);
  legacyPetty=await make('Petty Cash');legacyCih=await make('CIB');
  for(const name of ['106_cash_funds.sql','107_cash_fund_connections.sql','109_cash_fund_retry_safe_receipts.sql','118_received_po_edit.sql'])await db.exec(read(name));
  await db.query('insert into bwc_fund_workspaces(branch_id,business_id,active) values($1,$2,true)',[ids.branch,ids.business]);
  for(const [kind,name] of [['person','Dexter'],['person','Harry'],['petty','Petty Cash'],['bank','CIB'],['cih','CIH']]){
   const id=await scalar("insert into bwc_fund_accounts(branch_id,kind,name,opening_amount,opening_date) values($1,$2,$3,10000,'2026-11-25') returning id",[ids.branch,kind,name]);
   if(name==='Dexter')a=id;else if(name==='Harry')b=id;else if(kind==='petty')petty=id;else if(kind==='bank')bank=id;else cih=id;
  }
  await t.test('installation changes no existing expense, order, inventory or cash records',async()=>{
   const tables=['purchase_orders','purchase_order_items','expenses','inventory_tracker_materials','bwc_fund_entries','cash_transactions'];
   const before=await Promise.all(tables.map(n=>q('select to_jsonb(t) row from '+n+' t order by to_jsonb(t)::text')));
   await db.exec(read('119_received_po_remove_items.sql'));
   assert.deepEqual(await Promise.all(tables.map(n=>q('select to_jsonb(t) row from '+n+' t order by to_jsonb(t)::text'))),before);
  });
  await t.test('remove one item and change remaining quantity/source; original source receives exactly one reversal',async()=>{
   const po=await make('Fund:'+a,[{description:'Liha 120',category:'Cost of Sales',quantity:5,unit_cost:12},{description:'Liha 400',category:'Cost of Sales',quantity:2,unit_cost:15}]),p=await preview(po),d=payload(p),request=crypto.randomUUID();
   const removed=d.lines.find(i=>i.description==='Liha 120'),kept=d.lines.find(i=>i!==removed),oldExpense=p.links.find(r=>r.purchase_order_item_id===removed.item_id).expense_id;
   const ba=await balance(a),bb=await balance(b),stock=Number(await scalar('select quantity from inventory_tracker_materials where id=$1',[ids.material]));
   removed.remove=true;removed.quantity=-99;removed.unit_cost=999; // Removed-row edits never alter its refund.
   d.header.payment_method='Fund:'+b;kept.quantity=3;kept.stock_quantity=3;kept.unit_cost=20;
   await db.exec('set role authenticated');const result=await edit(p,d,request);assert.equal(result.removed_count,1);assert.equal(Number(result.total),60);assert.deepEqual(await edit(p,d,request),result);await db.exec('reset role');
   assert.equal(await balance(a),ba+90);assert.equal(await balance(b),bb-60);assert.equal(Number(await scalar('select quantity from inventory_tracker_materials where id=$1',[ids.material])),stock-4);
   assert.equal(Number(await scalar('select count(*) from expenses where id=$1',[oldExpense])),0);assert.equal(Number(await scalar('select count(*) from purchase_order_items where id=$1',[removed.item_id])),0);
   const after=await preview(po);assert.equal(after.order.purchase_order_items.length,1);assert.equal(after.removed_items.length,1);assert.equal(after.order.status,'Received');assert.equal(after.links[0].expense_id,p.links.find(r=>r.purchase_order_item_id===kept.item_id).expense_id);
   const audit=await scalar('select expense_record from bwc_received_po_removed_lines where item_id=$1',[removed.item_id]);assert.equal(audit.id,oldExpense);assert.equal(Number(audit.unit_amount),12);
   const before=await state();await assert.rejects(edit(p,d),/changed/);assert.deepEqual(await state(),before);
  });
  await t.test('all remaining items may be removed; received receipt and removal history remain, no re-receive',async()=>{
   const po=await make('Fund:'+a),p=await preview(po),d=payload(p),ba=await balance(a);d.lines[0].remove=true;
   const result=await edit(p,d);assert.equal(Number(result.total),0);assert.equal(await balance(a),ba+60);
   const after=await preview(po);assert.equal(after.links.length,0);assert.equal(after.order.purchase_order_items.length,0);assert.equal(after.removed_items.length,1);
   assert.equal(Number(await scalar('select count(*) from purchase_order_receipts where purchase_order_id=$1',[po])),1);
   await assert.rejects(db.query("update purchase_orders set status='Draft' where id=$1",[po]),/read-only/);
  });
  await t.test('legacy Authorized Manager removal never invents a cash refund',async()=>{
   const p=await preview(legacy),d=payload(p),before=await q('select * from bwc_fund_entries order by id');d.lines[0].remove=true;await edit(p,d);assert.deepEqual(await q('select * from bwc_fund_entries order by id'),before);
  });
  await t.test('legacy cash refund restores CIH or petty once, retains and protects original cash row',async()=>{
   for(const [po,account] of [[legacyPetty,petty],[legacyCih,cih]]){
    const p=await preview(po),d=payload(p),before=await balance(account),old=await q('select * from cash_transactions order by id'),cashId=await scalar('select cash_transaction_id from purchase_order_cash_postings where purchase_order_id=$1',[po]);d.lines[0].remove=true;
    await edit(p,d);assert.equal(await balance(account),before+60);assert.deepEqual(await q('select * from cash_transactions order by id'),old);
    await assert.rejects(db.query('delete from cash_transactions where id=$1',[cashId]),/linked/);
   }
  });
  await t.test('bank, CIH and petty funded items restore their own balance',async()=>{
   for(const account of [bank,cih,petty]){const po=await make('Fund:'+account),p=await preview(po),d=payload(p),before=await balance(account);d.lines[0].remove=true;await edit(p,d);assert.equal(await balance(account),before+60);}
  });
  await t.test('used or insufficient stock rolls back removals, refunds and all other changes',async()=>{
   const po=await make('Fund:'+a),p=await preview(po),d=payload(p);d.lines[0].remove=true;
   const m=await scalar('select to_jsonb(m) from inventory_tracker_materials m where id=$1',[ids.material]);
   for(const change of ['quantity=1',"quantity=10,cost_initialized=true,cost_value=1,measure_unit='piece'"]){
    await db.query('update inventory_tracker_materials set '+change+' where id=$1',[ids.material]);const before=await state();await assert.rejects(edit(p,d),/remaining stock/);assert.deepEqual(await state(),before);
   }
   await db.query('update inventory_tracker_materials set quantity=$2,cost_initialized=$3,cost_value=$4,measure_unit=$5 where id=$1',[ids.material,m.quantity,m.cost_initialized,m.cost_value,m.measure_unit]);
  });
  await t.test('a later invalid kept line rolls back an earlier removal and refund',async()=>{
   const po=await make('Fund:'+a,[{description:'Liha A',category:'Cost of Sales',quantity:2,unit_cost:12},{description:'Liha B',category:'Cost of Sales',quantity:2,unit_cost:12}]),p=await preview(po),d=payload(p),before=await state();
   d.lines[0].remove=true;d.lines[1].quantity=-1;await assert.rejects(edit(p,d),/positive quantities/);assert.deepEqual(await state(),before);
  });
  await t.test('unused basecoat removal is allowed; existing paint usage is protected',async()=>{
   const item={description:'Basecoat',category:'Cost of Sales',quantity:1,unit_cost:300,destination_kind:'basecoat',vehicle_id:ids.unit,basecoat_ml:200};
   const po=await make('Fund:'+a,[item]),p=await preview(po),d=payload(p),before=await balance(a),batch=p.links[0].basecoat_batch_id;d.lines[0].remove=true;await edit(p,d);assert.equal(await balance(a),before+300);assert.equal(Number(await scalar('select count(*) from inventory_tracker_basecoat_batches where id=$1',[batch])),0);
   const used=await make('Fund:'+a,[item]);let up=await preview(used);await db.query('update inventory_tracker_basecoat_batches set used_ml=50,used_cost=75 where id=$1',[up.links[0].basecoat_batch_id]);up=await preview(used);const ud=payload(up);ud.lines[0].remove=true;const snapshot=await state();await assert.rejects(edit(up,ud),/usage history/);assert.deepEqual(await state(),snapshot);
  });
  await t.test('missing/stale/foreign/unconfirmed choices and direct deletion are rejected',async()=>{
   const po=await make('Fund:'+a),p=await preview(po),d=payload(p),before=await state();
   await assert.rejects(edit(p,{...d,lines:[]}),/exactly once/);
   for(const remove of ['true',null,1])await assert.rejects(edit(p,{...d,lines:[{...d.lines[0],remove}]}),/Invalid removal/);
   await assert.rejects(edit(p,{...d,lines:[{...d.lines[0],item_id:ids.other,remove:true}]}),/exactly once/);
   await assert.rejects(edit(p,d,crypto.randomUUID(),ids.other));
   await assert.rejects(scalar('select bwc_edit_received_po($1,$2,$3,$4,$5,$6,$7,$8,$9)',[ids.business,ids.branch,po,crypto.randomUUID(),p.edit_revision,JSON.stringify(d.header),JSON.stringify(d.lines),'Owner confirmation missing',false]),/confirm/);
   await assert.rejects(db.query('delete from expenses where id=$1',[p.links[0].expense_id]),/linked/);
   await assert.rejects(db.query('delete from purchase_order_items where id=$1',[d.lines[0].item_id]),/read-only/);
   await db.query("select set_config('test.user',$1,false)",[ids.staff]);await db.exec('set role authenticated');d.lines[0].remove=true;await assert.rejects(edit(p,d),/Only the owner/);await db.exec('reset role');await db.query("select set_config('test.user',$1,false)",[ids.user]);
   await db.exec('set role authenticated');await assert.rejects(q('select * from bwc_received_po_removed_lines'),/permission denied/);await assert.rejects(scalar('select bwc_remove_received_po_line($1,$2,$3,$4)',[po,d.lines[0].item_id,crypto.randomUUID(),'Bypass']),/permission denied/);await db.exec('reset role');assert.deepEqual(await state(),before);
  });
 }finally{await db.close()}
});

test('removal UI has undo, excludes marked lines from totals, and requests a real expense reload',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../purchase-order-received-edit.js'),'utf8'),expense=fs.readFileSync(path.join(__dirname,'../expense-online.js'),'utf8');
 assert.match(source,/Undo remove/);assert.match(source,/remove:row.dataset.preRemoved==='true'/);assert.match(source,/d.lines.filter\(i=>!i.remove\)/);assert.match(source,/data-pre-fields.*disabled=removed/);assert.match(source,/removed_items/);assert.match(source,/bwc:po-corrected/);assert.match(expense,/bwc:po-corrected.*scope.branch===activeBranchId\(\).*loadRemote\(\)/);
});
