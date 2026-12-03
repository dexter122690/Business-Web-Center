-- Additive cash-location ledger. Legacy CIB rows remain cash IN HAND.
-- Installation does not activate a branch, seed balances, or rewrite old data.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

-- Fingerprints, not copies of customer records, for a no-history-change check.
create table public.bwc_fund_install_baseline(table_name text primary key,row_count bigint not null,row_hash text not null,captured_at timestamptz not null default clock_timestamp());
alter table public.bwc_fund_install_baseline enable row level security;
revoke all on public.bwc_fund_install_baseline from public,anon,authenticated;
do $$ declare t text;begin
 foreach t in array array['invoices','invoice_payments','expenses','cash_transactions','purchase_orders','purchase_order_items','inventory_tracker_materials','inventory_tracker_vehicles','payslips','payroll_v2_weeks','payroll_v2_payslips'] loop
  if to_regclass('public.'||t) is not null then execute format('insert into public.bwc_fund_install_baseline(table_name,row_count,row_hash) select %L,count(*),md5(coalesce(string_agg(md5((to_jsonb(x)-''cash_fund_name'')::text),'''' order by id),'''')) from public.%I x',t,t);end if;
 end loop;
end $$;

create table public.bwc_fund_workspaces (
 branch_id uuid primary key references public.branches(id) on delete restrict,
 business_id uuid not null references public.businesses(id) on delete restrict,
 active boolean not null default false, revision bigint not null default 0,
 bank_viewers uuid[] not null default '{}', shareholders jsonb not null default '[]',
 years integer[] not null default '{}', created_at timestamptz not null default clock_timestamp()
);
create table public.bwc_fund_accounts (
 id uuid primary key default gen_random_uuid(),branch_id uuid not null references public.bwc_fund_workspaces(branch_id),
 kind text not null check(kind in ('bank','cih','petty','person')),name text not null check(length(trim(name)) between 1 and 80),
 archived boolean not null default false,digital_default boolean not null default false,
 opening_amount numeric(14,2) not null default 0 check(opening_amount>=0),opening_date date,
 opening_reference text not null default '',version bigint not null default 0,
 check(not digital_default or (kind='person' and not archived))
);
create unique index bwc_fund_one_system_account on public.bwc_fund_accounts(branch_id,kind) where kind<>'person';
create unique index bwc_fund_unique_name on public.bwc_fund_accounts(branch_id,lower(trim(name)));
create unique index bwc_fund_one_receiver on public.bwc_fund_accounts(branch_id) where digital_default;
create table public.bwc_fund_requests (
 id uuid primary key,branch_id uuid not null references public.bwc_fund_workspaces(branch_id),
 actor uuid not null references auth.users(id),action text not null,input jsonb not null,before_state jsonb not null default '{}',
 result jsonb,created_at timestamptz not null default clock_timestamp()
);
create table public.bwc_fund_entries (
 id uuid primary key default gen_random_uuid(),account_id uuid not null references public.bwc_fund_accounts(id),
 request_id uuid references public.bwc_fund_requests(id),entry_date date not null,
 amount numeric(14,2) not null check(amount<>0),reference text not null,description text not null,
 source_key text,created_at timestamptz not null default clock_timestamp(),actor uuid not null references auth.users(id),
 unique(account_id,source_key)
);
create index bwc_fund_entries_account_date on public.bwc_fund_entries(account_id,entry_date,created_at);
create table public.bwc_fund_sharing (
 branch_id uuid not null references public.bwc_fund_workspaces(branch_id),month date not null check(extract(day from month)=1),
 amount numeric(14,2) not null check(amount>0),allocations jsonb not null,revision bigint not null,
 approved boolean not null default false,payout_date date,reference text,request_id uuid references public.bwc_fund_requests(id),
 primary key(branch_id,month),check(not approved or (payout_date is not null and reference is not null and request_id is not null))
);
create unique index bwc_fund_unique_sharing_reference on public.bwc_fund_sharing(branch_id,lower(trim(reference))) where approved;
create table public.bwc_fund_contingency (
 branch_id uuid not null references public.bwc_fund_workspaces(branch_id),month date not null check(extract(day from month)=1),
 amount numeric(14,2) not null check(amount>=0),revision bigint not null,primary key(branch_id,month)
);

