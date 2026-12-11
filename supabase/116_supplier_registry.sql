-- Additive supplier directory. Never rewrites Expenses, POs, stock or cash.
-- Exact case/whitespace matches only; spelling links require owner confirmation.
begin;
set local lock_timeout='5s';
set local statement_timeout='60s';

create or replace function public.bwc_supplier_key(p_name text) returns text
language sql immutable set search_path=public as $$
 select lower(btrim(regexp_replace(coalesce(p_name,''),'\s+',' ','g')));
$$;

create table if not exists public.bwc_suppliers(
 id uuid primary key default gen_random_uuid(),
 business_id uuid not null references public.businesses(id),
 branch_id uuid not null references public.branches(id),
 name text not null check(length(btrim(name))>=1),
 contact text not null default '',phone text not null default '',address text not null default '',
 priority boolean not null default false,archived boolean not null default false,
 merged_into uuid,revision bigint not null default 1,
 created_by uuid references auth.users(id),created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 unique(id,business_id,branch_id),check(merged_into is distinct from id),
 foreign key(merged_into,business_id,branch_id) references public.bwc_suppliers(id,business_id,branch_id),
 check(length(contact)<=250 and length(phone)<=250 and length(address)<=500)
);
create table if not exists public.bwc_supplier_aliases(
 business_id uuid not null,branch_id uuid not null,name_key text not null,
 supplier_id uuid not null,original_name text not null,
 primary key(business_id,branch_id,name_key),check(name_key<>''),
 foreign key(supplier_id,business_id,branch_id) references public.bwc_suppliers(id,business_id,branch_id)
);
create table if not exists public.bwc_supplier_changes(
 request_id uuid primary key,business_id uuid not null,branch_id uuid not null,
 actor uuid not null references auth.users(id),input jsonb not null,result jsonb not null,
 recorded_at timestamptz not null default clock_timestamp()
);
alter table public.bwc_suppliers enable row level security;
alter table public.bwc_supplier_aliases enable row level security;
alter table public.bwc_supplier_changes enable row level security;
revoke all on public.bwc_suppliers,public.bwc_supplier_aliases,public.bwc_supplier_changes from public,anon,authenticated;

create or replace function public.bwc_supplier_can_read(p_business uuid,p_branch uuid) returns boolean
language sql stable security definer set search_path=public as $$
 select auth.uid() is not null and exists(select 1 from branches where id=p_branch and business_id=p_business and is_active)
 and (is_platform_admin() or can_view_expense_branch(p_business,p_branch) or is_business_manager(p_business));
$$;
create or replace function public.bwc_supplier_can_add(p_business uuid,p_branch uuid) returns boolean
language sql stable security definer set search_path=public as $$
 select bwc_supplier_can_read(p_business,p_branch)
 and (is_platform_admin() or can_manage_expense_branch(p_business,p_branch) or is_business_manager(p_business));
$$;

create or replace function public.bwc_supplier_ensure(p_business uuid,p_branch uuid,p_name text,p_actor uuid)
returns uuid language plpgsql security definer set search_path=public as $$
declare k text:=bwc_supplier_key(p_name); sid uuid;
begin
 if k='' or p_branch is null then return null;end if;
 if not exists(select 1 from branches where id=p_branch and business_id=p_business) then raise exception 'Supplier branch mismatch.';end if;
 perform pg_advisory_xact_lock(hashtextextended('supplier:'||p_business::text||':'||p_branch::text,0));
 select supplier_id into sid from bwc_supplier_aliases where business_id=p_business and branch_id=p_branch and name_key=k;
 if sid is not null then return sid;end if;
 insert into bwc_suppliers(business_id,branch_id,name,created_by,priority)
 values(p_business,p_branch,btrim(regexp_replace(p_name,'\s+',' ','g')),p_actor,
 p_business='ce3d6ecf-239e-4b27-a1f6-0ce7ddd16875' and k in ('vurdix','vordix','axe','alphamart','alfamart','alfa mart')) returning id into sid;
 insert into bwc_supplier_aliases values(p_business,p_branch,k,sid,p_name);
 return sid;
