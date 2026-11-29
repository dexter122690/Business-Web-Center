-- Apply after 102. Atomic mixed-destination receipt; no historical backfill.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
-- Keep the exact installed implementations for reviewed rollback; never expose bypass helpers.
alter function public.purchase_order_receive_preview(uuid,uuid,uuid) rename to purchase_order_receive_preview_before_103;
alter function public.receive_purchase_order_to_tracker(uuid,uuid,uuid,text,text,jsonb) rename to receive_purchase_order_to_tracker_before_103;
revoke all on function public.purchase_order_receive_preview_before_103(uuid,uuid,uuid),public.receive_purchase_order_to_tracker_before_103(uuid,uuid,uuid,text,text,jsonb) from public,anon,authenticated;
create or replace function public.purchase_order_receive_preview(p_business_id uuid,p_branch_id uuid,p_order_id uuid)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare po public.purchase_orders%rowtype; snapshot jsonb;
begin
  if not public.can_receive_tracker_purchase_order(p_business_id,p_branch_id) then raise exception 'Purchase Orders, Expenses and Inventory edit access is required for this branch.'; end if;
  select * into po from purchase_orders where id=p_order_id and business_id=p_business_id and branch_id=p_branch_id;
  if not found then raise exception 'Purchase order is unavailable in this branch.'; end if;
  snapshot:=to_jsonb(po)||jsonb_build_object('purchase_order_items',coalesce((select jsonb_agg(to_jsonb(i) order by i.id) from purchase_order_items i where purchase_order_id=po.id),'[]'::jsonb));
  return jsonb_build_object('version',2,'order',snapshot,'revision',md5(snapshot::text),
    'units',coalesce((select jsonb_agg(jsonb_build_object('id',id,'vehicle_name',vehicle_name,'plate_number',plate_number) order by vehicle_name,id)
      from inventory_tracker_vehicles where business_id=p_business_id and branch_id=p_branch_id and released_at is null),'[]'::jsonb),
    'materials',coalesce((select jsonb_agg(jsonb_build_object('id',m.id,'item_name',m.item_name,'quantity',m.quantity,'stock_unit',coalesce(p.price_unit,nullif(m.measure_unit,''),'stock unit')) order by m.item_name,m.id)
      from inventory_tracker_materials m left join inventory_tracker_reference_prices p on p.material_id=m.id where m.business_id=p_business_id and m.branch_id=p_branch_id),'[]'::jsonb));
end; $$;

