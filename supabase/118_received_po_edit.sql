-- Owner-reviewed edits of existing received lines; never re-receive a PO.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
create table public.bwc_received_po_edits(
 request_id uuid primary key,purchase_order_id uuid not null references purchase_orders(id),
 business_id uuid not null,branch_id uuid not null,actor uuid not null references auth.users(id),
 transaction_id bigint not null default txid_current(),created_at timestamptz not null default clock_timestamp(),
 fingerprint text not null,reason text not null,before_state jsonb not null,after_state jsonb,result jsonb
);
alter table public.bwc_received_po_edits enable row level security;
revoke all on public.bwc_received_po_edits from public,anon,authenticated;

-- A private, transaction-scoped authorization; browser/direct table edits remain blocked.
create function public.bwc_po_edit_context(p_order uuid) returns boolean
language sql stable security definer set search_path=public as $$
 select auth.uid() is not null and exists(select 1 from bwc_received_po_edits c where c.purchase_order_id=p_order
 and c.actor=auth.uid() and c.transaction_id=txid_current() and c.result is null and is_business_owner(c.business_id));
$$;
revoke all on function public.bwc_po_edit_context(uuid) from public,anon,authenticated;
do $patch$ declare d text;needle text;begin
 d:=pg_get_functiondef('public.guard_tracker_purchase_order()'::regprocedure);
 needle:='begin';
 d:=replace(d,needle,needle||E'\n if tg_op=''UPDATE'' and public.bwc_po_edit_context(case when tg_table_name=''purchase_orders'' then old.id else (to_jsonb(old)->>''purchase_order_id'')::uuid end) then return new;end if;');
 execute d;
 d:=pg_get_functiondef('public.guard_tracker_receipt_expense()'::regprocedure);
 d:=replace(d,'begin',E'begin\n if tg_op=''UPDATE'' and old.purchase_order_item_id is not null and public.bwc_po_edit_context((select purchase_order_id from purchase_order_items where id=old.purchase_order_item_id)) then return new;end if;');execute d;
 d:=pg_get_functiondef('public.guard_po_basecoat_102()'::regprocedure);
 d:=replace(d,'begin',E'begin\n if tg_op=''UPDATE'' and public.bwc_po_edit_context(old.purchase_order_id) then return new;end if;');execute d;
 -- Legacy Authorized Manager means no tracked cash deduction, not a bank account.
 d:=pg_get_functiondef('public.bwc_fund_sync_expense()'::regprocedure);
 d:=replace(d,'begin',E'begin\n if tg_op=''UPDATE'' and old.payment_method=''Authorized Manager'' and new.payment_method=''Authorized Manager'' and old.purchase_order_item_id is not null and public.bwc_po_edit_context((select purchase_order_id from purchase_order_items where id=old.purchase_order_item_id)) then return new;end if;');execute d;
end $patch$;

