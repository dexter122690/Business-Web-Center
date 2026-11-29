-- Additive 15M invoice -> Tracker linkage and PO-specific basecoat allocation.
-- No backfill. No existing amounts, units, invoices or receipts are rewritten.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

alter table public.inventory_tracker_vehicles add column archived_at timestamptz;
create table public.inventory_tracker_invoice_links (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid unique references public.invoices(id) on delete set null,
  business_id uuid not null references public.businesses(id),
  branch_id uuid not null references public.branches(id),
  vehicle_id uuid references public.inventory_tracker_vehicles(id) on delete set null,
  status text not null check(status in ('linked','review','suppressed')),
  created_at timestamptz not null default clock_timestamp()
);
create index inventory_invoice_link_vehicle_idx on public.inventory_tracker_invoice_links(vehicle_id);
create table public.inventory_tracker_lifecycle_events (
  request_id uuid primary key, business_id uuid not null, branch_id uuid not null,
  vehicle_id uuid not null, action text not null, result jsonb not null,
  recorded_by uuid not null references auth.users(id), recorded_at timestamptz not null default clock_timestamp()
);
alter table public.purchase_order_items
  add column destination_kind text not null default 'general' check(destination_kind in ('general','basecoat')),
  add column vehicle_id uuid references public.inventory_tracker_vehicles(id) on delete restrict,
  add column basecoat_ml integer,
  add column mix_reference text,
  add constraint po_basecoat_details check (
    (destination_kind='general' and vehicle_id is null and basecoat_ml is null) or
    (destination_kind='basecoat' and vehicle_id is not null and basecoat_ml between 1 and 999999999 and quantity=1)
  );
create index po_basecoat_vehicle_idx on public.purchase_order_items(vehicle_id) where vehicle_id is not null;
create table public.inventory_tracker_basecoat_batches (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id), branch_id uuid not null references public.branches(id),
  vehicle_id uuid not null references public.inventory_tracker_vehicles(id) on delete restrict,
  purchase_order_item_id uuid not null unique references public.purchase_order_items(id) on delete restrict,
  po_number text not null, receipt_number text not null, mix_reference text,
  volume_ml integer not null check(volume_ml between 1 and 999999999),
  purchase_cost numeric(14,2) not null check(purchase_cost>=0 and purchase_cost::text not in ('NaN','Infinity','-Infinity')),
  used_ml integer not null default 0 check(used_ml>=0 and used_ml<=volume_ml),
  used_cost numeric(14,2) not null default 0 check(used_cost>=0 and used_cost<=purchase_cost),
  revision uuid not null default gen_random_uuid(), received_at timestamptz not null default clock_timestamp()
);
create index basecoat_batch_vehicle_idx on public.inventory_tracker_basecoat_batches(vehicle_id);
create table public.inventory_tracker_basecoat_usage (
  request_id uuid primary key, batch_id uuid not null references public.inventory_tracker_basecoat_batches(id),
  business_id uuid not null references public.businesses(id), branch_id uuid not null references public.branches(id),
  vehicle_id uuid not null references public.inventory_tracker_vehicles(id),
  volume_ml integer not null check(volume_ml>0), amount numeric(14,2) not null check(amount>=0),
  payload jsonb not null, result jsonb not null, recorded_by uuid not null references auth.users(id),
  recorded_at timestamptz not null default clock_timestamp()
);
create index basecoat_usage_vehicle_idx on public.inventory_tracker_basecoat_usage(vehicle_id,recorded_at);
alter table public.purchase_order_receipt_lines alter column material_id drop not null,
  alter column stock_before drop not null, alter column stock_after drop not null,
  add column basecoat_batch_id uuid unique references public.inventory_tracker_basecoat_batches(id),
  add constraint po_receipt_one_destination check ((material_id is not null and basecoat_batch_id is null) or (material_id is null and basecoat_batch_id is not null));

alter table public.inventory_tracker_invoice_links enable row level security;
alter table public.inventory_tracker_lifecycle_events enable row level security;
alter table public.inventory_tracker_basecoat_batches enable row level security;
alter table public.inventory_tracker_basecoat_usage enable row level security;
revoke all on public.inventory_tracker_invoice_links,public.inventory_tracker_lifecycle_events,
  public.inventory_tracker_basecoat_batches,public.inventory_tracker_basecoat_usage from public,anon,authenticated;