create or replace function public.receive_purchase_order_to_tracker(p_business_id uuid,p_branch_id uuid,p_order_id uuid,p_revision text,p_receipt_number text,p_lines jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare po public.purchase_orders%rowtype; prior public.purchase_order_receipts%rowtype; m public.inventory_tracker_materials%rowtype;
  line public.purchase_order_items%rowtype; v public.inventory_tracker_vehicles%rowtype;
  preview jsonb; entry jsonb; receipt_result jsonb; before_row jsonb; after_row jsonb;
  receipt text:=trim(coalesce(p_receipt_number,'')); mid uuid; eid uuid; bid uuid; qty numeric; total_cost numeric; stock_unit text;
  expense_count int:=0; stock_count int:=0; basecoat_count int:=0;
begin
  if not public.can_receive_tracker_purchase_order(p_business_id,p_branch_id) then raise exception 'Purchase Orders, Expenses and Inventory edit access is required for this branch.'; end if;
  select * into po from purchase_orders where id=p_order_id and business_id=p_business_id and branch_id=p_branch_id for update;
  if not found then raise exception 'Purchase order is unavailable in this branch.'; end if;
  select * into prior from purchase_order_receipts where purchase_order_id=po.id;
  if found then return prior.result||jsonb_build_object('duplicate',true); end if;
  if po.status<>'Approved' then raise exception 'Only Approved orders can be received. Previously Received orders are not added to stock again.'; end if;
  if length(receipt) not between 1 and 120 or po_receipt_key(receipt)='' then raise exception 'Enter the supplier receipt number (1–120 characters).'; end if;
  preview:=purchase_order_receive_preview(p_business_id,p_branch_id,p_order_id);
  if p_revision is distinct from preview->>'revision' then raise exception 'The order changed. Close this window and review Receive items again.'; end if;
  if jsonb_typeof(p_lines) is distinct from 'array' then raise exception 'Review the inventory destination for every order item.'; end if;
  if jsonb_array_length(p_lines)=0 or jsonb_array_length(p_lines)<>jsonb_array_length(preview->'order'->'purchase_order_items')
    or (select count(distinct x->>'item_id') from jsonb_array_elements(p_lines) x)<>jsonb_array_length(p_lines)
    or exists(select 1 from jsonb_array_elements(p_lines) x where not exists(select 1 from purchase_order_items i where i.id::text=x->>'item_id' and i.purchase_order_id=po.id)) then raise exception 'Every order item must have exactly one inventory decision.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_business_id::text||':'||p_branch_id::text||':'||po_receipt_key(po.supplier_name)||':'||po_receipt_key(receipt),0));
  if exists(select 1 from expenses e where e.business_id=p_business_id and e.branch_id=p_branch_id and
    ((e.reference_number=po.po_number and e.remarks='Received purchase order') or (po_receipt_key(e.supplier_name)=po_receipt_key(po.supplier_name) and po_receipt_key(e.receipt_number)=po_receipt_key(receipt)))) then raise exception 'Expenses already exist for this PO or supplier receipt. Ask the owner to reconcile existing entries first.'; end if;
  if exists(select 1 from purchase_order_receipts where business_id=p_business_id and branch_id=p_branch_id and supplier_key=po_receipt_key(po.supplier_name) and receipt_key=po_receipt_key(receipt)) then raise exception 'This supplier receipt has already been received on another PO.'; end if;
  -- Same lock order as usage: vehicle first, then materials. All rows locked before writing.
  perform 1 from inventory_tracker_vehicles where business_id=p_business_id and branch_id=p_branch_id and id in(select nullif(x->>'vehicle_id','')::uuid from jsonb_array_elements(p_lines) x) order by id for update;
  perform 1 from inventory_tracker_materials where business_id=p_business_id and branch_id=p_branch_id and id in(select nullif(x->>'material_id','')::uuid from jsonb_array_elements(p_lines) x) order by id for update;
  insert into purchase_order_receipts(purchase_order_id,business_id,branch_id,receipt_number,supplier_key,receipt_key,received_by,order_snapshot,result)
    values(po.id,p_business_id,p_branch_id,receipt,po_receipt_key(po.supplier_name),po_receipt_key(receipt),auth.uid(),preview->'order','{}');
  for line in select * from purchase_order_items where purchase_order_id=po.id order by id loop
    if line.quantity::text in ('NaN','Infinity','-Infinity') or line.unit_cost::text in ('NaN','Infinity','-Infinity') then raise exception 'Invalid order quantity or price.'; end if;
    select x into entry from jsonb_array_elements(p_lines) x where x->>'item_id'=line.id::text;
    total_cost:=round(line.quantity*line.unit_cost,6); mid:=null; bid:=null; before_row:=null; after_row:=null;
    if line.destination_kind='basecoat' then
      if entry->>'destination_kind' is distinct from 'basecoat' or nullif(entry->>'material_id','') is not null then raise exception 'Basecoat must be received for a specific unit, not General Inventory. Refresh BWC.'; end if;
      select * into v from inventory_tracker_vehicles where id=(entry->>'vehicle_id')::uuid and business_id=p_business_id and branch_id=p_branch_id and released_at is null;
      if not found then raise exception 'Choose an active unit in this branch for the basecoat.'; end if;
      qty:=line.basecoat_ml; stock_unit:='mL';
      insert into inventory_tracker_basecoat_batches(business_id,branch_id,vehicle_id,purchase_order_item_id,po_number,receipt_number,mix_reference,volume_ml,purchase_cost)
        values(p_business_id,p_branch_id,v.id,line.id,po.po_number,receipt,line.mix_reference,qty,total_cost) returning id into bid;
      basecoat_count:=basecoat_count+1;
    else
      if coalesce(entry->>'destination_kind','general')<>'general' or nullif(entry->>'vehicle_id','') is not null then raise exception 'Regular materials must go to General Inventory.'; end if;
      mid:=nullif(entry->>'material_id','')::uuid;
      if mid is null then raise exception 'Every regular item must be linked to an Inventory Tracker material.'; end if;
      select * into m from inventory_tracker_materials where id=mid and business_id=p_business_id and branch_id=p_branch_id;
      if not found then raise exception 'The selected Inventory Tracker material is unavailable in this branch.'; end if;
      select coalesce((select price_unit from inventory_tracker_reference_prices where material_id=m.id),nullif(m.measure_unit,''),'stock unit') into stock_unit;
      if entry->>'stock_unit' is distinct from stock_unit or entry->>'material_name' is distinct from m.item_name then raise exception 'The inventory item or its package unit changed. Reopen Receive items and review it.'; end if;
      qty:=(entry->>'quantity')::numeric;
      if qty is null or qty::text in ('NaN','Infinity','-Infinity') or qty<=0 or qty>999999999 or qty<>round(qty,2) or m.quantity+qty>999999999 then raise exception 'Enter a positive stock quantity with up to two decimal places.'; end if;
      before_row:=to_jsonb(m);
      update inventory_tracker_materials set quantity=quantity+qty,cost_value=case when cost_initialized then cost_value+total_cost else null end,updated_by=auth.uid() where id=mid returning to_jsonb(inventory_tracker_materials.*) into after_row;
      insert into inventory_tracker_simple_events(request_id,business_id,branch_id,material_id,action,payload,before_record,after_record,result,recorded_by)
        values(line.id,p_business_id,p_branch_id,mid,'po_receive',entry||jsonb_build_object('purchase_order_id',po.id,'po_number',po.po_number,'receipt_number',receipt,'purchase_amount',total_cost),before_row,after_row,jsonb_build_object('ok',true),auth.uid());
      stock_count:=stock_count+1;
    end if;
    insert into expenses(business_id,branch_id,expense_date,supplier_name,receipt_number,category,description,quantity,unit_amount,payment_method,reference_number,remarks,created_by,purchase_order_item_id)
      values(p_business_id,p_branch_id,(clock_timestamp() at time zone 'Asia/Manila')::date,po.supplier_name,receipt,line.category,line.description,line.quantity,line.unit_cost,po.payment_method,po.po_number,'Received purchase order',auth.uid(),line.id) returning id into eid;
    insert into purchase_order_receipt_lines(purchase_order_item_id,purchase_order_id,expense_id,material_id,stock_quantity,stock_unit,material_name,stock_before,stock_after,basecoat_batch_id)
      values(line.id,po.id,eid,mid,qty,stock_unit,case when bid is null then m.item_name else line.description end,(before_row->>'quantity')::numeric,(after_row->>'quantity')::numeric,bid);
    expense_count:=expense_count+1;
  end loop;
  update purchase_orders set status='Received',received_at=clock_timestamp() where id=po.id;
  receipt_result:=jsonb_build_object('ok',true,'po_number',po.po_number,'receipt_number',receipt,'expense_count',expense_count,'stock_line_count',stock_count,'basecoat_line_count',basecoat_count);
  update purchase_order_receipts set result=receipt_result where purchase_order_id=po.id;
  return receipt_result;
end; $$;

create table public.purchase_order_save_requests (
  request_id uuid primary key,business_id uuid not null,branch_id uuid not null,recorded_by uuid not null,
  fingerprint text not null,result jsonb not null,created_at timestamptz not null default clock_timestamp()
);
alter table public.purchase_order_save_requests enable row level security;
revoke all on public.purchase_order_save_requests from public,anon,authenticated;
create function public.save_tracker_purchase_order(p_business_id uuid,p_branch_id uuid,p_request_id uuid,p_order_id uuid,p_expected_updated_at timestamptz,p_header jsonb,p_items jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare po public.purchase_orders%rowtype; prior public.purchase_order_save_requests%rowtype; fingerprint text; line jsonb; result jsonb; idx int:=0;
begin
  -- Draft saving retains the existing PO manager policy; receiving still requires all three permissions.
  if auth.uid() is null or not (public.is_platform_admin() or public.is_business_manager(p_business_id))
    or not exists(select 1 from branches where id=p_branch_id and business_id=p_business_id and is_active) then raise exception 'Purchase Order edit access is required for this branch.'; end if;
  if p_request_id is null or jsonb_typeof(p_header) is distinct from 'object' or jsonb_typeof(p_items) is distinct from 'array' then raise exception 'Invalid purchase order.'; end if;
  if jsonb_array_length(p_items) not between 1 and 200 or length(trim(coalesce(p_header->>'supplier_name',''))) not between 1 and 300 or length(trim(coalesce(p_header->>'po_number',''))) not between 1 and 80 then raise exception 'Enter PO number, supplier and 1–200 items.'; end if;
  fingerprint:=md5(jsonb_build_array(p_order_id,p_expected_updated_at,p_header,p_items)::text);
  perform pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
  select * into prior from purchase_order_save_requests where request_id=p_request_id;
  if found then
    if (prior.business_id,prior.branch_id,prior.recorded_by,prior.fingerprint) is distinct from (p_business_id,p_branch_id,auth.uid(),fingerprint) then raise exception 'This save request was already used for a different order.'; end if;
    return prior.result;
  end if;
  if p_order_id is not null then
    select * into po from purchase_orders where id=p_order_id and business_id=p_business_id and branch_id=p_branch_id for update;
    if not found or po.status='Received' then raise exception 'Order is unavailable or already received.'; end if;
    if po.updated_at is distinct from p_expected_updated_at then raise exception 'Order changed in another session. Refresh before editing.'; end if;
    update purchase_orders set po_number=trim(p_header->>'po_number'),supplier_name=trim(p_header->>'supplier_name'),order_date=(p_header->>'order_date')::date,expected_date=nullif(p_header->>'expected_date','')::date,payment_method=p_header->>'payment_method',notes=p_header->>'notes',status='Draft' where id=po.id;
    delete from purchase_order_items where purchase_order_id=po.id;
  else
    insert into purchase_orders(business_id,branch_id,po_number,supplier_name,order_date,expected_date,payment_method,notes,created_by)
      values(p_business_id,p_branch_id,trim(p_header->>'po_number'),trim(p_header->>'supplier_name'),(p_header->>'order_date')::date,nullif(p_header->>'expected_date','')::date,p_header->>'payment_method',p_header->>'notes',auth.uid()) returning * into po;
  end if;
  for line in select value from jsonb_array_elements(p_items) loop
    if length(trim(coalesce(line->>'description',''))) not between 1 and 1000 or line->>'quantity' in ('NaN','Infinity','-Infinity') or line->>'unit_cost' in ('NaN','Infinity','-Infinity') then raise exception 'Invalid PO quantity, description or cost.'; end if;
    insert into purchase_order_items(purchase_order_id,category,description,quantity,unit_cost,sort_order,destination_kind,vehicle_id,basecoat_ml,mix_reference)
      values(po.id,coalesce(line->>'category','Parts & Materials'),trim(line->>'description'),(line->>'quantity')::numeric,(line->>'unit_cost')::numeric,idx,coalesce(line->>'destination_kind','general'),nullif(line->>'vehicle_id','')::uuid,nullif(line->>'basecoat_ml','')::integer,line->>'mix_reference');
    idx:=idx+1;
  end loop;
  result:=jsonb_build_object('ok',true,'order_id',po.id);
  insert into purchase_order_save_requests(request_id,business_id,branch_id,recorded_by,fingerprint,result) values(p_request_id,p_business_id,p_branch_id,auth.uid(),fingerprint,result);
  return result;
end; $$;
revoke all on function public.save_tracker_purchase_order(uuid,uuid,uuid,uuid,timestamptz,jsonb,jsonb) from public,anon;
grant execute on function public.save_tracker_purchase_order(uuid,uuid,uuid,uuid,timestamptz,jsonb,jsonb) to authenticated;
revoke all on function public.purchase_order_receive_preview(uuid,uuid,uuid),public.receive_purchase_order_to_tracker(uuid,uuid,uuid,text,text,jsonb) from public,anon;
grant execute on function public.purchase_order_receive_preview(uuid,uuid,uuid),public.receive_purchase_order_to_tracker(uuid,uuid,uuid,text,text,jsonb) to authenticated;
notify pgrst,'reload schema';
commit;
