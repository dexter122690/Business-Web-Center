-- Assign an existing, unrouted digital receipt once. No automatic backfill.
-- Existing amounts, dates, invoice totals, cash rows and prior routes are retained.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

create function public.bwc_invoice_receiver_review(p_branch uuid,p_invoice uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare w bwc_fund_workspaces%rowtype; i invoices%rowtype; rows jsonb; names jsonb;
begin
 select * into w from bwc_fund_workspaces where branch_id=p_branch and active;
 if auth.uid() is null or w.branch_id is null or not bwc_fund_member(p_branch)
 or can_manage_invoice_branch(w.business_id,p_branch) is distinct from true then raise exception 'Invoice access is required in this branch.';end if;
 select * into i from invoices where id=p_invoice and branch_id=p_branch and business_id=w.business_id;
 if i.id is null then raise exception 'Invoice not found in this branch.';end if;
 select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'amount',p.amount,'date',p.payment_date,'method',p.payment_method,
 'receiver',coalesce(r.account_name,p.receiver_account_name),'assigned',r.payment_id is not null or p.receiver_account_id is not null)
 order by p.payment_date,p.created_at,p.id),'[]') into rows from invoice_payments p
 left join bwc_fund_payment_routes r on r.payment_id=p.id
 where p.invoice_id=i.id and p.branch_id=p_branch and p.business_id=w.business_id
 and lower(trim(p.payment_method)) in ('online banking','bank transfer','online','gcash','maya','credit card','card');
 select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name) order by lower(name),id),'[]') into names
 from bwc_fund_accounts where branch_id=p_branch and kind='person' and not archived;
 return jsonb_build_object('invoice_id',i.id,'invoice_number',i.invoice_number,'can_assign',is_business_owner(w.business_id),'payments',rows,'accounts',names);
end $$;

create function public.bwc_assign_invoice_receiver(p_branch uuid,p_request uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare w bwc_fund_workspaces%rowtype; i invoices%rowtype; p invoice_payments%rowtype; a bwc_fund_accounts%rowtype;
 prior bwc_fund_requests%rowtype; v_result jsonb; why text; ref text;
begin
 select * into w from bwc_fund_workspaces where branch_id=p_branch and active for update;
 if auth.uid() is null or w.branch_id is null or not bwc_fund_member(p_branch)
 or is_business_owner(w.business_id) is distinct from true
 or can_manage_invoice_branch(w.business_id,p_branch) is distinct from true then raise exception 'Only the branch business owner can assign a historical payment receiver.';end if;
 if p_request is null or jsonb_typeof(p_input) is distinct from 'object' then raise exception 'A unique request and receipt details are required.';end if;
 select * into prior from bwc_fund_requests where id=p_request;
 if found then
  if prior.branch_id<>p_branch or prior.actor<>auth.uid() or prior.action<>'assign_invoice_receiver' or prior.input<>p_input then raise exception 'This request was already used with different inputs.';end if;
  if prior.result is null then raise exception 'This request needs owner review before retrying.';end if;
  return prior.result;
 end if;
 why:=trim(coalesce(p_input->>'reason',''));
 if length(why) not between 5 and 500 or coalesce((p_input->>'confirmed')::boolean,false) is not true then
  raise exception 'Confirm the actual receiver and that this receipt is not already included in cash entries or opening funds. Enter a reason.';end if;
 select * into i from invoices where id=(p_input->>'invoice_id')::uuid and branch_id=p_branch and business_id=w.business_id for update;
 if i.id is null then raise exception 'Invoice not found in this branch.';end if;
 select * into p from invoice_payments where id=(p_input->>'payment_id')::uuid and invoice_id=i.id
 and branch_id=p_branch and business_id=w.business_id for update;
 if p.id is null then raise exception 'The selected payment was not found in this invoice.';end if;
 if exists(select 1 from bwc_fund_payment_routes where payment_id=p.id) or p.receiver_account_id is not null or p.receiver_account_name is not null then
  raise exception 'This payment already has a saved receiver. Refresh its payment history; do not add it again.';end if;
 if p.amount is distinct from (p_input->>'amount')::numeric or p.payment_date is distinct from (p_input->>'date')::date
 or p.payment_method is distinct from p_input->>'method' then raise exception 'The saved payment changed. Reload and review it before assigning a receiver.';end if;
 if lower(trim(p.payment_method)) not in ('online banking','bank transfer','online','gcash','maya','credit card','card') or p.amount<=0 then
  raise exception 'Only an existing positive digital payment can be assigned here. Cash and checks keep their own cash controls.';end if;
 select * into a from bwc_fund_accounts where id=(p_input->>'receiver_account_id')::uuid and branch_id=p_branch and kind='person' and not archived for update;
 if a.id is null then raise exception 'Choose an active named receiver from this branch.';end if;
 if a.opening_date is null or p.payment_date<a.opening_date then raise exception 'This receipt is before the selected account opening. Review its opening reconciliation first; do not change the actual payment date.';end if;
 if exists(select 1 from bwc_fund_entries where source_key='invoice-payment:'||p.id) then raise exception 'This receipt already has a cash entry. Owner reconciliation is required; nothing was added.';end if;
 -- Save the before image for an auditable, exact retry. No direct route rewriting.
 insert into bwc_fund_requests(id,branch_id,actor,action,input,before_state)
 values(p_request,p_branch,auth.uid(),'assign_invoice_receiver',p_input,jsonb_build_object('payment',to_jsonb(p),'invoice_amount_paid',i.amount_paid));
 update invoice_payments set receiver_account_id=a.id,receiver_account_name=a.name where id=p.id;
 insert into bwc_fund_payment_routes(payment_id,branch_id,account_id,account_name,method,amount,received_date)
 values(p.id,p_branch,a.id,a.name,lower(trim(p.payment_method)),p.amount,p.payment_date);
 ref:='INV-'||lpad(i.invoice_number::text,5,'0');
 insert into bwc_fund_entries(account_id,request_id,entry_date,amount,reference,description,source_key,actor)
 values(a.id,p_request,p.payment_date,p.amount,ref,'Client payment · historical receiver assigned · '||a.name,'invoice-payment:'||p.id,auth.uid());
 update bwc_fund_workspaces set revision=revision+1 where branch_id=p_branch;
 v_result:=jsonb_build_object('invoice_id',i.id,'payment_id',p.id,'receiver',a.name,'amount',p.amount,'date',p.payment_date,'status','assigned');
 update bwc_fund_requests set result=v_result where id=p_request;
 return v_result;
end $$;
revoke all on function public.bwc_invoice_receiver_review(uuid,uuid),public.bwc_assign_invoice_receiver(uuid,uuid,jsonb) from public,anon;
grant execute on function public.bwc_invoice_receiver_review(uuid,uuid),public.bwc_assign_invoice_receiver(uuid,uuid,jsonb) to authenticated;
commit;
