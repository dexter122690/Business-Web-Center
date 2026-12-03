-- Connect only FUTURE payments/expenses to the additive ledger from 106.
-- No historic invoice, expense, cash row, PO or payslip is backfilled/relabelled.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
create table public.bwc_fund_payment_routes(
 payment_id uuid primary key references public.invoice_payments(id) on delete restrict,
 branch_id uuid not null references public.bwc_fund_workspaces(branch_id),account_id uuid not null references public.bwc_fund_accounts(id),
 account_name text not null,method text not null,amount numeric(14,2) not null,received_date date not null,
 check_cleared boolean not null default false,cleared_date date,clearing_reference text,
 created_at timestamptz not null default clock_timestamp()
);
create table public.bwc_fund_expense_links(
 expense_id uuid primary key,branch_id uuid not null references public.bwc_fund_workspaces(branch_id),
 account_id uuid not null references public.bwc_fund_accounts(id),account_name text not null,
 amount numeric(14,2) not null,entry_date date not null,revision integer not null default 1,voided boolean not null default false
);
create table public.bwc_fund_connection_backups(name text primary key,definition text not null);
insert into public.bwc_fund_connection_backups select oid::regprocedure::text,pg_get_functiondef(oid) from pg_proc where oid in
 ('public.sync_invoice_payment_cash(uuid,uuid)'::regprocedure,'public.post_purchase_order_cash_104(uuid,text)'::regprocedure,
 'public.receive_purchase_order_to_tracker(uuid,uuid,uuid,text,text,jsonb)'::regprocedure,'public.purchase_order_receive_preview(uuid,uuid,uuid)'::regprocedure);
insert into public.bwc_fund_connection_backups select oid::regprocedure::text,pg_get_functiondef(oid) from pg_proc where pronamespace='public'::regnamespace and proname='void_expense_with_cash' on conflict do nothing;
alter table public.bwc_fund_payment_routes enable row level security;
alter table public.bwc_fund_expense_links enable row level security;
alter table public.bwc_fund_connection_backups enable row level security;
revoke all on public.bwc_fund_payment_routes,public.bwc_fund_expense_links,public.bwc_fund_connection_backups from public,anon,authenticated;
alter table public.expenses add column cash_fund_name text;

create function public.bwc_fund_source_id(p_value text) returns uuid language plpgsql immutable as $$
begin
 if coalesce(p_value,'') ~ '^Fund:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then return substring(p_value from 6)::uuid;end if;
 return null;
end $$;
create function public.bwc_fund_route_invoice() returns trigger language plpgsql security definer set search_path=public as $$
declare w bwc_fund_workspaces%rowtype;a bwc_fund_accounts%rowtype;method text;ref text;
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
 if method='cash' then select * into a from bwc_fund_accounts where branch_id=new.branch_id and kind='cih';
 elsif method in ('check','cheque') then select * into a from bwc_fund_accounts where branch_id=new.branch_id and kind='bank';
 elsif method in ('online banking','bank transfer','online','gcash','maya','credit card','card') then
  select * into a from bwc_fund_accounts where branch_id=new.branch_id and digital_default and not archived;
  if not found then raise exception 'The owner must assign a default digital receiver for this branch before recording this payment.';end if;
 else raise exception 'Choose Cash, Check, Online banking, GCash, Maya or Credit card.';end if;
 if a.id is null or (method not in ('check','cheque') and (a.opening_date is null or new.payment_date<a.opening_date)) then raise exception 'Payment date is before the cash account opening. Review the actual received date.';end if;
 select 'INV-'||lpad(invoice_number::text,5,'0') into ref from invoices where id=new.invoice_id and branch_id=new.branch_id;
 insert into bwc_fund_payment_routes(payment_id,branch_id,account_id,account_name,method,amount,received_date)
 values(new.id,new.branch_id,a.id,a.name,method,new.amount,new.payment_date);
 if method not in ('check','cheque') then
  insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor)
  values(a.id,new.payment_date,new.amount,coalesce(ref,new.id::text),'Client payment · '||a.name,'invoice-payment:'||new.id,auth.uid());
 end if;
 return new;
end $$;
create trigger bwc_fund_invoice_route after insert on public.invoice_payments for each row execute function public.bwc_fund_route_invoice();
create trigger bwc_fund_invoice_guard before update or delete on public.invoice_payments for each row execute function public.bwc_fund_route_invoice();