-- No direct API access, including for authenticated users. All reads/writes below
-- use branch-authorized RPCs; private bank data never enters a public audit payload.
alter table public.bwc_fund_workspaces enable row level security;
alter table public.bwc_fund_accounts enable row level security;
alter table public.bwc_fund_requests enable row level security;
alter table public.bwc_fund_entries enable row level security;
alter table public.bwc_fund_sharing enable row level security;
alter table public.bwc_fund_contingency enable row level security;
revoke all on public.bwc_fund_workspaces,public.bwc_fund_accounts,public.bwc_fund_requests,
 public.bwc_fund_entries,public.bwc_fund_sharing,public.bwc_fund_contingency from public,anon,authenticated;

create function public.bwc_fund_member(p_branch uuid) returns boolean
language sql stable security definer set search_path=public as $$
 select auth.uid() is not null and exists(select 1 from branches b where b.id=p_branch and b.is_active and
 (is_business_owner(b.business_id) or exists(select 1 from business_memberships m join business_member_branch_access a
 on a.business_id=m.business_id and a.user_id=m.user_id where m.business_id=b.business_id and m.user_id=auth.uid()
 and m.status='active' and a.branch_id=b.id)));
$$;
create function public.bwc_fund_bank_view(p_branch uuid) returns boolean
language sql stable security definer set search_path=public as $$
 select bwc_fund_member(p_branch) and exists(select 1 from bwc_fund_workspaces w where w.branch_id=p_branch
 and (is_business_owner(w.business_id) or auth.uid()=any(w.bank_viewers)));
$$;
create function public.bwc_fund_balance(p_account uuid) returns numeric
language sql stable security definer set search_path=public as $$
 select a.opening_amount+coalesce((select sum(e.amount) from bwc_fund_entries e where e.account_id=a.id),0)
 +case when a.kind in ('cih','petty') then coalesce((select sum(case when c.direction='In' then c.amount else -c.amount end)
 from cash_transactions c where c.branch_id=a.branch_id and c.cash_account=case a.kind when 'cih' then 'CIB' else 'Petty Cash' end),0) else 0 end
 from bwc_fund_accounts a where a.id=p_account;
$$;
create function public.bwc_fund_require_spend(p_account uuid,p_branch uuid,p_amount numeric,p_date date)
returns void language plpgsql security definer set search_path=public as $$
declare a bwc_fund_accounts%rowtype;biz uuid;starting numeric;low numeric;
begin
 select * into a from bwc_fund_accounts where id=p_account and branch_id=p_branch and not archived;
 select business_id into biz from bwc_fund_workspaces where branch_id=p_branch and active;
 if a.id is null or biz is null or not bwc_fund_member(p_branch) then raise exception 'Payment source is not available in this branch.';end if;
 if a.kind='bank' and not is_business_owner(biz) then raise exception 'Only the owner can record a bank cash out.';end if;
 if not can_manage_expense_branch(biz,p_branch) then raise exception 'Expenses edit access is required to record cash out.';end if;
 if p_amount is null or p_amount<=0 or p_amount>999999999999.99 or p_amount::text in ('NaN','Infinity','-Infinity') or p_amount<>round(p_amount,2) or p_date is null then raise exception 'Enter a valid positive amount and date.';end if;
 if a.opening_date is null or p_date<a.opening_date then raise exception 'Set an opening first and use a date on or after it.';end if;
 if bwc_fund_balance(a.id)<p_amount then raise exception 'Insufficient funds in the selected payment source.';end if;
 -- Verify every daily closing from the requested date onwards, including legacy
 -- CIH/petty movements, so backdating cannot silently create negative cash.
 with movements as (
  select a.opening_date d,a.opening_amount amount
  union all select entry_date,amount from bwc_fund_entries where account_id=a.id
  union all select transaction_date,case when direction='In' then amount else -amount end from cash_transactions
   where branch_id=p_branch and a.kind in ('cih','petty') and cash_account=case a.kind when 'cih' then 'CIB' else 'Petty Cash' end
  union all select p_date,-p_amount
 ),daily as (select d,sum(amount) amount from movements group by d),running as (
 select d,sum(amount) over(order by d) balance from daily)
 select min(balance) into low from running where d>=p_date;
 if low<0 then raise exception 'This date would make the cash ledger negative. Review the actual payment date.';end if;
end $$;