end;
$$;

-- Register genuine existing names, without changing a single source row.
do $$ declare r record;begin
 for r in select business_id,branch_id,min(supplier_name) as name from (
  select business_id,branch_id,supplier_name from expenses
  union all select business_id,branch_id,supplier_name from purchase_orders
 ) x where branch_id is not null and bwc_supplier_key(supplier_name)<>''
 group by business_id,branch_id,bwc_supplier_key(supplier_name)
 loop perform bwc_supplier_ensure(r.business_id,r.branch_id,r.name,null);end loop;
end $$;

create or replace function public.bwc_supplier_register_source() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 perform bwc_supplier_ensure(new.business_id,new.branch_id,new.supplier_name,new.created_by);
 return new;
end;
$$;
drop trigger if exists bwc_register_expense_supplier on public.expenses;
create trigger bwc_register_expense_supplier after insert or update of supplier_name on public.expenses
for each row execute function public.bwc_supplier_register_source();
drop trigger if exists bwc_register_po_supplier on public.purchase_orders;
create trigger bwc_register_po_supplier after insert or update of supplier_name on public.purchase_orders
for each row execute function public.bwc_supplier_register_source();

create or replace function public.bwc_supplier_snapshot(p_business uuid,p_branch uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
begin
 if not bwc_supplier_can_read(p_business,p_branch) then raise exception 'Supplier access is not available in this branch.';end if;
 return jsonb_build_object('business_id',p_business,'branch_id',p_branch,
 'can_add',bwc_supplier_can_add(p_business,p_branch),'can_manage',is_platform_admin() or is_business_owner(p_business),
 'suppliers',coalesce((select jsonb_agg(to_jsonb(s) order by s.priority desc,lower(s.name),s.id) from bwc_suppliers s where s.business_id=p_business and s.branch_id=p_branch),'[]'::jsonb),
 'aliases',coalesce((select jsonb_agg(to_jsonb(a) order by a.name_key) from bwc_supplier_aliases a where a.business_id=p_business and a.branch_id=p_branch),'[]'::jsonb));
end;
$$;

create or replace function public.bwc_supplier_action(p_business uuid,p_branch uuid,p_request uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare act text:=p_input->>'action';s bwc_suppliers;t bwc_suppliers;old bwc_supplier_changes;
 k text;nm text;sid uuid;existing uuid;result jsonb;owner_access boolean;
begin
 if not bwc_supplier_can_add(p_business,p_branch) then raise exception 'Supplier edit access is required.';end if;
 if p_request is null or jsonb_typeof(p_input)<>'object' then raise exception 'Invalid supplier request.';end if;
 perform pg_advisory_xact_lock(hashtextextended('supplier-request:'||p_request::text,0));
 perform pg_advisory_xact_lock(hashtextextended('supplier:'||p_business::text||':'||p_branch::text,0));
 select * into old from bwc_supplier_changes where request_id=p_request;
 if found then
  if old.business_id<>p_business or old.branch_id<>p_branch or old.actor<>auth.uid() or old.input<>p_input then raise exception 'This request belongs to another change.';end if;
  return old.result;
 end if;
 owner_access:=is_platform_admin() or is_business_owner(p_business);
 if act<>'add' and not owner_access then raise exception 'Only the owner can edit, archive or link existing suppliers.';end if;
 if act in ('add','edit') then
  nm:=btrim(regexp_replace(coalesce(p_input->>'name',''),'\s+',' ','g'));k:=bwc_supplier_key(nm);
  if length(nm)<2 or length(nm)>120 then raise exception 'Enter a supplier name (2 to 120 characters).';end if;
  if length(coalesce(p_input->>'contact',''))>250 or length(coalesce(p_input->>'phone',''))>250 or length(coalesce(p_input->>'address',''))>500 then raise exception 'Supplier contact details are too long.';end if;
  select supplier_id into existing from bwc_supplier_aliases where business_id=p_business and branch_id=p_branch and name_key=k;
 end if;
 if act='add' then
  if existing is not null then raise exception 'This supplier already exists. Select or restore the existing entry.';end if;
  sid:=bwc_supplier_ensure(p_business,p_branch,nm,auth.uid());
  update bwc_suppliers set contact=coalesce(p_input->>'contact',''),phone=coalesce(p_input->>'phone',''),address=coalesce(p_input->>'address',''),priority=coalesce((p_input->>'priority')::boolean,false) where id=sid;
 else
  select * into s from bwc_suppliers where id=(p_input->>'id')::uuid and business_id=p_business and branch_id=p_branch for update;
  if not found then raise exception 'Supplier not found in this branch.';end if;
  if s.revision is distinct from (p_input->>'revision')::bigint then raise exception 'Supplier changed. Refresh the list before saving.';end if;
  sid:=s.id;
  if s.merged_into is not null and act<>'unlink' then raise exception 'Edit the linked master supplier or undo the link first.';end if;
  if act='edit' then
   if existing is not null and existing<>s.id then raise exception 'This name already belongs to another supplier. Review a name link instead.';end if;
   insert into bwc_supplier_aliases values(p_business,p_branch,k,s.id,nm) on conflict do nothing;
   update bwc_suppliers set name=nm,contact=coalesce(p_input->>'contact',''),phone=coalesce(p_input->>'phone',''),address=coalesce(p_input->>'address',''),priority=coalesce((p_input->>'priority')::boolean,false),revision=revision+1,updated_at=clock_timestamp() where id=s.id;
  elsif act='archive' then
   if not(p_input ? 'archived') then raise exception 'Choose archive or restore.';end if;
   update bwc_suppliers set archived=(p_input->>'archived')::boolean,revision=revision+1,updated_at=clock_timestamp() where id=s.id;
  elsif act='link' then
   if coalesce((p_input->>'confirmed')::boolean,false) is not true or length(btrim(coalesce(p_input->>'reason','')))<5 then raise exception 'Confirm the same supplier and enter a review reason.';end if;
   select * into t from bwc_suppliers where id=(p_input->>'target')::uuid and business_id=p_business and branch_id=p_branch for update;
   if not found or t.id=s.id or t.merged_into is not null or s.archived or t.archived then raise exception 'Choose two separate active master suppliers in this branch.';end if;
   if t.revision is distinct from (p_input->>'target_revision')::bigint then raise exception 'Target supplier changed. Refresh first.';end if;
   if exists(select 1 from bwc_suppliers where merged_into=s.id) then raise exception 'Undo incoming links before linking this supplier.';end if;
   update bwc_suppliers set merged_into=t.id,revision=revision+1,updated_at=clock_timestamp() where id=s.id;
   update bwc_suppliers set revision=revision+1,updated_at=clock_timestamp() where id=t.id;
  elsif act='unlink' then
   if s.merged_into is null then raise exception 'This supplier has no active link.';end if;
   update bwc_suppliers set revision=revision+1,updated_at=clock_timestamp() where id=s.merged_into;
   update bwc_suppliers set merged_into=null,revision=revision+1,updated_at=clock_timestamp() where id=s.id;
  else raise exception 'Unsupported supplier action.';end if;
 end if;
 result:=jsonb_build_object('id',sid,'action',act,'request_id',p_request,'source_records_unchanged',true);
 insert into bwc_supplier_changes(request_id,business_id,branch_id,actor,input,result) values(p_request,p_business,p_branch,auth.uid(),p_input,result);
 return result;
end;
$$;
revoke all on function public.bwc_supplier_key(text),public.bwc_supplier_can_read(uuid,uuid),public.bwc_supplier_can_add(uuid,uuid),public.bwc_supplier_ensure(uuid,uuid,text,uuid),public.bwc_supplier_register_source(),public.bwc_supplier_snapshot(uuid,uuid),public.bwc_supplier_action(uuid,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.bwc_supplier_snapshot(uuid,uuid),public.bwc_supplier_action(uuid,uuid,uuid,jsonb) to authenticated;
notify pgrst,'reload schema';
commit;
