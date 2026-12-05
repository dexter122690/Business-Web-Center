-- Restore only the cross-date function body; no records or grants are changed.
begin;
do $patch$
declare d text;p text;eol text;inserted text;
begin
 d:=pg_get_functiondef('public.payroll_v2_check_cross_date(jsonb,jsonb)'::regprocedure);
 if position('-- 113: omit unrelated archived copies from local validation context' in d)=0 then return;end if;
 eol:=case when position(E'begin\r\n -- 113:' in d)>0 then E'\r\n' else E'\n' end;
 inserted:=' -- 113: omit unrelated archived copies from local validation context'||eol||
  ' old_state:=old_state-''retainedPaydayCopies'';'||eol||
  ' new_state:=new_state-''retainedPaydayCopies'';'||eol;
 if position(inserted in d)=0 then raise exception 'Unexpected optimized validator. Review before rollback.';end if;
 p:=replace(d,inserted,'');execute p;
end $patch$;
commit;
