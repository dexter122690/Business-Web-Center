-- Explicit CIH opening cutovers. Installation activates no branch or account.
-- Earlier ledger rows stay intact; the verified opening replaces their net effect.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
create table public.bwc_fund_opening_cutovers(
 account_id uuid primary key references public.bwc_fund_accounts(id),
 branch_id uuid not null references public.bwc_fund_workspaces(branch_id),
 business_id uuid not null references public.businesses(id),
 start_date date not null check(isfinite(start_date)),
 opening_amount numeric(14,2) not null check(opening_amount>=0 and opening_amount::text<>'NaN'),
 approved_by uuid not null references auth.users(id),
 approved_at timestamptz not null default clock_timestamp(),
 request_id uuid not null unique references public.bwc_fund_requests(id),
 reason text not null check(length(trim(reason)) between 10 and 2000),
 before_state jsonb not null
);
alter table public.bwc_fund_opening_cutovers enable row level security;
revoke all on public.bwc_fund_opening_cutovers from public,anon,authenticated;
create function public.bwc_fund_cutover_date(p_account uuid) returns date
language sql stable security definer set search_path=public as $$
 select c.start_date from bwc_fund_opening_cutovers c join bwc_fund_accounts a on a.id=c.account_id and a.branch_id=c.branch_id
 join bwc_fund_workspaces w on w.branch_id=c.branch_id and w.business_id=c.business_id where a.id=p_account and a.kind='cih';
$$;
revoke all on function public.bwc_fund_cutover_date(uuid) from public,anon,authenticated;

do $patch$ declare d text;needle text;fn text;begin
 d:=pg_get_functiondef('public.bwc_fund_balance(uuid)'::regprocedure);
 needle:='where e.account_id=a.id';
 if strpos(d,needle)=0 then raise exception 'Unexpected balance function.';end if;
 d:=replace(d,needle,needle||' and e.entry_date>=coalesce(bwc_fund_cutover_date(a.id),''-infinity''::date)');
 needle:='where c.branch_id=a.branch_id and c.cash_account=';
 if strpos(d,needle)=0 then raise exception 'Unexpected legacy balance function.';end if;
 execute replace(d,needle,'where c.branch_id=a.branch_id and c.transaction_date>=coalesce(bwc_fund_cutover_date(a.id),''-infinity''::date) and c.cash_account=');

 -- Both validators must use exactly the same cutover as dashboard and ledger.
 foreach fn in array array['public.bwc_fund_require_spend(uuid,uuid,numeric,date)','public.bwc_fund_require_expense_spend(uuid,uuid,numeric,date)'] loop
  d:=pg_get_functiondef(fn::regprocedure);
  needle:='from bwc_fund_entries where account_id=a.id';
  if strpos(d,needle)=0 then raise exception 'Unexpected fund spend validation.';end if;
  d:=replace(d,needle,needle||' and entry_date>=coalesce(bwc_fund_cutover_date(a.id),''-infinity''::date)');
  needle:='where branch_id=p_branch and a.kind in (''cih'',''petty'')';
  if strpos(d,needle)=0 then raise exception 'Unexpected legacy spend validation.';end if;
  execute replace(d,needle,needle||' and transaction_date>=coalesce(bwc_fund_cutover_date(a.id),''-infinity''::date)');
 end loop;

 d:=pg_get_functiondef('public.bwc_funds_ledger(uuid,uuid)'::regprocedure);
 needle:='a.opening_date is not null and a.kind not in (''cih'',''petty'')';
 if strpos(d,needle)=0 then raise exception 'Unexpected ledger opening.';end if;
 d:=replace(d,needle,'a.opening_date is not null and (a.kind not in (''cih'',''petty'') or bwc_fund_cutover_date(a.id) is not null)');
 needle:='from bwc_fund_entries e where account_id=a.id';
 if strpos(d,needle)=0 then raise exception 'Unexpected fund ledger.';end if;
 d:=replace(d,needle,needle||' and e.entry_date>=coalesce(bwc_fund_cutover_date(a.id),''-infinity''::date)');
 needle:='where c.branch_id=p_branch and a.kind in (''cih'',''petty'')';
 if strpos(d,needle)=0 then raise exception 'Unexpected legacy ledger.';end if;
 execute replace(d,needle,needle||' and c.transaction_date>=coalesce(bwc_fund_cutover_date(a.id),''-infinity''::date)');

 d:=pg_get_functiondef('public.bwc_funds_snapshot(uuid)'::regprocedure);
 needle:='''opening_locked'',a.kind';
 if strpos(d,needle)=0 then raise exception 'Unexpected opening snapshot.';end if;
 execute replace(d,needle,'''ledger_start_date'',bwc_fund_cutover_date(a.id),'||needle);

 -- Reversing an old transfer at a later date would alter the new opening's
 -- already reconciled funds. Require a separate opening review instead.
 d:=pg_get_functiondef('public.bwc_funds_correct_transfer(uuid,uuid,jsonb)'::regprocedure);
 needle:='amt:=(original.input->>''amount'')::numeric;';
 if strpos(d,needle)=0 then raise exception 'Unexpected transfer correction.';end if;
 execute replace(d,needle,E'if (original.input->>''date'')::date<greatest(bwc_fund_cutover_date(a.id),bwc_fund_cutover_date(b.id)) then raise exception ''This transfer predates a verified opening. Request an owner-reviewed opening correction.'';end if;\n '||needle);
end $patch$;

-- Preserve access to earlier records without including them in current totals.
create function public.bwc_funds_preopening_history(p_branch uuid,p_account uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare a bwc_fund_accounts%rowtype;cut date;result jsonb;
begin
 if not bwc_fund_member(p_branch) or not is_business_owner((select business_id from bwc_fund_workspaces where branch_id=p_branch)) then raise exception 'Only the owner can review pre-opening history in this branch.';end if;
 select * into a from bwc_fund_accounts where branch_id=p_branch and id=p_account;
 cut:=bwc_fund_cutover_date(a.id);
 if cut is null then raise exception 'No opening cutover is configured for this account.';end if;
 with rows as(
  select e.id::text id,e.entry_date,e.amount,e.reference,e.description,e.created_at from bwc_fund_entries e where e.account_id=a.id and e.entry_date<cut
  union all select c.id::text,c.transaction_date,case when c.direction='In' then c.amount else -c.amount end,coalesce(c.reference_number,''),coalesce(c.notes,'Legacy cash record'),c.created_at
  from cash_transactions c where c.branch_id=p_branch and c.cash_account='CIB' and c.transaction_date<cut
 ) select coalesce(jsonb_agg(to_jsonb(r) order by entry_date desc,created_at desc,id desc),'[]') into result from rows r;
 return result;
end $$;
revoke all on function public.bwc_funds_preopening_history(uuid,uuid) from public,anon;
grant execute on function public.bwc_funds_preopening_history(uuid,uuid) to authenticated;
notify pgrst,'reload schema';
commit;