-- Existing sync remains responsible for historical payments only. New cash
-- receipts are posted atomically by the invoice payment trigger, not twice.
do $$ declare d text;needle text;begin
 d:=pg_get_functiondef('public.sync_invoice_payment_cash(uuid,uuid)'::regprocedure);
 needle:='and lower(trim(coalesce(payment.payment_method, ''''))) = ''cash''';
 if strpos(d,needle)>0 then
  execute replace(d,needle,needle||' and not exists(select 1 from public.bwc_fund_payment_routes route where route.payment_id=payment.id)');
 else
  -- The live idempotent-upsert variant uses alias p and preserves unchanged rows.
  needle:='and lower(trim(p.payment_method))=''cash''';
  if strpos(d,needle)=0 or strpos(lower(d),'on conflict(branch_id,source_key) do update')=0 then raise exception 'Unexpected invoice cash sync. Review before applying cash-fund connections.';end if;
  execute replace(d,needle,needle||' and not exists(select 1 from public.bwc_fund_payment_routes route where route.payment_id=p.id)');
 end if;
end $$;

create function public.bwc_fund_sync_expense() returns trigger language plpgsql security definer set search_path=public as $$
declare w bwc_fund_workspaces%rowtype;a bwc_fund_accounts%rowtype;link bwc_fund_expense_links%rowtype;
 bid uuid;eid uuid;aid uuid;amt numeric;dt date;ref text;rev integer;
begin
 bid:=case when tg_op='DELETE' then old.branch_id else new.branch_id end;
 eid:=case when tg_op='DELETE' then old.id else new.id end;
 select * into w from bwc_fund_workspaces where branch_id=bid and active for update;
 if not found then if tg_op='DELETE' then return old;else return new;end if;end if;
 select * into link from bwc_fund_expense_links where expense_id=eid;
 if tg_op='UPDATE' and (new.business_id<>old.business_id or new.branch_id<>old.branch_id or new.id<>old.id) then raise exception 'A cash-linked expense cannot move between branches.';end if;
 if tg_op='UPDATE' and new.quantity=old.quantity and new.unit_amount=old.unit_amount and new.expense_date=old.expense_date and new.payment_method is not distinct from old.payment_method then new.cash_fund_name:=old.cash_fund_name;return new;end if;
 if tg_op<>'DELETE' then
  aid:=bwc_fund_source_id(new.payment_method);
  if aid is null then
   -- System write-offs record a loss, not a new supplier payment.
   if (to_jsonb(new)->>'invoice_writeoff_id') is not null then return new;end if;
   if tg_op='INSERT' or link.expense_id is not null then raise exception 'Refresh BWC and choose CIH, CIB, Petty Cash or a named business fund as Payment source.';end if;
   raise exception 'Historical payment sources require an owner-reviewed cash correction. Category-only changes are still allowed.';
  end if;
  select * into a from bwc_fund_accounts where id=aid and branch_id=bid and not archived;
  if not found or new.business_id<>w.business_id then raise exception 'Choose an active payment source in this branch.';end if;
  amt:=round(new.quantity*new.unit_amount,2);dt:=new.expense_date;ref:=coalesce(nullif(new.receipt_number,''),new.reference_number,eid::text);
 end if;
 if not can_manage_expense_branch(w.business_id,bid) then raise exception 'Expenses edit access is required.';end if;
 -- Corrections append reversals. Posted history is never overwritten/deleted.
 rev:=coalesce(link.revision,0)+1;
 if link.expense_id is not null and not link.voided and link.amount>0 then
  if exists(select 1 from bwc_fund_accounts where id=link.account_id and kind='bank') and not is_business_owner(w.business_id) then raise exception 'Only the owner can correct a bank-funded expense.';end if;
  insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor)
   values(link.account_id,link.entry_date,link.amount,eid::text,'Expense correction / reversal','expense-reversal:'||eid||':'||rev,auth.uid());
 end if;
 if tg_op='DELETE' then
  if link.expense_id is not null then update bwc_fund_expense_links set voided=true,revision=rev where expense_id=eid;end if;return old;
 end if;
 if amt<0 then raise exception 'Expense amount cannot be negative.';end if;
 if amt>0 then
  perform bwc_fund_require_spend(a.id,bid,amt,dt);
  insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor)
   values(a.id,dt,-amt,ref,new.description,'expense:'||eid||':'||rev,auth.uid());
 end if;
 insert into bwc_fund_expense_links(expense_id,branch_id,account_id,account_name,amount,entry_date,revision)
 values(eid,bid,a.id,a.name,amt,dt,rev) on conflict(expense_id) do update set account_id=excluded.account_id,account_name=excluded.account_name,amount=excluded.amount,entry_date=excluded.entry_date,revision=excluded.revision,voided=false;
 new.cash_fund_name:=a.name;return new;
