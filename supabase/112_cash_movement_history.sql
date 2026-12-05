-- Read-only cash history and owner-reviewed, append-only transfer corrections.
-- Installation never posts a transfer or changes any existing financial row.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

create table public.bwc_fund_transfer_corrections (
 original_request uuid primary key references public.bwc_fund_requests(id),
 correction_request uuid not null unique references public.bwc_fund_requests(id),
 replacement_request uuid unique references public.bwc_fund_requests(id),
 branch_id uuid not null references public.bwc_fund_workspaces(branch_id),
 correction_date date not null, reason text not null check(length(trim(reason)) between 5 and 500),
 actor uuid not null references auth.users(id), created_at timestamptz not null default clock_timestamp()
);
alter table public.bwc_fund_transfer_corrections enable row level security;
revoke all on public.bwc_fund_transfer_corrections from public,anon,authenticated;

create function public.bwc_funds_correct_transfer(p_branch uuid,p_request uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=public as $fn$
declare w bwc_fund_workspaces%rowtype;prior bwc_fund_requests%rowtype;original bwc_fund_requests%rowtype;
 a bwc_fund_accounts%rowtype;b bwc_fund_accounts%rowtype;amt numeric;dt date;why text;mode text;
 replacement uuid;v_result jsonb;n integer;out_count integer;in_count integer;
begin
 select * into w from bwc_fund_workspaces where branch_id=p_branch and active for update;
 if auth.uid() is null or w.branch_id is null or not bwc_fund_member(p_branch) or not is_business_owner(w.business_id)
 then raise exception 'Only the business owner can correct a transfer in this branch.';end if;
 if p_request is null or jsonb_typeof(p_input) is distinct from 'object' then raise exception 'A unique correction request and complete details are required.';end if;
 select * into prior from bwc_fund_requests where id=p_request;
 if found then
  if prior.branch_id<>p_branch or prior.actor<>auth.uid() or prior.action<>'transfer_correct' or prior.input<>p_input then raise exception 'This request was already used with different inputs.';end if;
  return prior.result;
 end if;
 mode:=p_input->>'mode';why:=trim(coalesce(p_input->>'reason',''));dt:=(p_input->>'date')::date;
 if mode is null or mode not in ('reverse','replace') or length(why) not between 5 and 500 or
 coalesce((p_input->>'confirmed')::boolean,false) is not true then raise exception 'Choose reverse or replace, explain the encoding error, and confirm this is a record correction only.';end if;
 select * into original from bwc_fund_requests where id=(p_input->>'original')::uuid and branch_id=p_branch and action='transfer' and result is not null;
 if not found then raise exception 'Choose an existing connected transfer in this branch. Legacy cash rows and expenses require a separate review.';end if;
 if exists(select 1 from bwc_fund_transfer_corrections where original_request=original.id) then raise exception 'This transfer was already corrected. Refresh its history; do not reverse it again.';end if;
 if dt is null or not isfinite(dt) or dt<(original.input->>'date')::date or dt>(clock_timestamp() at time zone 'Asia/Manila')::date
 then raise exception 'Use a correction date on or after the original transfer and not in the future.';end if;
 select * into a from bwc_fund_accounts where id=(original.input->>'from')::uuid and branch_id=p_branch and not archived;
 select * into b from bwc_fund_accounts where id=(original.input->>'to')::uuid and branch_id=p_branch and not archived;
 if a.id is null or b.id is null or a.id=b.id then raise exception 'The original accounts must be active in this branch. Review or restore the named account first.';end if;
 amt:=(original.input->>'amount')::numeric;
 select count(*),count(*) filter(where account_id=a.id and amount=-amt),count(*) filter(where account_id=b.id and amount=amt)
 into n,out_count,in_count from bwc_fund_entries where request_id=original.id;
 if n<>2 or out_count<>1 or in_count<>1 then raise exception 'The original transfer pair needs manual review. No correction was posted.';end if;
 -- Check the receiving account can return the recorded amount, including daily
 -- historical balances. Never permit a correction to manufacture negative cash.
 perform bwc_fund_require_spend(b.id,p_branch,amt,dt);
 insert into bwc_fund_requests(id,branch_id,actor,action,input,before_state)
 values(p_request,p_branch,auth.uid(),'transfer_correct',p_input,jsonb_build_object('original',to_jsonb(original),'from_balance',bwc_fund_balance(a.id),'to_balance',bwc_fund_balance(b.id)));
 insert into bwc_fund_entries(account_id,request_id,entry_date,amount,reference,description,source_key,actor)
 values(a.id,p_request,dt,amt,original.input->>'reference','Encoding correction · reverse transfer to '||b.name||' · '||why,'transfer-correction:'||original.id,auth.uid()),
 (b.id,p_request,dt,-amt,original.input->>'reference','Encoding correction · reverse transfer from '||a.name||' · '||why,'transfer-correction:'||original.id,auth.uid());
 if mode='replace' then
  if jsonb_typeof(p_input->'replacement') is distinct from 'object' then raise exception 'Enter the corrected source, destination, amount and reference.';end if;
  replacement:=gen_random_uuid();
  -- The standard transfer validator also enforces branch, bank-owner rights,
  -- sufficient cash, reference uniqueness, and the two-sided posting.
  perform bwc_funds_mutate(p_branch,replacement,'transfer',(p_input->'replacement')||jsonb_build_object('date',dt,'confirmed',true));
 end if;
 insert into bwc_fund_transfer_corrections(original_request,correction_request,replacement_request,branch_id,correction_date,reason,actor)
 values(original.id,p_request,replacement,p_branch,dt,why,auth.uid());
 v_result:=jsonb_build_object('original',original.id,'correction',p_request,'replacement',replacement,'status',case when replacement is null then 'Reversed' else 'Replaced' end);
 update bwc_fund_requests set result=v_result where id=p_request;
 update bwc_fund_workspaces set revision=revision+1 where branch_id=p_branch;
 return v_result;
end $fn$;
revoke all on function public.bwc_funds_correct_transfer(uuid,uuid,jsonb) from public,anon;
grant execute on function public.bwc_funds_correct_transfer(uuid,uuid,jsonb) to authenticated;

create function public.bwc_funds_movement_history(p_branch uuid,p_account uuid,p_from date default null,p_to date default null,p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path=public as $fn$
declare a bwc_fund_accounts%rowtype;ledger jsonb;result jsonb;own boolean;
begin
 -- Existing ledger authorization retains bank privacy and branch restrictions.
 ledger:=bwc_funds_ledger(p_branch,p_account);
 select * into a from bwc_fund_accounts where id=p_account and branch_id=p_branch;
 own:=is_business_owner((select business_id from bwc_fund_workspaces where branch_id=p_branch));
 if (p_from is not null and not isfinite(p_from)) or (p_to is not null and not isfinite(p_to)) or
 (p_from is not null and p_to is not null and p_from>p_to) or p_offset is null or p_offset<0 or p_offset>1000000
 then raise exception 'Choose a valid date range and page.';end if;
 with all_rows as (
  select l.*,e.request_id,r.action,r.input,c.correction_request,c.replacement_request,c.reason
  from jsonb_to_recordset(ledger) l(id text,entry_date date,amount numeric,reference text,description text,created_at timestamptz,balance numeric)
  left join bwc_fund_entries e on e.id::text=l.id and e.account_id=a.id
  left join bwc_fund_requests r on r.id=e.request_id and r.branch_id=p_branch
  left join bwc_fund_transfer_corrections c on c.original_request=r.id and c.branch_id=p_branch
 ), filtered as (select * from all_rows where (p_from is null or entry_date>=p_from) and (p_to is null or entry_date<=p_to)),
 page as (select * from filtered order by entry_date desc,created_at desc,id desc limit 100 offset p_offset)
 select jsonb_build_object('account',jsonb_build_object('id',a.id,'name',a.name),'total', (select count(*) from filtered),
  'opening',coalesce((select sum(amount) from all_rows where p_from is not null and entry_date<p_from),0),
  'cash_in',coalesce((select sum(amount) from filtered where amount>0),0),'cash_out',coalesce((select -sum(amount) from filtered where amount<0),0),
  'closing',coalesce((select sum(amount) from all_rows where p_to is null or entry_date<=p_to),0),
  'rows',coalesce((select jsonb_agg(jsonb_build_object('id',id,'date',entry_date,'description',description,'reference',reference,'amount',amount,'balance',balance,
    'type',case when action='transfer_correct' then 'Correction' when action='transfer' then 'Transfer' when id='opening' then 'Opening' else 'Cash movement' end,
    'status',case when correction_request is not null then case when replacement_request is null then 'Reversed' else 'Replaced' end else 'Recorded' end,
    'correction_reason',reason,'transfer_id',case when action='transfer' and own then request_id else null end,
    'can_correct',own and action='transfer' and correction_request is null,
    'transfer',case when action='transfer' and own then jsonb_build_object('from',input->>'from','to',input->>'to','amount',input->>'amount','date',input->>'date','reference',input->>'reference') else null end)
    order by entry_date desc,created_at desc,id desc) from page),'[]')) into result;
 return result;
end $fn$;
revoke all on function public.bwc_funds_movement_history(uuid,uuid,date,date,integer) from public,anon;
grant execute on function public.bwc_funds_movement_history(uuid,uuid,date,date,integer) to authenticated;
notify pgrst,'reload schema';
commit;
