-- Existing legacy payslip issue action: status, expense and selected fund commit
-- together. Payroll calculations/snapshots and v2 release semantics are unchanged.
begin;
create function public.bwc_funds_issue_payslip(p_branch uuid,p_payslip uuid,p_source text,p_date date)
returns jsonb language plpgsql security definer set search_path=public as $$
declare w bwc_fund_workspaces%rowtype;s public.payslips%rowtype;p public.payroll_periods%rowtype;eid uuid;ref text;complete boolean;
begin
 select * into w from bwc_fund_workspaces where branch_id=p_branch and active for update;
 if w.branch_id is null or not bwc_fund_member(p_branch) or not is_business_manager(w.business_id) or not can_manage_expense_branch(w.business_id,p_branch) then raise exception 'Payroll manager and branch expense access are required.';end if;
 select * into s from payslips where id=p_payslip and business_id=w.business_id and branch_id=p_branch for update;
 if not found then raise exception 'Payslip was not found in this branch.';end if;
 select * into p from payroll_periods where id=s.payroll_period_id and branch_id=p_branch for update;
 ref:='PAYSLIP:'||s.id;
 select id into eid from expenses where business_id=w.business_id and branch_id=p_branch and reference_number=ref;
 if s.status='issued' then
  if s.payment_source=p_source and exists(select 1 from bwc_fund_expense_links where expense_id=eid and not voided and entry_date=p_date) then return jsonb_build_object('ok',true,'duplicate',true,'payslip',to_jsonb(s),'period',to_jsonb(p));end if;
  raise exception 'This payslip was already issued. Review its original payment; do not issue it again.';
 end if;
 if s.status<>'approved' or eid is not null or p.id is null or p_date is null or bwc_fund_source_id(p_source) is null then raise exception 'An approved unpaid payslip, actual payment date and cash source are required.';end if;
 insert into expenses(business_id,branch_id,expense_date,category,description,quantity,unit_amount,payment_method,reference_number,remarks,created_by)
 values(w.business_id,p_branch,p_date,'Salaries and Wages','Issued payroll · '||s.payslip_number,1,s.net_pay,p_source,ref,'Recorded together with salary payment',auth.uid());
 update payslips set status='issued',issued_at=clock_timestamp(),payment_source=p_source where id=s.id returning * into s;
 select not exists(select 1 from payslips where payroll_period_id=p.id and status<>'issued') into complete;
 update payroll_periods set status=case when complete then 'issued' else 'approved' end,issued_at=case when complete then clock_timestamp() else issued_at end where id=p.id returning * into p;
 return jsonb_build_object('ok',true,'payslip',to_jsonb(s),'period',to_jsonb(p));
end $$;
revoke all on function public.bwc_funds_issue_payslip(uuid,uuid,text,date) from public,anon;
grant execute on function public.bwc_funds_issue_payslip(uuid,uuid,text,date) to authenticated;
commit;