end $$;
create trigger bwc_fund_expense_sync before insert or update or delete on public.expenses for each row execute function public.bwc_fund_sync_expense();

-- Preserve the received PO's stock, basecoat, receipt and category safeguards.
-- Fund-token receipts already post through the atomic expense trigger above.
alter function public.post_purchase_order_cash_104(uuid,text) rename to post_purchase_order_cash_before_funds;
revoke all on function public.post_purchase_order_cash_before_funds(uuid,text) from public,anon,authenticated;
create function public.post_purchase_order_cash_104(p_order_id uuid,p_reason text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare po purchase_orders%rowtype;a bwc_fund_accounts%rowtype;amt numeric;
begin
 select * into po from purchase_orders where id=p_order_id;
 if bwc_fund_source_id(po.payment_method) is null then return post_purchase_order_cash_before_funds(p_order_id,p_reason);end if;
 if not can_receive_tracker_purchase_order(po.business_id,po.branch_id) then raise exception 'Branch PO receiving access is required.';end if;
 select * into a from bwc_fund_accounts where id=bwc_fund_source_id(po.payment_method) and branch_id=po.branch_id and not archived;
 if a.id is null or po.status<>'Received' or not exists(select 1 from purchase_order_receipts where purchase_order_id=po.id) then raise exception 'A valid source and confirmed PO receipt are required.';end if;
 if exists(select 1 from purchase_order_receipt_lines r join expenses e on e.id=r.expense_id left join bwc_fund_expense_links l on l.expense_id=e.id
  where r.purchase_order_id=po.id and (l.expense_id is null or l.voided or l.account_id<>a.id or l.amount<>round(e.quantity*e.unit_amount,2) or l.entry_date<>e.expense_date or e.payment_method<>po.payment_method)) then raise exception 'PO expense and cash links do not match.';end if;
 select coalesce(sum(l.amount),0) into amt from bwc_fund_expense_links l join purchase_order_receipt_lines r on r.expense_id=l.expense_id where r.purchase_order_id=po.id;
 return jsonb_build_object('cash_account',a.name,'cash_amount',amt,'cash_recorded',true,'cash_balance_after',case when a.kind<>'bank' or bwc_fund_bank_view(po.branch_id) then bwc_fund_balance(a.id) else null end);
end $$;
do $$ declare d text;needle text;begin
 d:=pg_get_functiondef('public.receive_purchase_order_to_tracker(uuid,uuid,uuid,text,text,jsonb)'::regprocedure);
 needle:='po.payment_method not in (''CIB'',''Petty Cash'',''Authorized Manager'')';
 if strpos(d,needle)=0 then raise exception 'Unexpected receiving wrapper.';end if;
 execute replace(d,needle,'('||needle||' and public.bwc_fund_source_id(po.payment_method) is null)');
end $$;
alter function public.purchase_order_receive_preview(uuid,uuid,uuid) rename to purchase_order_receive_preview_before_funds;
revoke all on function public.purchase_order_receive_preview_before_funds(uuid,uuid,uuid) from public,anon,authenticated;
create function public.purchase_order_receive_preview(p_business_id uuid,p_branch_id uuid,p_order_id uuid) returns jsonb
language plpgsql security definer set search_path=public as $$
declare r jsonb;a bwc_fund_accounts%rowtype;amt numeric;bal numeric;allowed boolean;
begin
 r:=purchase_order_receive_preview_before_funds(p_business_id,p_branch_id,p_order_id);
 if bwc_fund_source_id(r->'order'->>'payment_method') is null then return r;end if;
 select * into a from bwc_fund_accounts where id=bwc_fund_source_id(r->'order'->>'payment_method') and branch_id=p_branch_id and not archived;
 if a.id is null then raise exception 'The PO payment source is unavailable. Edit the draft payment source.';end if;
 amt:=(r->'cash'->>'amount')::numeric;allowed:=a.kind<>'bank' or is_business_owner(p_business_id);
 if allowed then bal:=bwc_fund_balance(a.id);end if;
 return r||jsonb_build_object('cash',jsonb_build_object('source',a.name,'amount',amt,'balance',bal,'after',bal-amt,'sufficient',allowed and coalesce(bal>=amt,false)));
end $$;

create function public.bwc_funds_checks(p_branch uuid) returns jsonb language plpgsql stable security definer set search_path=public as $$
begin
 if not bwc_fund_member(p_branch) then raise exception 'Branch access is required.';end if;
 return coalesce((select jsonb_agg(jsonb_build_object('payment_id',r.payment_id,'amount',r.amount,'received_date',r.received_date,'invoice',i.invoice_number,'cleared',r.check_cleared,'cleared_date',r.cleared_date))
 from bwc_fund_payment_routes r join invoice_payments p on p.id=r.payment_id join invoices i on i.id=p.invoice_id where r.branch_id=p_branch and r.method in ('check','cheque')),'[]');
end $$;
create function public.bwc_funds_clear_check(p_branch uuid,p_payment uuid,p_date date,p_reference text,p_confirmed boolean) returns jsonb
language plpgsql security definer set search_path=public as $$
declare w bwc_fund_workspaces%rowtype;r bwc_fund_payment_routes%rowtype;a bwc_fund_accounts%rowtype;
begin
 select * into w from bwc_fund_workspaces where branch_id=p_branch and active for update;
 if w.branch_id is null or not is_business_owner(w.business_id) then raise exception 'Only the owner can confirm that a check cleared the bank.';end if;
 select * into r from bwc_fund_payment_routes where payment_id=p_payment and branch_id=p_branch and method in ('check','cheque') for update;
 if not found then raise exception 'Check payment was not found in this branch.';end if;
 if r.check_cleared then
  if r.cleared_date=p_date and r.clearing_reference=trim(p_reference) then return jsonb_build_object('ok',true,'duplicate',true);end if;
  raise exception 'This check was already credited. Do not record it again.';
 end if;
 select * into a from bwc_fund_accounts where id=r.account_id;
 if p_confirmed is not true or p_date is null or p_date<r.received_date or a.opening_date is null or p_date<a.opening_date or length(trim(coalesce(p_reference,''))) not between 3 and 200 then raise exception 'Confirm the actual bank credit, date and reference.';end if;
 insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor)
 values(a.id,p_date,r.amount,trim(p_reference),'Check cleared into bank','check-clear:'||p_payment,auth.uid());
 update bwc_fund_payment_routes set check_cleared=true,cleared_date=p_date,clearing_reference=trim(p_reference) where payment_id=p_payment;
 return jsonb_build_object('ok',true);
