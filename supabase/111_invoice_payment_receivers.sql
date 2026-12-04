-- Explicit receiver per digital payment. No ledger replay or historical backfill.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
alter table public.invoice_payments add column receiver_account_id uuid references public.bwc_fund_accounts(id);
alter table public.invoice_payments add column receiver_account_name text;

-- Preserve saved outbox fingerprints: old copies have no new JSON keys.
do $patch$ declare d text;needle text;begin
 d:=pg_get_functiondef('public.bwc_create_invoice_before_late_review(uuid,uuid,uuid,jsonb,jsonb,jsonb,jsonb,jsonb)'::regprocedure);
 needle:='insert into invoice_payments(invoice_id,business_id,branch_id,payment_date,amount,payment_method,reference_number,notes,created_by)';
 if position(needle in d)=0 or position('''Initial payment recorded when the invoice was created.'',auth.uid());' in d)=0 then raise exception 'Unexpected invoice creator. No changes installed.';end if;
 d:=replace(d,needle,replace(needle,'created_by)','created_by,receiver_account_id)'));
 d:=replace(d,'''Initial payment recorded when the invoice was created.'',auth.uid());','''Initial payment recorded when the invoice was created.'',auth.uid(),nullif(p_payment->>''receiver_account_id'','''')::uuid);');
 execute d;
end $patch$;

-- Validate and snapshot the account label before the existing atomic route runs.
create function public.bwc_invoice_receiver_snapshot() returns trigger
language plpgsql security definer set search_path=public as $fn$
declare w bwc_fund_workspaces%rowtype;a bwc_fund_accounts%rowtype;r bwc_late_invoice_reviews%rowtype;m text;
begin
 select * into w from bwc_fund_workspaces where branch_id=new.branch_id and active for update;
 if not found then new.receiver_account_id:=null;new.receiver_account_name:=null;return new;end if;
 if auth.uid() is null or new.business_id<>w.business_id or can_manage_invoice_branch(w.business_id,new.branch_id) is distinct from true then raise exception 'Invoice payment access is required in this branch.';end if;
 m:=lower(trim(new.payment_method));
 select review.* into r from bwc_late_invoice_context c join bwc_late_invoice_reviews review on review.request_id=c.request_id
 where c.transaction_id=txid_current() and review.status='approved' and review.branch_id=new.branch_id and review.requested_by=auth.uid();
 if r.request_id is not null then select * into a from bwc_fund_accounts where id=r.account_id and branch_id=new.branch_id and not archived;
 elsif m='cash' then select * into a from bwc_fund_accounts where branch_id=new.branch_id and kind='cih' and not archived;
 elsif m in ('check','cheque') then select * into a from bwc_fund_accounts where branch_id=new.branch_id and kind='bank' and not archived;
 elsif m in ('online banking','bank transfer','online','gcash','maya','credit card','card') then
  select * into a from bwc_fund_accounts where id=new.receiver_account_id and branch_id=new.branch_id and kind='person' and not archived;
  if not found then raise exception 'Choose the payment receiver for this digital payment. Pending saved copies require owner review.';end if;
 else raise exception 'Choose Cash, Check, Online banking, GCash, Maya or Credit card.';end if;
 if a.id is null then raise exception 'The chosen payment account is unavailable. Refresh and review the receiver.';end if;
 new.receiver_account_id:=a.id;new.receiver_account_name:=a.name;return new;
end $fn$;
revoke all on function public.bwc_invoice_receiver_snapshot() from public,anon,authenticated;
create trigger bwc_invoice_receiver_snapshot before insert on public.invoice_payments for each row execute function public.bwc_invoice_receiver_snapshot();

create or replace function public.bwc_funds_record_payment(p_branch uuid,p_request uuid,p_input jsonb)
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
 insert into invoice_payments(invoice_id,business_id,branch_id,payment_date,amount,payment_method,reference_number,notes,received_by,created_by,receiver_account_id)
 values(i.id,w.business_id,p_branch,dt,amt,method,nullif(trim(p_input->>'reference'),''),nullif(trim(p_input->>'notes'),''),null,auth.uid(),nullif(p_input->>'receiver_account_id','')::uuid) returning * into pay;
 paid:=paid+amt;
 update invoices set amount_paid=paid,status=case when paid>=total_amount then 'Paid' else 'Partially paid' end,payment_method=method where id=i.id;
 r:=jsonb_build_object('payment',to_jsonb(pay),'amount_paid',paid,'balance',greatest(0,i.total_amount-paid));
 update bwc_fund_requests set result=r where id=p_request;
 return r;
end $$;

create or replace function public.bwc_request_late_invoice_review(
 p_business_id uuid,p_branch_id uuid,p_request_id uuid,p_payload jsonb,
 p_services jsonb,p_parts jsonb,p_payment jsonb default '{}',p_pms jsonb default '{}'
) returns jsonb language plpgsql security definer set search_path=public as $fn$
declare w bwc_fund_workspaces%rowtype;a bwc_fund_accounts%rowtype;r bwc_late_invoice_reviews%rowtype;
 fp text;method text;amt numeric;dt date;invoice_dt date;
begin
 if auth.uid() is null or can_manage_invoice_branch(p_business_id,p_branch_id) is distinct from true or not bwc_fund_member(p_branch_id) then raise exception 'Invoice-edit access to the original branch is required.';end if;
 select * into w from bwc_fund_workspaces where branch_id=p_branch_id and business_id=p_business_id and active for update;
 if not found or p_request_id is null then raise exception 'Select an active cash-fund branch and a saved invoice request.';end if;
 if jsonb_typeof(p_payload) is distinct from 'object' or jsonb_typeof(p_services) is distinct from 'array' or jsonb_typeof(p_parts) is distinct from 'array' or jsonb_typeof(p_payment) is distinct from 'object' or jsonb_typeof(p_pms) is distinct from 'object' or octet_length(jsonb_build_array(p_payload,p_services,p_parts,p_payment,p_pms)::text)>1000000 then raise exception 'Invalid saved invoice review.';end if;
 if exists(select 1 from invoice_upload_receipts where request_id=p_request_id) then raise exception 'This request is already uploaded. Refresh the invoice list; do not create it again.';end if;
 amt:=(p_payment->>'amount')::numeric;dt:=(p_payment->>'date')::date;invoice_dt:=(p_payload->>'invoice_date')::date;method:=lower(trim(p_payload->>'payment_method'));
 if amt is null or amt<=0 or amt>999999999999.99 or amt::text in ('NaN','Infinity','-Infinity') or amt<>round(amt,2) or dt is null or not isfinite(dt) or invoice_dt is null or not isfinite(invoice_dt) or nullif(trim(p_payload->>'client_name'),'') is null or nullif(trim(p_payload->>'plate_number'),'') is null then raise exception 'Review requires an actual positive payment, valid invoice and payment dates, client and plate.';end if;
 fp:=encode(sha256(convert_to(jsonb_build_array(p_payload,p_services,p_parts,p_payment,p_pms)::text,'UTF8')),'hex');
 select * into r from bwc_late_invoice_reviews where request_id=p_request_id;
 if found then
  if r.requested_by<>auth.uid() or r.branch_id<>p_branch_id or r.business_id<>p_business_id or r.fingerprint<>fp then raise exception 'This review reference contains different saved details.';end if;
  return jsonb_build_object('status',r.status,'request_id',r.request_id);
 end if;
 if method='cash' then select * into a from bwc_fund_accounts where branch_id=p_branch_id and kind='cih' and not archived;
 elsif method in ('online banking','bank transfer','online','gcash','maya','credit card','card') then select * into a from bwc_fund_accounts where branch_id=p_branch_id and kind='person' and not archived and (nullif(p_payment->>'receiver_account_id','') is null or id=(p_payment->>'receiver_account_id')::uuid) order by opening_date desc nulls last,id limit 1;
 else raise exception 'This review is for cash or digital receipts before their account opening, not checks.';end if;
 if a.id is null or a.opening_date is null or (dt>=a.opening_date and (method='cash' or nullif(p_payment->>'receiver_account_id','') is not null)) then raise exception 'This payment does not need an owner review. Check its actual payment date and cash receiver.';end if;
 insert into bwc_late_invoice_reviews(request_id,business_id,branch_id,requested_by,fingerprint,payload,services,parts,payment,pms)
 values(p_request_id,p_business_id,p_branch_id,auth.uid(),fp,p_payload,p_services,p_parts,p_payment,p_pms);
 return jsonb_build_object('status','pending','request_id',p_request_id);
end $fn$;

create or replace function public.bwc_decide_late_invoice_review(p_branch uuid,p_request uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=public as $fn$
declare w bwc_fund_workspaces%rowtype;r bwc_late_invoice_reviews%rowtype;a bwc_fund_accounts%rowtype;
 choice text;note text;dest uuid;treat text;dt date;
begin
 select * into w from bwc_fund_workspaces where branch_id=p_branch and active for update;
 if auth.uid() is null or w.branch_id is null or not bwc_fund_member(p_branch) or not is_business_owner(w.business_id) then raise exception 'Only the business owner can review pre-opening receipts.';end if;
 choice:=p_input->>'decision';note:=trim(coalesce(p_input->>'reason',''));dest:=nullif(p_input->>'account','')::uuid;treat:=p_input->>'treatment';
 if choice not in ('approve','reject') or choice is null or length(note) not between 5 and 500 or coalesce((p_input->>'confirmed')::boolean,false) is not true then raise exception 'Choose a decision, enter the review reason and confirm the duplicate check.';end if;
 select * into r from bwc_late_invoice_reviews where request_id=p_request and branch_id=p_branch for update;
 if not found then raise exception 'Review request was not found in this branch.';end if;
 if r.status<>'pending' then
  if r.reviewed_by=auth.uid() and r.reason=note and ((choice='reject' and r.status='rejected') or (choice='approve' and r.status in ('approved','uploaded') and r.account_id=dest and r.treatment=treat)) then return jsonb_build_object('status',r.status);end if;
  raise exception 'This request has already been reviewed. Refresh the list; do not approve it again.';
 end if;
 if choice='reject' then
  update bwc_late_invoice_reviews set status='rejected',reason=note,reviewed_by=auth.uid(),reviewed_at=clock_timestamp() where request_id=p_request;
  return jsonb_build_object('status','rejected');
 end if;
 if treat is null or treat not in ('included','add') then raise exception 'Confirm whether this money is already included in the opening funds or still needs adding.';end if;
 select * into a from bwc_fund_accounts where id=dest and branch_id=p_branch and not archived;
 dt:=(r.payment->>'date')::date;
 if a.id is null or a.opening_date is null then raise exception 'Choose the verified cash location with a confirmed opening date.';end if;
 if dt>=a.opening_date and (treat<>'add' or (lower(trim(r.payload->>'payment_method'))<>'cash' and a.kind<>'person')) then raise exception 'A payment on or after account opening must be added once to its named receiver, not marked included in opening.';end if;
 if exists(select 1 from bwc_late_invoice_reviews d where d.branch_id=p_branch and d.request_id<>p_request and d.fingerprint=r.fingerprint and d.status in ('approved','uploaded')) then raise exception 'Identical invoice details are already approved or uploaded. Reject this duplicate instead.';end if;
 update bwc_late_invoice_reviews set status='approved',account_id=a.id,treatment=treat,
 account_opening_date=a.opening_date,account_opening_amount=a.opening_amount,
 reason=note,reviewed_by=auth.uid(),reviewed_at=clock_timestamp() where request_id=p_request;
 return jsonb_build_object('status','approved');
end $fn$;

create or replace function public.bwc_fund_route_invoice() returns trigger language plpgsql security definer set search_path=public as $fn$
declare w bwc_fund_workspaces%rowtype;a bwc_fund_accounts%rowtype;r bwc_late_invoice_reviews%rowtype;method text;ref text;
begin
 if tg_op<>'INSERT' then
  if exists(select 1 from bwc_fund_payment_routes where payment_id=old.id) and
   (tg_op='DELETE' or (to_jsonb(new)-'notes'-'received_by'-'updated_at') is distinct from (to_jsonb(old)-'notes'-'received_by'-'updated_at')) then
   raise exception 'This receipt has a saved cash destination. Preserve it and request an owner-reviewed payment correction.';
  end if;
  if tg_op='DELETE' then return old;end if;return new;
 end if;
 select * into w from bwc_fund_workspaces where branch_id=new.branch_id and active for update;
 if not found then return new;end if;
 if new.business_id<>w.business_id or not can_manage_invoice_branch(w.business_id,new.branch_id) then raise exception 'Invoice payment access is required in this branch.';end if;
 method:=lower(trim(new.payment_method));
 select review.* into r from bwc_late_invoice_context ctx join bwc_late_invoice_reviews review on review.request_id=ctx.request_id
 where ctx.transaction_id=txid_current() and review.status='approved' and review.branch_id=new.branch_id and review.requested_by=auth.uid();
 if r.request_id is not null then
  select * into a from bwc_fund_accounts where id=r.account_id and branch_id=new.branch_id and not archived;
  if a.id is null or a.opening_date is distinct from r.account_opening_date or a.opening_amount is distinct from r.account_opening_amount or new.payment_date is distinct from (r.payment->>'date')::date or new.amount is distinct from (r.payment->>'amount')::numeric or method is distinct from lower(trim(r.payload->>'payment_method')) then raise exception 'Reviewed cash setup changed. Do not upload until the owner reviews the opening reconciliation.';end if;
 elsif method='cash' then select * into a from bwc_fund_accounts where branch_id=new.branch_id and kind='cih';
 elsif method in ('check','cheque') then select * into a from bwc_fund_accounts where branch_id=new.branch_id and kind='bank';
 elsif method in ('online banking','bank transfer','online','gcash','maya','credit card','card') then
  select * into a from bwc_fund_accounts where id=new.receiver_account_id and branch_id=new.branch_id and kind='person' and not archived;
  if not found then raise exception 'Choose the payment receiver for this digital payment. Pending saved copies require owner review.';end if;
 else raise exception 'Choose Cash, Check, Online banking, GCash, Maya or Credit card.';end if;
 if a.id is null or (r.request_id is null and method not in ('check','cheque') and (a.opening_date is null or new.payment_date<a.opening_date)) then
  raise exception 'Payment date is before the cash account opening. This saved invoice needs owner review; keep the actual received date.';
 end if;
 select 'INV-'||lpad(invoice_number::text,5,'0') into ref from invoices where id=new.invoice_id and branch_id=new.branch_id;
 insert into bwc_fund_payment_routes(payment_id,branch_id,account_id,account_name,method,amount,received_date,late_review_id)
 values(new.id,new.branch_id,a.id,a.name,method,new.amount,new.payment_date,r.request_id);
 if r.request_id is not null then
  if r.treatment='add' then insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor)
   values(a.id,greatest(a.opening_date,new.payment_date),new.amount,coalesce(ref,new.id::text),case when new.payment_date<a.opening_date then 'Opening reconciliation · client payment received '||new.payment_date::text else 'Client payment · owner-reviewed receiver' end,'invoice-payment:'||new.id,r.reviewed_by);end if;
 elsif method not in ('check','cheque') then
  insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor)
  values(a.id,new.payment_date,new.amount,coalesce(ref,new.id::text),'Client payment · '||a.name,'invoice-payment:'||new.id,auth.uid());
 end if;
 return new;
end $fn$;


-- Only names, no balances or bank access, for the branch's invoice form.
create function public.bwc_invoice_receivers(p_branch uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $fn$
declare biz uuid;enabled boolean;rows jsonb;
begin
 select business_id into biz from branches where id=p_branch and is_active;
 if auth.uid() is null or biz is null or not bwc_fund_member(p_branch) or can_manage_invoice_branch(biz,p_branch) is distinct from true then raise exception 'Invoice-edit access is required in this branch.';end if;
 select coalesce(bool_or(active),false) into enabled from bwc_fund_workspaces where branch_id=p_branch;
 select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name) order by name,id),'[]') into rows from bwc_fund_accounts where branch_id=p_branch and kind='person' and not archived;
 return jsonb_build_object('enabled',enabled,'accounts',rows);
end $fn$;
-- Read existing saved route snapshots without rewriting old payment records.
create function public.bwc_invoice_payment_accounts(p_branch uuid,p_invoice uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $fn$
declare i invoices%rowtype;rows jsonb;
begin
 select * into i from invoices where id=p_invoice and branch_id=p_branch;
 if auth.uid() is null or i.id is null or not bwc_fund_member(p_branch) or can_view_invoice_branch(i.business_id,p_branch) is distinct from true then raise exception 'Invoice-view access is required in this branch.';end if;
 select coalesce(jsonb_agg(jsonb_build_object('payment_id',r.payment_id,'name',r.account_name)),'[]') into rows
 from bwc_fund_payment_routes r join invoice_payments p on p.id=r.payment_id where p.invoice_id=p_invoice and p.branch_id=p_branch and r.branch_id=p_branch;
 return rows;
end $fn$;
revoke all on function public.bwc_invoice_receivers(uuid),public.bwc_invoice_payment_accounts(uuid,uuid) from public,anon;
grant execute on function public.bwc_invoice_receivers(uuid),public.bwc_invoice_payment_accounts(uuid,uuid) to authenticated;

-- Retain old metadata/history, but stop new default assignments and remove its
-- archive restriction. No existing account row is changed during installation.
do $patch$ declare d text;needle text;begin
 d:=pg_get_functiondef('public.bwc_funds_mutate(uuid,uuid,text,jsonb)'::regprocedure);
 needle:='if coalesce((p_input->>''digital_default'')::boolean,false) and exists(select 1 from bwc_fund_accounts where branch_id=p_branch and digital_default and id is distinct from a.id) then raise exception ''Unassign the current digital receiver before assigning another.'';end if;';
 if position(needle in d)=0 then raise exception 'Unexpected cash-holder function. No changes installed.';end if;
 d:=replace(d,needle,'if coalesce((p_input->>''digital_default'')::boolean,false) then raise exception ''Default receivers are no longer used. Choose a receiver on each digital payment.'';end if;');
 d:=replace(d,'a.kind<>''person'' or a.digital_default or bwc_fund_balance','a.kind<>''person'' or bwc_fund_balance');
 d:=replace(d,'Only a zero-balance name without default assignment can be removed.','Only a zero-balance name can be removed.');
 d:=replace(d,'set archived=true,','set archived=true,digital_default=false,');
 execute d;
end $patch$;
notify pgrst,'reload schema';
commit;
