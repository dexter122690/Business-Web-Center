-- Explicit owner-approved negative balances for expenses from a named fund only.
-- Installation enables nobody and changes no financial records or openings.
-- Transfers, bank payouts and other cash operations keep the original spend guard.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
create table public.bwc_fund_expense_policies(
 account_id uuid primary key references public.bwc_fund_accounts(id),
 business_id uuid not null references public.businesses(id),
 branch_id uuid not null references public.branches(id),
 allow_negative boolean not null default false,
 approved_by uuid not null references auth.users(id),
 approved_at timestamptz not null default clock_timestamp(),
 reason text not null check(length(trim(reason)) between 10 and 2000)
);
alter table public.bwc_fund_expense_policies enable row level security;
revoke all on public.bwc_fund_expense_policies from public,anon,authenticated;

-- Copy the installed validator so all existing authorization, amount and opening
-- checks remain identical. Only the expense-specific copy can use this policy.
do $patch$ declare d text;needle text;begin
 d:=pg_get_functiondef('public.bwc_fund_require_spend(uuid,uuid,numeric,date)'::regprocedure);
 needle:='if bwc_fund_balance(a.id)<p_amount then';
 if strpos(d,needle)=0 or strpos(d,'p_date<a.opening_date')=0
 or strpos(d,'can_manage_expense_branch(biz,p_branch)')=0 then
  raise exception 'Unexpected spend validator. Review before installing expense-only policy.';
 end if;
 d:=replace(d,'FUNCTION public.bwc_fund_require_spend(', 'FUNCTION public.bwc_fund_require_expense_spend(');
 d:=replace(d,needle,E'if a.kind=''person'' and exists(select 1 from public.bwc_fund_expense_policies p\n where p.account_id=a.id and p.branch_id=p_branch and p.business_id=biz and p.allow_negative) then return;end if;\n '||needle);
 execute d;
 d:=pg_get_functiondef('public.bwc_fund_sync_expense()'::regprocedure);
 needle:='perform bwc_fund_require_spend(a.id,bid,amt,dt);';
 if strpos(d,needle)=0 then raise exception 'Unexpected expense cash trigger. Review before installing.';end if;
 execute replace(d,needle,'perform public.bwc_fund_require_expense_spend(a.id,bid,amt,dt);');
 d:=pg_get_functiondef('public.bwc_funds_snapshot(uuid)'::regprocedure);
 needle:='''can_spend'',(a.kind<>''bank'' or own)';
 if strpos(d,needle)=0 then raise exception 'Unexpected fund snapshot. Review before installing.';end if;
 execute replace(d,needle,E'''allow_negative_expenses'',a.kind=''person'' and exists(select 1 from public.bwc_fund_expense_policies p\n where p.account_id=a.id and p.branch_id=p_branch and p.business_id=w.business_id and p.allow_negative),\n '||needle);
end $patch$;
revoke all on function public.bwc_fund_require_expense_spend(uuid,uuid,numeric,date) from public,anon,authenticated;
comment on table public.bwc_fund_expense_policies is 'Private, explicitly owner-approved expense-only negative balance exceptions. Never grants transfer access or creates cash. No browser write access.';
notify pgrst,'reload schema';
commit;
