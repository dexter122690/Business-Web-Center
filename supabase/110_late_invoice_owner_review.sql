-- Late-encoded pre-opening receipts require explicit owner review.
-- Installation does not create invoices, replay receipts or change balances.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

create table public.bwc_late_invoice_reviews (
 request_id uuid primary key,
 business_id uuid not null references businesses(id),
 branch_id uuid not null references branches(id),
 requested_by uuid not null references auth.users(id),
 fingerprint text not null,
 payload jsonb not null,
 services jsonb not null,
 parts jsonb not null,
 payment jsonb not null,
 pms jsonb not null,
 status text not null default 'pending' check(status in ('pending','approved','rejected','uploaded')),
 account_id uuid references bwc_fund_accounts(id),
 treatment text check(treatment in ('included','add')),
 account_opening_date date,
 account_opening_amount numeric(14,2),
 reason text,
 reviewed_by uuid references auth.users(id),
 reviewed_at timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 invoice_id uuid references invoices(id) on delete restrict
);
create table public.bwc_late_invoice_context (
 transaction_id bigint primary key,
 request_id uuid not null references bwc_late_invoice_reviews(request_id)
);
alter table bwc_late_invoice_reviews enable row level security;
alter table bwc_late_invoice_context enable row level security;
revoke all on bwc_late_invoice_reviews,bwc_late_invoice_context from public,anon,authenticated;

create function public.bwc_request_late_invoice_review(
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
 if method='cash' then select * into a from bwc_fund_accounts where branch_id=p_branch_id and kind='cih' and not archived;
 elsif method in ('online banking','bank transfer','online','gcash','maya','credit card','card') then select * into a from bwc_fund_accounts where branch_id=p_branch_id and digital_default and not archived;
 else raise exception 'This review is for cash or digital receipts before their account opening, not checks.';end if;
 if a.id is null or a.opening_date is null or dt>=a.opening_date then raise exception 'This payment does not need a pre-opening review. Check its actual payment date and cash receiver.';end if;
 fp:=encode(sha256(convert_to(jsonb_build_array(p_payload,p_services,p_parts,p_payment,p_pms)::text,'UTF8')),'hex');
 select * into r from bwc_late_invoice_reviews where request_id=p_request_id;
 if found then
  if r.requested_by<>auth.uid() or r.branch_id<>p_branch_id or r.business_id<>p_business_id or r.fingerprint<>fp then raise exception 'This review reference contains different saved details.';end if;
  return jsonb_build_object('status',r.status,'request_id',r.request_id);
 end if;
 insert into bwc_late_invoice_reviews(request_id,business_id,branch_id,requested_by,fingerprint,payload,services,parts,payment,pms)
 values(p_request_id,p_business_id,p_branch_id,auth.uid(),fp,p_payload,p_services,p_parts,p_payment,p_pms);
 return jsonb_build_object('status','pending','request_id',p_request_id);
end $fn$;

create function public.bwc_late_invoice_review_list(p_branch uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $fn$
declare biz uuid;own boolean;rows jsonb;accounts jsonb;
begin
 if auth.uid() is null or not bwc_fund_member(p_branch) then raise exception 'Branch access is required.';end if;
 select business_id into biz from bwc_fund_workspaces where branch_id=p_branch and active;
 own:=is_business_owner(biz);
 if not own and can_manage_invoice_branch(biz,p_branch) is distinct from true then raise exception 'Invoice-edit access is required.';end if;
 select coalesce(jsonb_agg(jsonb_build_object(
 'request_id',r.request_id,'client',r.payload->>'client_name','plate',r.payload->>'plate_number',
 'invoice_date',r.payload->>'invoice_date','payment_date',r.payment->>'date','method',r.payload->>'payment_method',
 'amount',r.payment->>'amount','status',r.status,'reason',r.reason,'created_at',r.created_at,
 'requested_by',coalesce(p.full_name,'Staff'),'invoice_id',r.invoice_id,
 'treatment',case when own then r.treatment else null end,
 'account_id',case when own then r.account_id else null end,
 'same_details',exists(select 1 from bwc_late_invoice_reviews d where d.request_id<>r.request_id and d.branch_id=r.branch_id and d.fingerprint=r.fingerprint and d.status<>'rejected'),
 'possible_existing',exists(select 1 from invoices i where i.branch_id=r.branch_id and lower(trim(i.client_name))=lower(trim(r.payload->>'client_name')) and lower(trim(i.plate_number))=lower(trim(r.payload->>'plate_number')) and i.invoice_date=(r.payload->>'invoice_date')::date and i.id is distinct from r.invoice_id)
 ) order by r.created_at desc),'[]') into rows from bwc_late_invoice_reviews r left join profiles p on p.id=r.requested_by
 where r.branch_id=p_branch and (own or r.requested_by=auth.uid());
 if own then select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'opening_date',opening_date) order by kind,name),'[]') into accounts from bwc_fund_accounts where branch_id=p_branch and not archived;end if;
 return jsonb_build_object('owner',own,'reviews',rows,'accounts',coalesce(accounts,'[]'::jsonb));
end $fn$;

create function public.bwc_decide_late_invoice_review(p_branch uuid,p_request uuid,p_input jsonb)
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
 if a.id is null or a.opening_date is null or dt>=a.opening_date then raise exception 'Choose the verified cash location with an opening after this actual receipt date.';end if;
 if exists(select 1 from bwc_late_invoice_reviews d where d.branch_id=p_branch and d.request_id<>p_request and d.fingerprint=r.fingerprint and d.status in ('approved','uploaded')) then raise exception 'Identical invoice details are already approved or uploaded. Reject this duplicate instead.';end if;
 update bwc_late_invoice_reviews set status='approved',account_id=a.id,treatment=treat,
 account_opening_date=a.opening_date,account_opening_amount=a.opening_amount,
 reason=note,reviewed_by=auth.uid(),reviewed_at=clock_timestamp() where request_id=p_request;
 return jsonb_build_object('status','approved');