create function public.bwc_received_po_preview(p_business uuid,p_branch uuid,p_order uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare v jsonb;links jsonb;
begin
 if is_business_owner(p_business) is distinct from true or not can_receive_tracker_purchase_order(p_business,p_branch) then raise exception 'Only the owner with branch PO, Expenses and Inventory access can edit received orders.';end if;
 v:=purchase_order_receive_preview(p_business,p_branch,p_order);
 if v->'order'->>'status'<>'Received' then raise exception 'Choose a received order.';end if;
 select coalesce(jsonb_agg(to_jsonb(r)||jsonb_build_object('expense',to_jsonb(e),'batch',to_jsonb(b)) order by r.purchase_order_item_id),'[]') into links
 from purchase_order_receipt_lines r join expenses e on e.id=r.expense_id left join inventory_tracker_basecoat_batches b on b.id=r.basecoat_batch_id where r.purchase_order_id=p_order;
 if jsonb_array_length(links)=0 or jsonb_array_length(links)<>jsonb_array_length(v->'order'->'purchase_order_items') then raise exception 'This older PO has incomplete receipt links. Owner reconciliation is needed; do not receive it again.';end if;
 return v||jsonb_build_object('links',links,'edit_revision',md5(jsonb_build_array(v->'order',links)::text),
 'receipt_number',(select receipt_number from purchase_order_receipts where purchase_order_id=p_order),
 'sources',(select coalesce(jsonb_agg(jsonb_build_object('value','Fund:'||id,'name',name) order by kind,name),'[]') from bwc_fund_accounts where branch_id=p_branch and not archived),
 'units',(select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',vehicle_name||' · '||plate_number,'released',released_at is not null) order by vehicle_name,id),'[]') from inventory_tracker_vehicles where business_id=p_business and branch_id=p_branch));
end $$;

create function public.bwc_edit_received_po(p_business uuid,p_branch uuid,p_order uuid,p_request uuid,p_revision text,p_header jsonb,p_lines jsonb,p_reason text,p_confirmed boolean) returns jsonb
language plpgsql security definer set search_path=public as $$
declare po purchase_orders%rowtype;prior bwc_received_po_edits%rowtype;w bwc_fund_workspaces%rowtype;
 line purchase_order_items%rowtype;link purchase_order_receipt_lines%rowtype;e expenses%rowtype;
 m inventory_tracker_materials%rowtype;batch inventory_tracker_basecoat_batches%rowtype;fl bwc_fund_expense_links%rowtype;
 c cash_transactions%rowtype;a bwc_fund_accounts%rowtype;v jsonb;x jsonb;before_material jsonb;
 fingerprint text;new_source text;receipt text;supplier text;qty numeric;cost numeric;stock numeric;old_cost numeric;new_cost numeric;mid uuid;vid uuid;dt date;financial boolean;result_json jsonb;
begin
 if auth.uid() is null or is_business_owner(p_business) is distinct from true or not can_receive_tracker_purchase_order(p_business,p_branch) then raise exception 'Only the owner with branch PO, Expenses and Inventory access can edit received orders.';end if;
 if p_request is null or p_confirmed is distinct from true or length(trim(coalesce(p_reason,''))) not between 5 and 500 or jsonb_typeof(p_header) is distinct from 'object' or jsonb_typeof(p_lines) is distinct from 'array' then raise exception 'Review all changes, confirm the cash and stock effects, and enter a reason.';end if;
 fingerprint:=md5(jsonb_build_array(p_business,p_branch,p_order,p_revision,p_header,p_lines,trim(p_reason))::text);
 perform pg_advisory_xact_lock(hashtextextended(p_request::text,0));
 select * into prior from bwc_received_po_edits where request_id=p_request;
 if found then if prior.actor<>auth.uid() or prior.fingerprint<>fingerprint then raise exception 'This request was already used with different inputs.';end if;return prior.result;end if;
 select * into w from bwc_fund_workspaces where branch_id=p_branch and business_id=p_business and active for update;
 if w.branch_id is null then raise exception 'Activate branch cash controls before correcting a received order.';end if;
 select * into po from purchase_orders where id=p_order and business_id=p_business and branch_id=p_branch for update;
 if po.id is null or po.status<>'Received' then raise exception 'Received order not found in this branch.';end if;
 v:=bwc_received_po_preview(p_business,p_branch,p_order);
 if v->>'edit_revision' is distinct from p_revision then raise exception 'This order or its linked records changed. Close and reopen Edit.';end if;
 if jsonb_array_length(p_lines)<>jsonb_array_length(v->'order'->'purchase_order_items') or (select count(distinct j->>'item_id') from jsonb_array_elements(p_lines) j)<>jsonb_array_length(p_lines)
 or exists(select 1 from jsonb_array_elements(p_lines) j where not exists(select 1 from purchase_order_items i where i.id::text=j->>'item_id' and i.purchase_order_id=po.id)) then raise exception 'Keep each original receipt line exactly once. Adding or deleting received lines requires a separate reviewed receipt.';end if;
 supplier:=trim(coalesce(p_header->>'supplier_name',''));receipt:=trim(coalesce(p_header->>'receipt_number',''));new_source:=p_header->>'payment_method';dt:=(p_header->>'expense_date')::date;
 if length(supplier) not between 1 and 300 or length(receipt) not between 1 and 120 or po_receipt_key(receipt)='' or length(trim(coalesce(p_header->>'po_number',''))) not between 1 and 80
 or dt is null or nullif(p_header->>'order_date','') is null then raise exception 'Enter supplier, PO number, receipt number, order date and actual expense/payment date.';end if;
 if new_source is null or (bwc_fund_source_id(new_source) is null and new_source is distinct from po.payment_method) then raise exception 'Choose an active business fund as Payment source.';end if;
 if bwc_fund_source_id(new_source) is not null and not exists(select 1 from bwc_fund_accounts where id=bwc_fund_source_id(new_source) and branch_id=p_branch and not archived) then raise exception 'Payment source is not available in this branch.';end if;
 perform pg_advisory_xact_lock(hashtextextended(p_business::text||':'||p_branch::text||':'||po_receipt_key(supplier)||':'||po_receipt_key(receipt),0));
 if exists(select 1 from purchase_order_receipts where business_id=p_business and branch_id=p_branch and purchase_order_id<>po.id and supplier_key=po_receipt_key(supplier) and receipt_key=po_receipt_key(receipt))
 or exists(select 1 from expenses ex where ex.business_id=p_business and ex.branch_id=p_branch and po_receipt_key(ex.supplier_name)=po_receipt_key(supplier) and po_receipt_key(ex.receipt_number)=po_receipt_key(receipt) and not exists(select 1 from purchase_order_receipt_lines r where r.purchase_order_id=po.id and r.expense_id=ex.id)) then raise exception 'This supplier receipt is already used elsewhere.';end if;
 -- Align locks with stock/paint usage before validating quantities.
 perform 1 from inventory_tracker_vehicles where branch_id=p_branch and id in(select nullif(j->>'vehicle_id','')::uuid from jsonb_array_elements(p_lines) j union select vehicle_id from purchase_order_items where purchase_order_id=po.id) order by id for update;
 perform 1 from inventory_tracker_materials where branch_id=p_branch and id in(select nullif(j->>'material_id','')::uuid from jsonb_array_elements(p_lines) j union select material_id from purchase_order_receipt_lines where purchase_order_id=po.id) order by id for update;
 perform 1 from inventory_tracker_basecoat_batches where purchase_order_item_id in(select id from purchase_order_items where purchase_order_id=po.id) order by id for update;
 perform 1 from expenses where id in(select expense_id from purchase_order_receipt_lines where purchase_order_id=po.id) order by id for update;
 v:=bwc_received_po_preview(p_business,p_branch,p_order);
 if v->>'edit_revision' is distinct from p_revision then raise exception 'This order or its linked records changed. Close and reopen Edit.';end if;
 insert into bwc_received_po_edits(request_id,purchase_order_id,business_id,branch_id,actor,fingerprint,reason,before_state)
 values(p_request,po.id,p_business,p_branch,auth.uid(),fingerprint,trim(p_reason),v);
 -- Refund only changed cash postings first, so line order does not affect funds.
 for line in select * from purchase_order_items where purchase_order_id=po.id order by id loop
  select * into link from purchase_order_receipt_lines where purchase_order_item_id=line.id;
  select * into e from expenses where id=link.expense_id;
  select value into x from jsonb_array_elements(p_lines) where value->>'item_id'=line.id::text;
  qty:=(x->>'quantity')::numeric;cost:=(x->>'unit_cost')::numeric;
  if qty is null or cost is null or qty<=0 or cost<0 or qty::text in ('NaN','Infinity','-Infinity') or cost::text in ('NaN','Infinity','-Infinity') or qty<>round(qty,2) or cost<>round(cost,2) or qty>999999999 or cost>999999999 then raise exception 'Enter valid positive quantities and nonnegative unit costs with at most two decimals.';end if;
  if e.quantity<>line.quantity or e.unit_amount<>line.unit_cost or e.payment_method is distinct from po.payment_method or e.business_id<>p_business or e.branch_id<>p_branch then raise exception 'PO and linked Expenses are not aligned. Owner reconciliation is needed.';end if;
  financial:=(qty,cost,dt,new_source) is distinct from (e.quantity,e.unit_amount,e.expense_date,e.payment_method);
  if not financial then continue;end if;
  if bwc_fund_source_id(new_source) is null and new_source<>'Authorized Manager' then raise exception 'For amount or date changes, choose the current CIH, CIB, Petty Cash or named fund, not the legacy payment label.';end if;
  select * into fl from bwc_fund_expense_links where expense_id=e.id;
  if fl.expense_id is not null then
   if fl.voided or fl.amount<>round(e.quantity*e.unit_amount,2) or fl.entry_date<>e.expense_date or fl.account_id is distinct from bwc_fund_source_id(e.payment_method) then raise exception 'The expense cash link needs owner reconciliation.';end if;
   if fl.amount>0 then insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor) values(fl.account_id,fl.entry_date,fl.amount,po.po_number,'Received PO correction · reverse original payment','po-edit-refund:'||p_request||':'||e.id,auth.uid());end if;
   update bwc_fund_expense_links set voided=true,revision=revision+1 where expense_id=e.id;
  elsif e.payment_method in ('CIB','Petty Cash') then
   select ct.* into c from cash_transactions ct join purchase_order_cash_postings cp on cp.cash_transaction_id=ct.id where cp.expense_id=e.id and cp.purchase_order_id=po.id;
   if c.id is null or c.direction<>'Out' or c.amount<>round(e.quantity*e.unit_amount,2) or c.cash_account<>e.payment_method then raise exception 'The original legacy cash deduction could not be verified. Nothing was changed.';end if;
   select * into a from bwc_fund_accounts where branch_id=p_branch and kind=case e.payment_method when 'CIB' then 'cih' else 'petty' end;
   if a.id is null then raise exception 'The original legacy cash account is unavailable.';end if;
   insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor) values(a.id,c.transaction_date,c.amount,po.po_number,'Received PO correction · reverse legacy payment','po-edit-refund:'||p_request||':'||e.id,auth.uid());
  elsif e.payment_method<>'Authorized Manager' then raise exception 'The original payment source cannot be verified.';
  end if;
 end loop;
 update purchase_order_receipts set receipt_number=receipt,supplier_key=po_receipt_key(supplier),receipt_key=po_receipt_key(receipt) where purchase_order_id=po.id;
 for line in select * from purchase_order_items where purchase_order_id=po.id order by id loop
  select * into link from purchase_order_receipt_lines where purchase_order_item_id=line.id;
  select value into x from jsonb_array_elements(p_lines) where value->>'item_id'=line.id::text;
  qty:=(x->>'quantity')::numeric;cost:=(x->>'unit_cost')::numeric;old_cost:=round(line.quantity*line.unit_cost,6);new_cost:=round(qty*cost,6);
  if length(trim(coalesce(x->>'description',''))) not between 1 and 500 or coalesce(x->>'category','') not in ('Cost of Sales','Parts & Materials','Supplies Expense','Other') then raise exception 'Each item needs a description and valid category.';end if;
  if line.destination_kind='basecoat' then
   select * into batch from inventory_tracker_basecoat_batches where id=link.basecoat_batch_id;
   vid:=(x->>'vehicle_id')::uuid;stock:=(x->>'stock_quantity')::numeric;
   if qty<>1 or stock is null or stock<>trunc(stock) or stock<1 or stock>999999999 then raise exception 'Basecoat uses quantity 1 and a positive whole-number mL amount.';end if;
   if batch.used_ml>0 and (stock,new_cost,vid) is distinct from (batch.volume_ml::numeric,batch.purchase_cost,batch.vehicle_id) then raise exception 'Basecoat already used on a unit cannot have its quantity, cost or destination rewritten. Keep these values and request a separate usage correction.';end if;
   if vid is null or not exists(select 1 from inventory_tracker_vehicles where id=vid and branch_id=p_branch and business_id=p_business and (released_at is null or id=batch.vehicle_id)) then raise exception 'Choose an active unit from this branch.';end if;
   update inventory_tracker_basecoat_batches set vehicle_id=vid,volume_ml=stock,purchase_cost=new_cost,po_number=p_header->>'po_number',receipt_number=receipt,mix_reference=x->>'mix_reference',revision=gen_random_uuid() where id=batch.id;
   update purchase_order_items set vehicle_id=vid,basecoat_ml=stock,mix_reference=x->>'mix_reference' where id=line.id;
   update purchase_order_receipt_lines set stock_quantity=stock,material_name=trim(x->>'description') where purchase_order_item_id=line.id;
  else
   mid:=(x->>'material_id')::uuid;stock:=(x->>'stock_quantity')::numeric;
   if stock is null or stock<=0 or stock>999999999 or stock<>round(stock,2) or stock::text in ('NaN','Infinity','-Infinity') then raise exception 'Enter the actual received stock units, with at most two decimals.';end if;
   if mid is null or not exists(select 1 from inventory_tracker_materials where id=mid and business_id=p_business and branch_id=p_branch) then raise exception 'Choose an Inventory Tracker material in this branch.';end if;
   if (mid,stock,new_cost) is distinct from (link.material_id,link.stock_quantity,old_cost) then
    -- Append a stock correction event. Prior usage quantities/costs are not replayed.
    for m in select * from inventory_tracker_materials where id in(link.material_id,mid) order by id loop
     before_material:=to_jsonb(m);
     update inventory_tracker_materials set quantity=quantity+(case when id=mid then stock else 0 end)-(case when id=link.material_id then link.stock_quantity else 0 end),
      cost_value=case when cost_initialized then cost_value+(case when id=mid then new_cost else 0 end)-(case when id=link.material_id then old_cost else 0 end) else null end,updated_by=auth.uid() where id=m.id returning * into m;
     if m.quantity<0 or m.quantity>999999999 or (m.cost_initialized and m.cost_value<0) then raise exception 'This correction exceeds remaining stock or its recorded value. Previously used stock must be reconciled first.';end if;
     insert into inventory_tracker_simple_events(request_id,business_id,branch_id,material_id,action,payload,before_record,after_record,result,recorded_by)
     values(gen_random_uuid(),p_business,p_branch,m.id,'po_correction',jsonb_build_object('purchase_order_id',po.id,'correction_request',p_request,'item_id',line.id,'reason',trim(p_reason)),before_material,to_jsonb(m),'{}',auth.uid());
    end loop;
   end if;
   select * into m from inventory_tracker_materials where id=mid;
   update purchase_order_receipt_lines set material_id=mid,stock_quantity=stock,stock_unit=coalesce((select price_unit from inventory_tracker_reference_prices where material_id=mid),nullif(m.measure_unit,''),'stock unit'),material_name=m.item_name where purchase_order_item_id=line.id;
  end if;
  update purchase_order_items set description=trim(x->>'description'),category=x->>'category',quantity=qty,unit_cost=cost where id=line.id;
  update expenses set supplier_name=supplier,receipt_number=receipt,reference_number=trim(p_header->>'po_number'),expense_date=dt,description=trim(x->>'description'),category=x->>'category',quantity=qty,unit_amount=cost,payment_method=new_source where id=link.expense_id;
 end loop;
 update purchase_orders set po_number=trim(p_header->>'po_number'),supplier_name=supplier,order_date=(p_header->>'order_date')::date,expected_date=nullif(p_header->>'expected_date','')::date,payment_method=new_source,notes=p_header->>'notes' where id=po.id;
 update bwc_fund_workspaces set revision=revision+1 where branch_id=p_branch;
 result_json:=jsonb_build_object('ok',true,'order_id',po.id,'status','Received','total',(select sum(round(quantity*unit_cost,2)) from purchase_order_items where purchase_order_id=po.id));
 update bwc_received_po_edits set after_state=bwc_received_po_preview(p_business,p_branch,po.id),result=result_json where request_id=p_request;
 return result_json;
end $$;
revoke all on function public.bwc_received_po_preview(uuid,uuid,uuid),public.bwc_edit_received_po(uuid,uuid,uuid,uuid,text,jsonb,jsonb,text,boolean) from public,anon;
grant execute on function public.bwc_received_po_preview(uuid,uuid,uuid),public.bwc_edit_received_po(uuid,uuid,uuid,uuid,text,jsonb,jsonb,text,boolean) to authenticated;
commit;