end $$;

-- Prevent the old "keep cash" void mode from reversing a new fund posting.
-- The old expense RPC is left untouched for legacy records.
create function public.bwc_fund_void_guard() returns trigger language plpgsql security definer set search_path=public as $$
begin
 if exists(select 1 from bwc_fund_expense_links where expense_id=old.id) and not is_business_owner(old.business_id) then
  raise exception 'Only the owner can void a cash-funded expense.';
 end if;
 return old;
end $$;
create trigger bwc_fund_expense_void_guard before delete on public.expenses for each row execute function public.bwc_fund_void_guard();
do $$ declare d text;needle text;begin
 if to_regprocedure('public.void_expense_with_cash(uuid,uuid,uuid,text,text)') is not null then
  d:=pg_get_functiondef('public.void_expense_with_cash(uuid,uuid,uuid,text,text)'::regprocedure);
  needle:='if v_action not in (''REVERSE'', ''KEEP'') then';
  if strpos(d,needle)=0 then raise exception 'Unexpected expense void implementation.';end if;
  execute replace(d,needle,'if v_action=''KEEP'' and exists(select 1 from public.bwc_fund_expense_links where expense_id=p_expense_id) then raise exception ''This new fund expense requires a documented correction when keeping its cash deduction. Use an owner-reviewed adjustment.'';end if; '||needle);
 end if;
end $$;

-- Keep new source IDs valid without changing the meaning of historic values.
do $$ begin
 if to_regclass('public.payslips') is not null then
  alter table public.payslips drop constraint if exists payslips_payment_source_check;
  alter table public.payslips add constraint payslips_payment_source_check check(payment_source is null or payment_source in ('CIB','Petty Cash','Authorized Manager') or payment_source ~ '^Fund:[0-9a-fA-F-]{36}$');
 end if;
end $$;

revoke all on function public.bwc_fund_source_id(text),public.bwc_fund_route_invoice(),public.bwc_fund_sync_expense(),
 public.post_purchase_order_cash_104(uuid,text),public.purchase_order_receive_preview(uuid,uuid,uuid),public.bwc_funds_checks(uuid),
 public.bwc_funds_clear_check(uuid,uuid,date,text,boolean),public.bwc_fund_void_guard() from public,anon,authenticated;
grant execute on function public.purchase_order_receive_preview(uuid,uuid,uuid),public.bwc_funds_checks(uuid),public.bwc_funds_clear_check(uuid,uuid,date,text,boolean) to authenticated;
commit;