end $fn$;

-- Preserve the existing transactional invoice creator; invoke only from checked wrapper.
alter function public.create_invoice_from_outbox(uuid,uuid,uuid,jsonb,jsonb,jsonb,jsonb,jsonb) rename to bwc_create_invoice_before_late_review;
revoke all on function public.bwc_create_invoice_before_late_review(uuid,uuid,uuid,jsonb,jsonb,jsonb,jsonb,jsonb) from public,anon,authenticated;

create function public.create_invoice_from_outbox(
 p_business_id uuid,p_branch_id uuid,p_request_id uuid,p_payload jsonb,
 p_services jsonb,p_parts jsonb,p_payment jsonb default '{}',p_pms jsonb default '{}'
) returns jsonb language plpgsql security definer set search_path=public as $fn$
declare r bwc_late_invoice_reviews%rowtype;result jsonb;payment jsonb;fp text;
begin
 if auth.uid() is null or can_manage_invoice_branch(p_business_id,p_branch_id) is distinct from true or not bwc_fund_member(p_branch_id) then raise exception 'Invoice-edit access to the original branch is required.';end if;
 payment:=p_payment-'late_review_upload';
 perform pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
 if exists(select 1 from invoice_upload_receipts where request_id=p_request_id) then
  return bwc_create_invoice_before_late_review(p_business_id,p_branch_id,p_request_id,p_payload,p_services,p_parts,payment,p_pms);
 end if;
 select * into r from bwc_late_invoice_reviews where request_id=p_request_id;
 if found then
  fp:=encode(sha256(convert_to(jsonb_build_array(p_payload,p_services,p_parts,payment,p_pms)::text,'UTF8')),'hex');
  if r.requested_by<>auth.uid() or r.business_id<>p_business_id or r.branch_id<>p_branch_id or r.fingerprint<>fp then raise exception 'Saved invoice details do not match the reviewed request.';end if;
  if r.status<>'approved' then raise exception 'Late payment is on hold for owner review. Do not create this invoice again.';end if;
  if coalesce((p_payment->>'late_review_upload')::boolean,false) is not true then raise exception 'Owner review is complete. Open the updated BWC tab and explicitly Retry upload for this held copy.';end if;
  insert into bwc_late_invoice_context(transaction_id,request_id) values(txid_current(),p_request_id);
 end if;
 result:=bwc_create_invoice_before_late_review(p_business_id,p_branch_id,p_request_id,p_payload,p_services,p_parts,payment,p_pms);
 if r.request_id is not null then
  update bwc_late_invoice_reviews set status='uploaded',invoice_id=(result->>'invoice_id')::uuid where request_id=p_request_id;
  delete from bwc_late_invoice_context where transaction_id=txid_current();
 end if;
 return result;
end $fn$;

alter table bwc_fund_payment_routes add column late_review_id uuid references bwc_late_invoice_reviews(request_id);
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
  select * into a from bwc_fund_accounts where branch_id=new.branch_id and digital_default and not archived;
  if not found then raise exception 'The owner must assign a default digital receiver for this branch before recording this payment.';end if;
 else raise exception 'Choose Cash, Check, Online banking, GCash, Maya or Credit card.';end if;
 if a.id is null or (r.request_id is null and method not in ('check','cheque') and (a.opening_date is null or new.payment_date<a.opening_date)) then
  raise exception 'Payment date is before the cash account opening. This saved invoice needs owner review; keep the actual received date.';
 end if;
 select 'INV-'||lpad(invoice_number::text,5,'0') into ref from invoices where id=new.invoice_id and branch_id=new.branch_id;
 insert into bwc_fund_payment_routes(payment_id,branch_id,account_id,account_name,method,amount,received_date,late_review_id)
 values(new.id,new.branch_id,a.id,a.name,method,new.amount,new.payment_date,r.request_id);
 if r.request_id is not null then
  if r.treatment='add' then insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor)
   values(a.id,a.opening_date,new.amount,coalesce(ref,new.id::text),'Opening reconciliation · client payment received '||new.payment_date::text,'invoice-payment:'||new.id,r.reviewed_by);end if;
 elsif method not in ('check','cheque') then
  insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor)
  values(a.id,new.payment_date,new.amount,coalesce(ref,new.id::text),'Client payment · '||a.name,'invoice-payment:'||new.id,auth.uid());
 end if;
 return new;
end $fn$;

revoke all on function public.bwc_request_late_invoice_review(uuid,uuid,uuid,jsonb,jsonb,jsonb,jsonb,jsonb),
 public.bwc_late_invoice_review_list(uuid),public.bwc_decide_late_invoice_review(uuid,uuid,jsonb),
 public.create_invoice_from_outbox(uuid,uuid,uuid,jsonb,jsonb,jsonb,jsonb,jsonb) from public,anon;
grant execute on function public.bwc_request_late_invoice_review(uuid,uuid,uuid,jsonb,jsonb,jsonb,jsonb,jsonb),
 public.bwc_late_invoice_review_list(uuid),public.bwc_decide_late_invoice_review(uuid,uuid,jsonb),
 public.create_invoice_from_outbox(uuid,uuid,uuid,jsonb,jsonb,jsonb,jsonb,jsonb) to authenticated;
notify pgrst,'reload schema';
commit;
