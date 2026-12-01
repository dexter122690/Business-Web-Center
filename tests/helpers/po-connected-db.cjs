// Isolated PostgreSQL only; no URL, credentials or production connections.
const fs=require('node:fs'),path=require('node:path');
const {setup,ids}=require('./inventory-cost-db.cjs');
const read=n=>fs.readFileSync(path.join(__dirname,'../../supabase',n),'utf8').replaceAll('ce3d6ecf-239e-4b27-a1f6-0ce7ddd16875',ids.business);
async function setupPO(){
 const f=await setup(),db=f.db,q=async(s,p=[])=>(await db.query(s,p)).rows,scalar=async(s,p=[])=>Object.values((await q(s,p))[0])[0];
  for(const n of ['074_inventory_reference_prices.sql','091_inventory_simple_prices.sql','098_inventory_past_basecoat.sql','004_expenses.sql'])await db.exec(read(n));
  await db.exec('alter table expenses add column branch_id uuid references branches(id);alter table businesses add column status text default \'active\';');
  await db.exec(read('031_purchase_orders.sql'));
  await db.exec('grant select,insert,update,delete on purchase_orders,purchase_order_items to authenticated');
  await db.exec(`create function can_manage_expense_branch(uuid,uuid) returns boolean language sql stable as $$select is_business_owner($1)$$;
   create function can_view_expense_branch(uuid,uuid) returns boolean language sql stable as $$select true$$;
   create function can_manage_invoice_branch(uuid,uuid) returns boolean language sql stable as $$select is_business_owner($1)$$;
   create function sync_expense_stock_in() returns trigger language plpgsql as $$begin return new;end$$;
   create trigger expenses_sync_inventory_stock_in after insert or update on expenses for each row when(new.business_id<>'${ids.business}'::uuid) execute function sync_expense_stock_in();
   insert into inventory_tracker_reference_prices(material_id,business_id,branch_id,price,price_unit,note) values('${ids.material}','${ids.business}','${ids.branch}',12,'1PC','Fixture');
   create table payroll_workers(id uuid primary key,business_id uuid,branch_id uuid);create table payroll_v2_directory(id uuid primary key,business_id uuid,branch_id uuid);`);
  await db.exec(read('003_invoices.sql').split('drop trigger if exists set_invoices_updated_at')[0]+'commit;');
  await db.exec('alter table invoices add column branch_id uuid references branches(id),add column discount_amount numeric(14,2) default 0;create table invoice_balance_writeoffs(invoice_id uuid references invoices(id) on delete cascade,amount numeric(14,2));');
  for(const n of ['025_invoice_payment_history.sql','024_cash_controls.sql'])await db.exec(read(n).split('create index if not exists')[0]+'commit;');
  await db.exec(read('014_cash_remittances.sql').split('insert into public.cash_collections (business_id, branch_id, invoice_id, received_date, amount, received_by)\nselect')[0]+'commit;');
  await db.exec(read('038_pms_client_history.sql').split('create index if not exists')[0]+'commit;alter table pms_service_records add column technician_employee_id uuid references payroll_v2_directory(id);');
  for(const n of ['071_update_invoice_transaction.sql','056_invoice_payment_cash_sync.sql','079_invoice_outbox.sql','090_pms_payment_schedule.sql','094_purchase_order_tracker_receiving.sql'])await db.exec(read(n));
  const original=await q('select (select sum(quantity) from inventory_tracker_materials) stock,(select count(*) from expenses) expenses,(select count(*) from purchase_order_receipts) receipts,0::bigint batches'),originalUnits=await q('select * from inventory_tracker_vehicles order by id');
  await db.exec(read('102_invoice_tracker_basecoat.sql'));await db.exec(read('103_purchase_order_basecoat_receiving.sql'));

 return {db,q,scalar,read,ids};
}
module.exports={setupPO,ids};