create function public.bwc_fund_split(p_amount numeric,p_holders jsonb) returns jsonb
language plpgsql immutable set search_path=public as $$
declare result jsonb;
begin
 if p_amount is null or p_amount<=0 or p_amount>999999999999.99 or p_amount::text in ('NaN','Infinity','-Infinity') or p_amount<>round(p_amount,2) or jsonb_typeof(p_holders) is distinct from 'array'
 or jsonb_array_length(p_holders) not between 1 and 20 then raise exception 'Set a positive sharing amount and shareholders first.';end if;
 if (select sum((h->>'bps')::integer) from jsonb_array_elements(p_holders) h)<>10000 then raise exception 'Shareholder percentages must total 100%%.';end if;
 with raw as (select h,ord,floor(p_amount*100*(h->>'bps')::integer/10000) base,
 mod(p_amount*100*(h->>'bps')::integer,10000) remainder from jsonb_array_elements(p_holders) with ordinality x(h,ord)),
 ranked as(select *,row_number() over(order by remainder desc,ord) priority,p_amount*100-sum(base) over() extra from raw)
 select jsonb_agg(h||jsonb_build_object('amount',(base+case when priority<=extra then 1 else 0 end)/100) order by ord) into result from ranked;
 return result;
end $$;

create function public.bwc_funds_snapshot(p_branch uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare w bwc_fund_workspaces%rowtype;own boolean;bank boolean;result jsonb;accounts jsonb;private_data jsonb;
begin
 if not bwc_fund_member(p_branch) then raise exception 'This branch is not available to your account.';end if;
 select * into w from bwc_fund_workspaces where branch_id=p_branch;
 if not found or not w.active then return jsonb_build_object('enabled',false);end if;
 own:=is_business_owner(w.business_id);bank:=bwc_fund_bank_view(p_branch);
 select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'kind',a.kind,'name',a.name,'archived',a.archived,'digital_default',a.digital_default,
 'balance',case when a.kind<>'bank' or bank then bwc_fund_balance(a.id) else null end,
 'opening_amount',case when own then a.opening_amount else null end,'opening_date',case when own then a.opening_date else null end,
 'opening_reference',case when own then a.opening_reference else null end,'version',a.version,
 'opening_locked',a.kind in ('cih','petty') or exists(select 1 from bwc_fund_entries e where e.account_id=a.id),
 'can_spend',(a.kind<>'bank' or own) and can_manage_expense_branch(w.business_id,p_branch)) order by a.kind,a.name),'[]') into accounts from bwc_fund_accounts a where a.branch_id=p_branch;
 result:=jsonb_build_object('enabled',true,'branch_id',p_branch,'business_id',w.business_id,'owner',own,'bank_visible',bank,'revision',w.revision,
 'can_transfer',can_manage_expense_branch(w.business_id,p_branch),'accounts',accounts);
 if bank then
  private_data:=jsonb_build_object('shareholders',w.shareholders,'years',w.years,
  'sharing',coalesce((select jsonb_agg(to_jsonb(s) order by s.month) from bwc_fund_sharing s where s.branch_id=p_branch),'[]'),
  'contingency',coalesce((select jsonb_agg(to_jsonb(c) order by c.month) from bwc_fund_contingency c where c.branch_id=p_branch),'[]'));
  result:=result||jsonb_build_object('bank',private_data);
 end if;
 if own then result:=result||jsonb_build_object('bank_viewers',w.bank_viewers,'users',coalesce((select jsonb_agg(jsonb_build_object('id',m.user_id,'name',coalesce(nullif(p.full_name,''),p.email),'owner',m.role='owner'))
 from business_memberships m join profiles p on p.id=m.user_id where m.business_id=w.business_id and m.status='active'
 and (m.role='owner' or exists(select 1 from business_member_branch_access a where a.user_id=m.user_id and a.business_id=m.business_id and a.branch_id=p_branch))),'[]'));end if;
 return result;
end $$;

