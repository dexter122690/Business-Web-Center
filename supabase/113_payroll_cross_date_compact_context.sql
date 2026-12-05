-- Payroll save performance only. Archived retained-payday copies are checked by
-- payroll_v2_check_payday and the save-history guards, not the cross-date ledger.
-- Passing their large JSONB through every ledger helper causes repeated work.
-- Remove that unused key from this function's LOCAL parameters only. Stored
-- workspaces, amounts, receipts, archived copies, permissions and checks stay intact.
begin;
do $patch$
declare d text; p text; eol text; helper text;
begin
 d:=pg_get_functiondef('public.payroll_v2_check_cross_date(jsonb,jsonb)'::regprocedure);
 if position('-- 113: omit unrelated archived copies from local validation context' in d)>0 then return;end if;
 if position('-- 101: batch ledger fingerprints' in d)=0
  or position('retainedPaydayCopies' in d)>0 then
  raise exception 'Unexpected payroll cross-date validator. Nothing was changed.';
 end if;
 -- Fail closed if a helper has acquired a dependency on these archived copies.
 foreach helper in array array[
  'public.payroll_v2_ledger_rows(jsonb)',
  'public.payroll_v2_ledger_payments(jsonb,text,text)',
  'public.payroll_v2_ledger_fingerprint(jsonb,text,text)',
  'public.payroll_v2_ledger_fingerprints(jsonb)',
  'public.payroll_v2_contract_baseline(jsonb,text,text)',
  'public.payroll_v2_contract_at(jsonb,text,text,text,numeric)',
  'public.payroll_v2_contract_week(text)',
  'public.payroll_v2_separate_job_allowed(jsonb,text,jsonb)'
 ] loop
  if position('retainedPaydayCopies' in pg_get_functiondef(helper::regprocedure))>0 then
   raise exception 'Payroll helper % now needs archived copies. Review before optimizing.',helper;
  end if;
 end loop;
 eol:=case when position(E'begin\r\n -- 101:' in d)>0 then E'\r\n' else E'\n' end;
 if position('begin'||eol||' -- 101:' in d)=0 then
  raise exception 'Unexpected payroll validator formatting. Nothing was changed.';
 end if;
 p:=replace(d,'begin'||eol||' -- 101:',
  'begin'||eol||' -- 113: omit unrelated archived copies from local validation context'||eol||
  ' old_state:=old_state-''retainedPaydayCopies'';'||eol||
  ' new_state:=new_state-''retainedPaydayCopies'';'||eol||' -- 101:');
 if p=d then raise exception 'Payroll optimization could not be verified';end if;
 execute p;
end $patch$;
commit;
