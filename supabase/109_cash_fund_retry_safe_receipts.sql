-- Idempotent online saves for the new cash routing. No historical backfill.
begin;
create function public.bwc_funds_record_payment(p_branch uuid,p_request uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare w bwc_fund_workspaces%rowtype; prior bwc_fund_requests%rowtype;i invoices%rowtype;pay invoice_payments%rowtype;
 amt numeric;paid numeric;dt date;method text;r jsonb;
begin
 select * into w from bwc_fund_workspaces where branch_id=p_branch and active for update;
 if w.branch_id is null or not bwc_fund_member(p_branch) or not can_manage_invoice_branch(w.business_id,p_branch) then raise exception 'Invoice payment access is required in this branch.';end if;
 if p_request is null or jsonb_typeof(p_input) is distinct from 'object' then raise exception 'A unique request and payment details are required.';end if;
 select * into prior from bwc_fund_requests where id=p_request;
 if found then
  if prior.branch_id<>p_branch or prior.actor<>auth.uid() or prior.action<>'invoice_payment' or prior.input<>p_input then raise exception 'Request already used with different inputs.';end if;
  return prior.result;
 end if;
 select * into i from invoices where id=(p_input->>'invoice_id')::uuid and business_id=w.business_id and branch_id=p_branch for update;
 if not found then raise exception 'Invoice was not found in this branch.';end if;
 amt:=(p_input->>'amount')::numeric;dt:=(p_input->>'date')::date;method:=trim(p_input->>'method');
 if amt is null or amt<=0 or amt>999999999999.99 or amt::text in ('NaN','Infinity','-Infinity') or amt<>round(amt,2) or dt is null or coalesce(method,'')='' then raise exception 'A positive payment, actual date and method are required.';end if;
 select greatest(coalesce(i.amount_paid,0),coalesce(sum(amount),0)) into paid from invoice_payments where invoice_id=i.id;
 if amt>i.total_amount-paid-coalesce((select sum(amount) from invoice_balance_writeoffs where invoice_id=i.id),0) then raise exception 'Payment exceeds the current unpaid invoice balance. Refresh the invoice.';end if;
 insert into bwc_fund_requests(id,branch_id,actor,action,input,before_state) values(p_request,p_branch,auth.uid(),'invoice_payment',p_input,jsonb_build_object('invoice',to_jsonb(i)));
 insert into invoice_payments(invoice_id,business_id,branch_id,payment_date,amount,payment_method,reference_number,notes,received_by,created_by)
 values(i.id,w.business_id,p_branch,dt,amt,method,nullif(trim(p_input->>'reference'),''),nullif(trim(p_input->>'notes'),''),null,auth.uid()) returning * into pay;
 paid:=paid+amt;
 update invoices set amount_paid=paid,status=case when paid>=total_amount then 'Paid' else 'Partially paid' end,payment_method=method where id=i.id;
 r:=jsonb_build_object('payment',to_jsonb(pay),'amount_paid',paid,'balance',greatest(0,i.total_amount-paid));
 update bwc_fund_requests set result=r where id=p_request;
 return r;
end $$;

create function public.bwc_funds_record_expenses(p_branch uuid,p_request uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare w bwc_fund_workspaces%rowtype;prior bwc_fund_requests%rowtype;x jsonb;e expenses%rowtype;r jsonb:='[]';qty numeric;cost numeric;
begin
 select * into w from bwc_fund_workspaces where branch_id=p_branch and active for update;
 if w.branch_id is null or not bwc_fund_member(p_branch) or not can_manage_expense_branch(w.business_id,p_branch) then raise exception 'Expenses edit access is required in this branch.';end if;
 if p_request is null or jsonb_typeof(p_input) is distinct from 'array' or jsonb_array_length(p_input) not between 1 and 100 then raise exception 'Choose 1 to 100 expense items.';end if;
 select * into prior from bwc_fund_requests where id=p_request;
 if found then
  if prior.branch_id<>p_branch or prior.actor<>auth.uid() or prior.action<>'expenses' or prior.input<>p_input then raise exception 'Request already used with different inputs.';end if;
  return prior.result;
 end if;
 insert into bwc_fund_requests(id,branch_id,actor,action,input) values(p_request,p_branch,auth.uid(),'expenses',p_input);
 for x in select * from jsonb_array_elements(p_input) loop
  qty:=(x->>'quantity')::numeric;cost:=(x->>'unit_amount')::numeric;
  if qty is null or qty<=0 or qty::text in ('NaN','Infinity','-Infinity') or cost is null or cost<=0 or cost::text in ('NaN','Infinity','-Infinity') or cost<>round(cost,2) or length(trim(coalesce(x->>'description','')))=0 then raise exception 'Each item needs a description, positive quantity and price.';end if;
  insert into expenses(business_id,branch_id,expense_date,supplier_name,receipt_number,category,description,quantity,unit_amount,payment_method,reference_number,remarks,created_by)
  values(w.business_id,p_branch,(x->>'expense_date')::date,x->>'supplier_name',x->>'receipt_number',x->>'category',x->>'description',qty,cost,x->>'payment_method',x->>'reference_number',x->>'remarks',auth.uid()) returning * into e;
  r:=r||jsonb_build_array(jsonb_build_object('id',e.id,'quantity',e.quantity,'unit_amount',e.unit_amount,'description',e.description));
 end loop;
 update bwc_fund_requests set result=r where id=p_request;
 return r;
end $$;
revoke all on function public.bwc_funds_record_payment(uuid,uuid,jsonb),public.bwc_funds_record_expenses(uuid,uuid,jsonb) from public,anon;
grant execute on function public.bwc_funds_record_payment(uuid,uuid,jsonb),public.bwc_funds_record_expenses(uuid,uuid,jsonb) to authenticated;
commit;
