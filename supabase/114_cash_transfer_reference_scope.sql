-- A reusable handover note is not a globally unique transaction reference.
-- Narrow the duplicate check to the complete transfer identity. Request-ID
-- idempotency, the workspace lock, authorization and balance checks stay intact.
-- This installs code only: it does not post or alter any financial record.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

do $patch$
declare definition text; old_check text; new_check text;
begin
 definition:=pg_get_functiondef('public.bwc_funds_mutate(uuid,uuid,text,jsonb)'::regprocedure);
 old_check:=$old$if exists(select 1 from bwc_fund_requests where branch_id=p_branch and action='transfer' and id<>p_request and lower(trim(input->>'reference'))=lower(ref)) then raise exception 'This transfer reference is already recorded.';end if;$old$;
 new_check:=$new$if exists(select 1 from bwc_fund_requests where branch_id=p_branch and action='transfer' and id<>p_request
    and lower(trim(input->>'reference'))=lower(ref)
    and (input->>'from')::uuid=a.id and (input->>'to')::uuid=b.id
    and (input->>'date')::date=dt and (input->>'amount')::numeric=amt)
   then raise exception 'A transfer with the same date, source, destination, amount and reference is already recorded. Check Cash movement history; do not record it again.';end if;$new$;
 if position(new_check in definition)>0 and position(old_check in definition)=0 then
  return; -- Safe to rerun after an uncertain installation response.
 end if;
 if position(old_check in definition)=0 or
    (length(definition)-length(replace(definition,old_check,'')))<>length(old_check) then
  raise exception 'Unexpected transfer validator. No changes installed.';
 end if;
 execute replace(definition,old_check,new_check);
end $patch$;

notify pgrst,'reload schema';
commit;
