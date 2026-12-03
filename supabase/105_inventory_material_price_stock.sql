-- Manage Stock: atomically save catalogue, count and the existing price list.
-- Installation changes no stock, prices, usage, PO, expense or cash records.
-- Depends on 073, 074 and 091. Existing RPCs remain compatible.
begin;
create or replace function public.inventory_tracker_material_save(p_business_id uuid,p_branch_id uuid,p_request_id uuid,p_payload jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare
  m public.inventory_tracker_materials%rowtype;
  ref public.inventory_tracker_reference_prices%rowtype;
  prior public.inventory_tracker_simple_events%rowtype;
  act text:=p_payload->>'action'; name_text text:=trim(coalesce(p_payload->>'name',''));
  note_text text:=trim(coalesce(p_payload->>'note','')); unit_text text:=trim(coalesce(p_payload->>'unit',''));
  q numeric; price_value numeric; child_id uuid; result jsonb; before_row jsonb; after_row jsonb;
begin
  if auth.uid() is null or not public.can_manage_inventory_branch(p_business_id,p_branch_id)
    or not public.can_view_tracker_costs(p_business_id,p_branch_id) then
    raise exception 'Inventory edit access is required for this branch.';
  end if;
  if p_request_id is null or jsonb_typeof(p_payload) is distinct from 'object' then raise exception 'A valid request and payload are required.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
  select * into prior from public.inventory_tracker_simple_events where request_id=p_request_id;
  if found then
    if prior.business_id<>p_business_id or prior.branch_id<>p_branch_id or prior.recorded_by is distinct from auth.uid()
      or prior.action not in ('material_create','material_stock') or prior.payload<>p_payload then
      raise exception 'This request identifier was already used for a different operation.';
    end if;
    return prior.result||jsonb_build_object('duplicate',true);
  end if;
  if act is null or act not in ('create','stock') then raise exception 'Choose create or stock.'; end if;
  if nullif(p_payload->>'vehicle_id','') is not null then raise exception 'Manage Stock cannot target a vehicle.'; end if;
  if length(note_text) not between 3 and 1000 then raise exception 'Enter a reason or price source (3–1000 characters).'; end if;
  if length(unit_text) not between 1 and 50 then raise exception 'Specify one stock item / package (up to 50 characters).'; end if;
  q:=(p_payload->>'quantity')::numeric; price_value:=(p_payload->>'price')::numeric;
  if q is null or q::text in ('NaN','Infinity','-Infinity') or q<0 or q>999999999 or q<>round(q,2) then raise exception 'Enter a non-negative stock count with up to two decimal places.'; end if;
  if price_value is null or price_value::text in ('NaN','Infinity','-Infinity') or price_value<0 or price_value>999999999 or price_value<>round(price_value,4) then raise exception 'Enter a non-negative price with up to four decimal places.'; end if;
  if act='create' then
    if length(name_text) not between 1 and 150 then raise exception 'Enter a material name (up to 150 characters).'; end if;
    perform pg_advisory_xact_lock(hashtextextended(p_business_id::text||p_branch_id::text||lower(name_text),105));
    if exists(select 1 from public.inventory_tracker_materials where business_id=p_business_id and branch_id=p_branch_id and lower(trim(item_name))=lower(name_text)) then
      raise exception 'This material already exists in this branch. Update its stock or price instead.';
    end if;
    child_id:=gen_random_uuid();
    perform public.inventory_tracker_cost_action(p_business_id,p_branch_id,child_id,jsonb_build_object('action','create','name',name_text,'note',note_text));
    select * into m from public.inventory_tracker_materials where id=(select material_id from public.inventory_tracker_cost_events where request_id=child_id) for update;
  else
    select * into m from public.inventory_tracker_materials where id=(p_payload->>'material_id')::uuid and business_id=p_business_id and branch_id=p_branch_id for update;
    if not found then raise exception 'Material is unavailable in this branch.'; end if;
    if nullif(p_payload->>'expected_updated_at','')::timestamptz is distinct from m.updated_at then raise exception 'Stock changed in another session. Refresh before saving.'; end if;
  end if;
  select * into ref from public.inventory_tracker_reference_prices where material_id=m.id;
  if ref.material_id is not null and (ref.business_id<>p_business_id or ref.branch_id<>p_branch_id) then raise exception 'Material price belongs to another branch.'; end if;
  if nullif(p_payload->>'expected_reference_revision','')::uuid is distinct from ref.revision then raise exception 'Material price changed in another session. Refresh before saving.'; end if;
  before_row:=case when act='stock' then jsonb_build_object('material',to_jsonb(m),'price',case when ref.material_id is not null then to_jsonb(ref) end) end;
  if ref.material_id is null or ref.price is distinct from price_value or ref.price_unit is distinct from unit_text then
    perform public.inventory_tracker_reference_price_save(p_business_id,p_branch_id,gen_random_uuid(),jsonb_build_object(
      'material_id',m.id,'price',price_value,'unit',unit_text,'note',note_text,'expected_revision',ref.revision));
  end if;
  if q is distinct from m.quantity then
    perform public.inventory_tracker_simple_action(p_business_id,p_branch_id,gen_random_uuid(),jsonb_build_object(
      'action','stock','material_id',m.id,'quantity',q,'expected_updated_at',m.updated_at,'note',note_text));
  end if;
  select jsonb_build_object('material',to_jsonb(x),'price',(select to_jsonb(p) from public.inventory_tracker_reference_prices p where p.material_id=m.id))
    into after_row from public.inventory_tracker_materials x where x.id=m.id;
  result:=jsonb_build_object('ok',true,'material_id',m.id);
  insert into public.inventory_tracker_simple_events(request_id,business_id,branch_id,material_id,action,payload,before_record,after_record,result,recorded_by)
    values(p_request_id,p_business_id,p_branch_id,m.id,'material_'||act,p_payload,before_row,after_row,result,auth.uid());
  return result;
end; $$;
revoke all on function public.inventory_tracker_material_save(uuid,uuid,uuid,jsonb) from public,anon;
grant execute on function public.inventory_tracker_material_save(uuid,uuid,uuid,jsonb) to authenticated;
notify pgrst,'reload schema';
commit;