create function public.bwc_funds_ledger(p_branch uuid,p_account uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare a bwc_fund_accounts%rowtype;result jsonb;
begin
 if not bwc_fund_member(p_branch) then raise exception 'Branch access is required.';end if;
 select * into a from bwc_fund_accounts where branch_id=p_branch and id=p_account;
 if not found or (a.kind='bank' and not bwc_fund_bank_view(p_branch)) then raise exception 'This ledger is private.';end if;
 with movements as (
 select 'opening'::text id,a.opening_date entry_date,a.opening_amount amount,a.opening_reference reference,'Opening balance'::text description,'1900-01-01'::timestamptz created_at where a.opening_date is not null and a.kind not in ('cih','petty')
 union all select e.id::text,e.entry_date,e.amount,e.reference,e.description,e.created_at from bwc_fund_entries e where account_id=a.id
 union all select c.id::text,c.transaction_date,case when c.direction='In' then c.amount else -c.amount end,coalesce(c.reference_number,''),coalesce(c.notes,'Legacy cash record'),c.created_at
 from cash_transactions c where c.branch_id=p_branch and a.kind in ('cih','petty') and c.cash_account=case a.kind when 'cih' then 'CIB' else 'Petty Cash' end
 ),running as(select *,sum(amount) over(order by entry_date,created_at,id) balance from movements)
 select coalesce(jsonb_agg(to_jsonb(r) order by entry_date desc,created_at desc,id desc),'[]') into result from running r;
 return result;
end $$;

create function public.bwc_funds_mutate(p_branch uuid,p_request uuid,p_action text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare w bwc_fund_workspaces%rowtype;prior bwc_fund_requests%rowtype;a bwc_fund_accounts%rowtype;b bwc_fund_accounts%rowtype;
 own boolean;amt numeric;dt date;ref text;label text;month_date date;holders jsonb;h jsonb;s bwc_fund_sharing%rowtype;v_result jsonb;ids uuid[];
begin
 if auth.uid() is null or not bwc_fund_member(p_branch) then raise exception 'Sign in with access to this branch.';end if;
 if p_request is null or p_input is null or jsonb_typeof(p_input)<>'object' then raise exception 'A unique request and complete inputs are required.';end if;
 select * into w from bwc_fund_workspaces where branch_id=p_branch and active for update;
 if not found then raise exception 'Cash funds are not activated in this branch.';end if;
 select * into prior from bwc_fund_requests where id=p_request;
 if found then
  if prior.branch_id<>p_branch or prior.actor<>auth.uid() or prior.action<>p_action or prior.input<>p_input then raise exception 'This request was already used with different inputs.';end if;
  return prior.result;
 end if;
 own:=is_business_owner(w.business_id);
 if p_action<>'transfer' and not own then raise exception 'Only the business owner can make this change.';end if;
 insert into bwc_fund_requests(id,branch_id,actor,action,input,before_state) values(p_request,p_branch,auth.uid(),p_action,p_input,
  jsonb_build_object('workspace',to_jsonb(w),'accounts',(select jsonb_agg(to_jsonb(x)) from bwc_fund_accounts x where x.branch_id=p_branch),
  'sharing',(select jsonb_agg(to_jsonb(x)) from bwc_fund_sharing x where x.branch_id=p_branch),
  'contingency',(select jsonb_agg(to_jsonb(x)) from bwc_fund_contingency x where x.branch_id=p_branch)));
 if p_action in ('holder_add','holder_edit','opening','archive','restore') then
  if p_action<>'holder_add' then
   select * into a from bwc_fund_accounts where branch_id=p_branch and id=(p_input->>'account')::uuid for update;
   if not found or a.version is distinct from (p_input->>'version')::bigint then raise exception 'The account changed. Refresh and review before saving.';end if;
  end if;
  if p_action in ('holder_add','holder_edit') then
   label:=trim(coalesce(p_input->>'name',''));if length(label) not between 1 and 80 or lower(label) in ('cib','cih','petty cash','authorized manager','cash in bank','cash in hand') then raise exception 'Enter a unique business cash-holder name.';end if;
   if p_action='holder_edit' and (a.kind<>'person' or a.archived) then raise exception 'Choose an active named account.';end if;
   if coalesce((p_input->>'digital_default')::boolean,false) and exists(select 1 from bwc_fund_accounts where branch_id=p_branch and digital_default and id is distinct from a.id) then raise exception 'Unassign the current digital receiver before assigning another.';end if;
   if p_action='holder_add' then
    insert into bwc_fund_accounts(branch_id,kind,name,digital_default) values(p_branch,'person',label,coalesce((p_input->>'digital_default')::boolean,false)) returning * into a;
   else update bwc_fund_accounts set name=label,digital_default=coalesce((p_input->>'digital_default')::boolean,false),version=version+1 where id=a.id;end if;
  end if;
  if p_action in ('holder_add','opening') then
   amt:=(p_input->>'amount')::numeric;dt:=(p_input->>'date')::date;ref:=trim(coalesce(p_input->>'reference',''));
   if a.kind in ('cih','petty') then raise exception 'Existing CIH and petty cash already have ledger history. Do not add a second opening.';end if;
   if exists(select 1 from bwc_fund_entries where account_id=a.id) then raise exception 'Opening is locked after account activity.';end if;
   if amt is null or amt<0 or amt>999999999999.99 or amt::text in ('NaN','Infinity','-Infinity') or amt<>round(amt,2) or dt is null or length(ref) not between 3 and 200 or coalesce((p_input->>'confirmed')::boolean,false) is not true then raise exception 'Confirm the opening amount, date and reference, excluding money already counted elsewhere.';end if;
   update bwc_fund_accounts set opening_amount=amt,opening_date=dt,opening_reference=ref,version=version+1 where id=a.id;
  elsif p_action='archive' then
   if a.kind<>'person' or a.digital_default or bwc_fund_balance(a.id)<>0 then raise exception 'Only a zero-balance name without default assignment can be removed. History is retained.';end if;
   update bwc_fund_accounts set archived=true,version=version+1 where id=a.id;
  elsif p_action='restore' then
   if a.kind<>'person' then raise exception 'Only named accounts can be restored.';end if;
   update bwc_fund_accounts set archived=false,version=version+1 where id=a.id;
  end if;
 elsif p_action='viewers' then
  if w.revision is distinct from (p_input->>'revision')::bigint then raise exception 'Access settings changed. Refresh first.';end if;
  if jsonb_typeof(p_input->'users') is distinct from 'array' then raise exception 'Choose the permitted login accounts.';end if;
  select coalesce(array_agg(value::uuid),'{}') into ids from jsonb_array_elements_text(p_input->'users');
  if exists(select 1 from unnest(ids) u where not exists(select 1 from business_memberships m join business_member_branch_access ba on ba.user_id=m.user_id and ba.business_id=m.business_id where m.business_id=w.business_id and m.user_id=u and m.status='active' and ba.branch_id=p_branch)) then raise exception 'Choose active login accounts assigned to this branch.';end if;
  update bwc_fund_workspaces set bank_viewers=ids where branch_id=p_branch;
 elsif p_action='transfer' then
  amt:=(p_input->>'amount')::numeric;dt:=(p_input->>'date')::date;ref:=trim(coalesce(p_input->>'reference',''));
  if length(ref) not between 3 and 200 or coalesce((p_input->>'confirmed')::boolean,false) is not true then raise exception 'Confirm the actual handover or deposit and enter its reference.';end if;
  select * into a from bwc_fund_accounts where id=(p_input->>'from')::uuid and branch_id=p_branch;
  select * into b from bwc_fund_accounts where id=(p_input->>'to')::uuid and branch_id=p_branch and not archived;
  if a.id is null or b.id is null or a.id=b.id or b.opening_date is null or dt<b.opening_date then raise exception 'Choose different configured accounts in this branch and a valid date.';end if;
  perform bwc_fund_require_spend(a.id,p_branch,amt,dt);
  if exists(select 1 from bwc_fund_requests where branch_id=p_branch and action='transfer' and id<>p_request and lower(trim(input->>'reference'))=lower(ref)) then raise exception 'This transfer reference is already recorded.';end if;
  insert into bwc_fund_entries(account_id,request_id,entry_date,amount,reference,description,actor)
   values(a.id,p_request,dt,-amt,ref,'Transfer to '||b.name,auth.uid()),(b.id,p_request,dt,amt,ref,'Transfer from '||a.name,auth.uid());
 elsif p_action='shareholders' then
  if w.revision is distinct from (p_input->>'revision')::bigint then raise exception 'Shareholders changed. Refresh first.';end if;
  holders:=p_input->'holders';
  if jsonb_typeof(holders) is distinct from 'array' or jsonb_array_length(holders) not between 1 and 20 then raise exception 'Add 1 to 20 shareholders.';end if;
  for h in select * from jsonb_array_elements(holders) loop
   if length(trim(coalesce(h->>'name',''))) not between 1 and 80 or length(trim(coalesce(h->>'id',''))) not between 1 and 80 or (h->>'bps') is null or (h->>'bps')::numeric not between 1 and 10000 or (h->>'bps')::numeric<>trunc((h->>'bps')::numeric) then raise exception 'Enter valid shareholder names and percentages.';end if;
  end loop;
  if (select sum((x->>'bps')::integer) from jsonb_array_elements(holders) x)<>10000 or
   (select count(distinct lower(trim(x->>'name'))) from jsonb_array_elements(holders) x)<>jsonb_array_length(holders) or
   (select count(distinct x->>'id') from jsonb_array_elements(holders) x)<>jsonb_array_length(holders) then raise exception 'Names and IDs must be unique and percentages must total 100%%.';end if;
  update bwc_fund_workspaces set shareholders=holders where branch_id=p_branch;
  update bwc_fund_sharing set allocations=bwc_fund_split(amount,holders),revision=w.revision+1 where branch_id=p_branch and not approved;
 elsif p_action='year' then
  if p_input->>'year' is null or (p_input->>'year')::integer not between 1900 and 9999 then raise exception 'Enter a four-digit year.';end if;
  update bwc_fund_workspaces set years=(select array_agg(distinct n order by n) from unnest(w.years||array[(p_input->>'year')::integer]) n) where branch_id=p_branch;
 elsif p_action in ('sharing_save','sharing_approve','contingency') then
  month_date:=(p_input->>'month')::date;
  if month_date is null or extract(day from month_date)<>1 then raise exception 'Choose a month and year.';end if;
  if p_action='contingency' then
   amt:=(p_input->>'amount')::numeric;
   if amt is null or amt<0 or amt>999999999999.99 or amt::text in ('NaN','Infinity','-Infinity') or amt<>round(amt,2) then raise exception 'Enter an allocation of zero or more with at most two decimals.';end if;
   if coalesce((select revision from bwc_fund_contingency where branch_id=p_branch and month=month_date),0) is distinct from (p_input->>'revision')::bigint then raise exception 'Allocation changed. Refresh first.';end if;
   insert into bwc_fund_contingency values(p_branch,month_date,amt,w.revision+1) on conflict(branch_id,month) do update set amount=excluded.amount,revision=excluded.revision;
  else
   select * into s from bwc_fund_sharing where branch_id=p_branch and month=month_date;
   if s.approved then raise exception 'This month was already approved. It cannot be paid twice.';end if;
   if coalesce(s.revision,0) is distinct from (p_input->>'revision')::bigint then raise exception 'Sharing draft changed. Refresh and review the current split.';end if;
   if p_action='sharing_save' then
    amt:=(p_input->>'amount')::numeric;holders:=bwc_fund_split(amt,w.shareholders);
    insert into bwc_fund_sharing(branch_id,month,amount,allocations,revision) values(p_branch,month_date,amt,holders,w.revision+1)
     on conflict(branch_id,month) do update set amount=excluded.amount,allocations=excluded.allocations,revision=excluded.revision;
   else
    dt:=(p_input->>'date')::date;ref:=trim(coalesce(p_input->>'reference',''));
    if s.branch_id is null or length(ref) not between 3 and 200 or coalesce((p_input->>'confirmed')::boolean,false) is not true then raise exception 'Save the sharing draft and confirm the actual completed payout with its date and reference.';end if;
    select * into a from bwc_fund_accounts where branch_id=p_branch and kind='bank';
    perform bwc_fund_require_spend(a.id,p_branch,s.amount,dt);
    insert into bwc_fund_entries(account_id,request_id,entry_date,amount,reference,description,actor,source_key)
     values(a.id,p_request,dt,-s.amount,ref,'Partner distribution '||to_char(month_date,'YYYY-MM'),auth.uid(),'sharing:'||month_date::text);
    update bwc_fund_sharing set approved=true,payout_date=dt,reference=ref,request_id=p_request where branch_id=p_branch and month=month_date;
   end if;
  end if;
 else raise exception 'Unknown cash action.';
 end if;
 update bwc_fund_workspaces set revision=revision+1 where branch_id=p_branch;
 v_result:=jsonb_build_object('ok',true,'request_id',p_request);
 update bwc_fund_requests set result=v_result where id=p_request;
 return v_result;
end $$;

revoke all on function public.bwc_fund_member(uuid),public.bwc_fund_bank_view(uuid),public.bwc_fund_balance(uuid),
 public.bwc_fund_require_spend(uuid,uuid,numeric,date),public.bwc_fund_split(numeric,jsonb),
 public.bwc_funds_snapshot(uuid),public.bwc_funds_ledger(uuid,uuid),public.bwc_funds_mutate(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.bwc_funds_snapshot(uuid),public.bwc_funds_ledger(uuid,uuid),public.bwc_funds_mutate(uuid,uuid,text,jsonb) to authenticated;
commit;