create policy basecoat_batches_read on public.inventory_tracker_basecoat_batches for select to authenticated using(public.can_view_tracker_costs(business_id,branch_id));
create policy basecoat_usage_read on public.inventory_tracker_basecoat_usage for select to authenticated using(public.can_view_tracker_costs(business_id,branch_id));
grant select on public.inventory_tracker_basecoat_batches,public.inventory_tracker_basecoat_usage to authenticated;

create function public.inventory_plate_key(v text) returns text language sql immutable set search_path=public as $$
  select regexp_replace(upper(trim(coalesce(v,''))),'[^A-Z0-9]','','g');
$$;
create index tracker_active_plate_idx on public.inventory_tracker_vehicles(business_id,branch_id,public.inventory_plate_key(plate_number)) where released_at is null;

create function public.inventory_invoice_options(p_business_id uuid,p_branch_id uuid,p_invoice_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path=public as $$
begin
  if auth.uid() is null or p_business_id<>'ce3d6ecf-239e-4b27-a1f6-0ce7ddd16875'::uuid
    or not public.can_manage_invoice_branch(p_business_id,p_branch_id)
    or not exists(select 1 from branches where id=p_branch_id and business_id=p_business_id and is_active) then
    raise exception 'Invoice edit access is required for this branch.';
  end if;
  if p_invoice_id is not null and not exists(select 1 from invoices where id=p_invoice_id and business_id=p_business_id and branch_id=p_branch_id) then raise exception 'Invoice is unavailable in this branch.'; end if;
  return jsonb_build_object('version',1,'business_id',p_business_id,'branch_id',p_branch_id,
    'link',(select to_jsonb(l) from inventory_tracker_invoice_links l where invoice_id=p_invoice_id),
    'units',coalesce((select jsonb_agg(jsonb_build_object('id',id,'vehicle_name',vehicle_name,'plate_number',plate_number) order by vehicle_name,id)
      from inventory_tracker_vehicles where business_id=p_business_id and branch_id=p_branch_id and released_at is null),'[]'::jsonb));
end; $$;

-- Internal only. Called inside the existing atomic invoice transaction.
create function public.sync_invoice_tracker_102(p_invoice_id uuid,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare i public.invoices%rowtype; l public.inventory_tracker_invoice_links%rowtype; v public.inventory_tracker_vehicles%rowtype;
  choice uuid:=nullif(p_payload->>'tracker_vehicle_id','')::uuid; key text;
begin
  select * into i from invoices where id=p_invoice_id for update;
  if i.business_id<>'ce3d6ecf-239e-4b27-a1f6-0ce7ddd16875'::uuid then return '{}'::jsonb; end if;
  if auth.uid() is null or not public.can_manage_invoice_branch(i.business_id,i.branch_id) then raise exception 'Invoice access is required.'; end if;
  select * into l from inventory_tracker_invoice_links where invoice_id=i.id;
  if l.status='suppressed' then return jsonb_build_object('tracker_status','suppressed'); end if;
  if l.status='linked' then
    select * into v from inventory_tracker_vehicles where id=l.vehicle_id for update;
    if not found or v.released_at is not null then
      update inventory_tracker_invoice_links set status='suppressed' where id=l.id;
      return jsonb_build_object('tracker_status','suppressed');
    end if;
    -- Identity corrections cannot silently change a shared job or merge jobs.
    if (v.vehicle_name,v.plate_number) is distinct from (i.vehicle_make,i.plate_number) then
      if exists(select 1 from inventory_tracker_invoice_links where vehicle_id=v.id and invoice_id<>i.id and status='linked') then raise exception 'This unit is shared with another invoice. Review its identity before changing it.'; end if;
      perform pg_advisory_xact_lock(hashtextextended(i.business_id::text||':'||i.branch_id::text||':'||inventory_plate_key(i.plate_number),0));
      if inventory_plate_key(v.plate_number)<>inventory_plate_key(i.plate_number) and exists(select 1 from inventory_tracker_vehicles where business_id=i.business_id and branch_id=i.branch_id and released_at is null and id<>v.id and inventory_plate_key(plate_number)=inventory_plate_key(i.plate_number)) then raise exception 'Another active unit has that plate. Review the existing job first.'; end if;
      update inventory_tracker_vehicles set vehicle_name=i.vehicle_make,plate_number=i.plate_number where id=v.id;
    end if;
    return jsonb_build_object('tracker_status','linked','tracker_vehicle_id',v.id);
  end if;
  if p_payload->>'tracker_requested' is distinct from 'true' then return jsonb_build_object('tracker_status',coalesce(l.status,'not_requested')); end if;
  key:=inventory_plate_key(i.plate_number);
  if key='' then raise exception 'Enter a plate number for material tracking.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(i.business_id::text||':'||i.branch_id::text||':'||key,0));
  if choice is not null then
    select * into v from inventory_tracker_vehicles where id=choice and business_id=i.business_id and branch_id=i.branch_id and released_at is null and inventory_plate_key(plate_number)=key for update;
  end if;
  if choice is not null and v.id is null or choice is null and p_payload->>'tracker_new_job' is distinct from 'true' and exists(select 1 from inventory_tracker_vehicles where business_id=i.business_id and branch_id=i.branch_id and released_at is null and inventory_plate_key(plate_number)=key) then
    -- An offline upload or concurrent entry must not fail/duplicate an invoice.
    -- Keep the invoice saved and expose an explicit review action on edit.
    insert into inventory_tracker_invoice_links(invoice_id,business_id,branch_id,status) values(i.id,i.business_id,i.branch_id,'review')
      on conflict(invoice_id) do update set status='review';
    return jsonb_build_object('tracker_status','review');
  end if;
  if v.id is null then
    insert into inventory_tracker_vehicles(business_id,branch_id,vehicle_name,plate_number,created_by)
      values(i.business_id,i.branch_id,i.vehicle_make,i.plate_number,auth.uid()) returning * into v;
  end if;
  insert into inventory_tracker_invoice_links(invoice_id,business_id,branch_id,vehicle_id,status)
    values(i.id,i.business_id,i.branch_id,v.id,'linked') on conflict(invoice_id) do update set vehicle_id=excluded.vehicle_id,status='linked';
  return jsonb_build_object('tracker_status','linked','tracker_vehicle_id',v.id);
end; $$;

alter function public.update_invoice_with_lines(uuid,uuid,jsonb,jsonb,jsonb) rename to update_invoice_with_lines_before_102;
revoke all on function public.update_invoice_with_lines_before_102(uuid,uuid,jsonb,jsonb,jsonb) from public,anon,authenticated;
create function public.update_invoice_with_lines(p_invoice_id uuid,p_branch_id uuid,p_payload jsonb,p_services jsonb default '[]',p_parts jsonb default '[]')
returns jsonb language plpgsql security definer set search_path=public as $$
declare result jsonb;
begin
  result:=public.update_invoice_with_lines_before_102(p_invoice_id,p_branch_id,p_payload,p_services,p_parts);
  return result||public.sync_invoice_tracker_102(p_invoice_id,p_payload);
end; $$;

-- Recompile callers against the wrapper; preserve the installed PMS/outbox logic verbatim.
do $$ begin execute pg_get_functiondef('public.create_invoice_from_outbox(uuid,uuid,uuid,jsonb,jsonb,jsonb,jsonb,jsonb)'::regprocedure); end; $$;

create function public.tracker_has_history_102(vid uuid) returns boolean language sql stable security definer set search_path=public as $$
  select exists(select 1 from inventory_tracker_usage where vehicle_id=vid)
    or exists(select 1 from inventory_tracker_adjustments where vehicle_id=vid)
    or exists(select 1 from inventory_tracker_basecoat where vehicle_id=vid)
    or exists(select 1 from inventory_tracker_cost_events where vehicle_id=vid)
    or exists(select 1 from inventory_tracker_cost_baselines where vehicle_id=vid)
    or exists(select 1 from inventory_tracker_simple_events where vehicle_id=vid)
    or exists(select 1 from purchase_order_items where vehicle_id=vid)
    or exists(select 1 from inventory_tracker_basecoat_batches where vehicle_id=vid);
$$;
create function public.guard_tracker_lifecycle_102() returns trigger language plpgsql security definer set search_path=public as $$
begin
  if tg_op='DELETE' and public.tracker_has_history_102(old.id) then raise exception 'This unit has material or PO history. Use Delete in the updated Tracker to archive it safely.'; end if;
  if tg_op='DELETE' or new.released_at is not null then
    update inventory_tracker_invoice_links set status='suppressed' where vehicle_id=old.id;
  end if;
  if tg_op='DELETE' then return old; end if;
  if (new.business_id,new.branch_id) is distinct from (old.business_id,old.branch_id) then raise exception 'Tracker units cannot move between branches.'; end if;
  return new;
end; $$;
create trigger guard_tracker_lifecycle_102 before update or delete on public.inventory_tracker_vehicles for each row execute function public.guard_tracker_lifecycle_102();

create function public.inventory_tracker_unit_action(p_business_id uuid,p_branch_id uuid,p_request_id uuid,p_vehicle_id uuid,p_action text,p_expected_updated_at timestamptz)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v public.inventory_tracker_vehicles%rowtype; prior public.inventory_tracker_lifecycle_events%rowtype; result jsonb;
begin
  if auth.uid() is null or not public.can_manage_inventory_branch(p_business_id,p_branch_id) or not public.can_view_tracker_costs(p_business_id,p_branch_id) then raise exception 'Inventory edit access is required.'; end if;
  if p_request_id is null or p_action not in ('release','delete') then raise exception 'Invalid Tracker action.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
  select * into prior from inventory_tracker_lifecycle_events where request_id=p_request_id;
  if found then
    if (prior.business_id,prior.branch_id,prior.vehicle_id,prior.action,prior.recorded_by) is distinct from (p_business_id,p_branch_id,p_vehicle_id,p_action,auth.uid()) then raise exception 'This request was already used.'; end if;
    return prior.result||jsonb_build_object('duplicate',true);
  end if;
  select * into v from inventory_tracker_vehicles where id=p_vehicle_id and business_id=p_business_id and branch_id=p_branch_id for update;
  if not found then raise exception 'Unit is unavailable in this branch.'; end if;
  if v.updated_at is distinct from p_expected_updated_at then raise exception 'Unit changed. Refresh and review it before continuing.'; end if;
  if p_action='release' then
    if v.released_at is not null then raise exception 'Unit is already released.'; end if;
    update inventory_tracker_vehicles set released_at=clock_timestamp(),released_by=auth.uid() where id=v.id;
    result:=jsonb_build_object('ok',true,'outcome','released');
  elsif public.tracker_has_history_102(v.id) then
    update inventory_tracker_vehicles set archived_at=coalesce(archived_at,clock_timestamp()),released_at=coalesce(released_at,clock_timestamp()),released_by=coalesce(released_by,auth.uid()) where id=v.id;
    result:=jsonb_build_object('ok',true,'outcome','archived');
  else
    delete from inventory_tracker_vehicles where id=v.id;
    result:=jsonb_build_object('ok',true,'outcome','deleted');
  end if;
  insert into inventory_tracker_lifecycle_events values(p_request_id,p_business_id,p_branch_id,v.id,p_action,result,auth.uid(),clock_timestamp());
  return result;
end; $$;

-- Lock the destination against simultaneous release/deletion while saving a PO.
create function public.guard_po_basecoat_102() returns trigger language plpgsql security definer set search_path=public as $$
declare po public.purchase_orders%rowtype;
begin
  if new.destination_kind='basecoat' then
    select * into po from purchase_orders where id=new.purchase_order_id for update;
    if po.business_id<>'ce3d6ecf-239e-4b27-a1f6-0ce7ddd16875'::uuid then raise exception 'Basecoat routing is not enabled for this business.'; end if;
    perform 1 from inventory_tracker_vehicles where id=new.vehicle_id and business_id=po.business_id and branch_id=po.branch_id and released_at is null for update;
    if not found then raise exception 'Choose an active Inventory Tracker unit in this branch.'; end if;
  end if;
  return new;
end; $$;
create trigger guard_po_basecoat_102 before insert or update on public.purchase_order_items for each row execute function public.guard_po_basecoat_102();

create function public.inventory_tracker_basecoat_use(p_business_id uuid,p_branch_id uuid,p_request_id uuid,p_payload jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare batch public.inventory_tracker_basecoat_batches%rowtype; prior public.inventory_tracker_basecoat_usage%rowtype;
  v public.inventory_tracker_vehicles%rowtype; q numeric; amount numeric; result jsonb;
begin
  if auth.uid() is null or not public.can_manage_inventory_branch(p_business_id,p_branch_id) or not public.can_view_tracker_costs(p_business_id,p_branch_id) then raise exception 'Inventory edit access is required.'; end if;
  if p_request_id is null or jsonb_typeof(p_payload) is distinct from 'object' then raise exception 'Invalid usage request.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
  select * into prior from inventory_tracker_basecoat_usage where request_id=p_request_id;
  if found then
    if (prior.business_id,prior.branch_id,prior.recorded_by,prior.payload) is distinct from (p_business_id,p_branch_id,auth.uid(),p_payload) then raise exception 'This request was already used for another usage.'; end if;
    return prior.result||jsonb_build_object('duplicate',true);
  end if;
  select * into v from inventory_tracker_vehicles where id=(p_payload->>'vehicle_id')::uuid and business_id=p_business_id and branch_id=p_branch_id for update;
  if not found or v.released_at is not null then raise exception 'Choose an active unit in this branch.'; end if;
  select * into batch from inventory_tracker_basecoat_batches where id=(p_payload->>'batch_id')::uuid and vehicle_id=v.id and business_id=p_business_id and branch_id=p_branch_id for update;
  if not found then raise exception 'Basecoat batch is unavailable for this unit.'; end if;
  if batch.revision is distinct from (p_payload->>'expected_revision')::uuid then raise exception 'Basecoat usage changed. Reopen the form and review the remaining quantity.'; end if;
  q:=(p_payload->>'volume_ml')::numeric;
  if q is null or q::text in ('NaN','Infinity','-Infinity') or q<=0 or q<>trunc(q) or q>batch.volume_ml-batch.used_ml then raise exception 'Enter a positive whole-mL quantity no greater than the remaining basecoat.'; end if;
  if length(coalesce(p_payload->>'note',''))>1000 then raise exception 'Note is too long.'; end if;
  amount:=round(batch.purchase_cost*(batch.used_ml+q)/batch.volume_ml,2)-batch.used_cost;
  update inventory_tracker_basecoat_batches set used_ml=used_ml+q::integer,used_cost=used_cost+amount,revision=gen_random_uuid() where id=batch.id;
  result:=jsonb_build_object('ok',true,'amount',amount,'used_ml',batch.used_ml+q);
  insert into inventory_tracker_basecoat_usage(request_id,batch_id,business_id,branch_id,vehicle_id,volume_ml,amount,payload,result,recorded_by)
    values(p_request_id,batch.id,p_business_id,p_branch_id,v.id,q,amount,p_payload,result,auth.uid());
  return result;
end; $$;

alter function public.inventory_tracker_simple_snapshot(uuid,uuid,uuid) rename to inventory_tracker_simple_snapshot_before_102;
revoke all on function public.inventory_tracker_simple_snapshot_before_102(uuid,uuid,uuid) from public,anon,authenticated;
create function public.inventory_tracker_simple_snapshot(p_business_id uuid,p_branch_id uuid,p_vehicle_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare result jsonb;
begin
  result:=public.inventory_tracker_simple_snapshot_before_102(p_business_id,p_branch_id,p_vehicle_id);
  return result||jsonb_build_object('po_basecoat_version',1,
    'basecoat_batches',coalesce((select jsonb_agg(to_jsonb(b) order by received_at,id) from inventory_tracker_basecoat_batches b where business_id=p_business_id and branch_id=p_branch_id and vehicle_id=p_vehicle_id),'[]'::jsonb),
    'po_basecoat_history',coalesce((select jsonb_agg(to_jsonb(u) order by recorded_at,request_id) from inventory_tracker_basecoat_usage u where business_id=p_business_id and branch_id=p_branch_id and vehicle_id=p_vehicle_id),'[]'::jsonb));
end; $$;

revoke all on function public.sync_invoice_tracker_102(uuid,jsonb),public.tracker_has_history_102(uuid),public.guard_tracker_lifecycle_102(),public.guard_po_basecoat_102() from public,anon,authenticated;
revoke all on function public.inventory_invoice_options(uuid,uuid,uuid),public.update_invoice_with_lines(uuid,uuid,jsonb,jsonb,jsonb),public.inventory_tracker_unit_action(uuid,uuid,uuid,uuid,text,timestamptz),public.inventory_tracker_basecoat_use(uuid,uuid,uuid,jsonb),public.inventory_tracker_simple_snapshot(uuid,uuid,uuid) from public,anon;
grant execute on function public.inventory_invoice_options(uuid,uuid,uuid),public.update_invoice_with_lines(uuid,uuid,jsonb,jsonb,jsonb),public.inventory_tracker_unit_action(uuid,uuid,uuid,uuid,text,timestamptz),public.inventory_tracker_basecoat_use(uuid,uuid,uuid,jsonb),public.inventory_tracker_simple_snapshot(uuid,uuid,uuid) to authenticated;
notify pgrst,'reload schema';
commit;
