-- Atomic PO cash posting and narrowly scoped received-category corrections.
-- No historical backfill. A missing old posting requires an explicit owner repair.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

create table public.po_update_104_backups(name text primary key,definition text not null);
insert into public.po_update_104_backups
select oid::regprocedure::text,pg_get_functiondef(oid) from pg_proc where oid in
 ('public.guard_tracker_purchase_order()'::regprocedure,'public.guard_tracker_receipt_expense()'::regprocedure,'public.guard_po_basecoat_102()'::regprocedure);
alter table public.po_update_104_backups enable row level security;
revoke all on public.po_update_104_backups from public,anon,authenticated;

create table public.purchase_order_cash_postings(
 expense_id uuid primary key references public.expenses(id) on delete restrict,
 purchase_order_id uuid not null references public.purchase_order_receipts(purchase_order_id),
 cash_transaction_id uuid not null unique references public.cash_transactions(id) on delete restrict,
 amount numeric(14,2) not null check(amount>0),payment_source text not null,
 recorded_by uuid not null references auth.users(id),recorded_at timestamptz not null default clock_timestamp(),
 reason text not null
);
create table public.purchase_order_category_corrections(
 request_id uuid primary key,purchase_order_id uuid not null references public.purchase_order_receipts(purchase_order_id),
 business_id uuid not null,branch_id uuid not null,recorded_by uuid not null references auth.users(id),
 recorded_at timestamptz not null default clock_timestamp(),transaction_id bigint not null default txid_current(),
 fingerprint text not null,changes jsonb not null,reason text not null,result jsonb
);
alter table public.purchase_order_cash_postings enable row level security;
alter table public.purchase_order_category_corrections enable row level security;
revoke all on public.purchase_order_cash_postings,public.purchase_order_category_corrections from public,anon,authenticated;

create function public.po_category_change_allowed_104(kind text,previous jsonb,replacement jsonb)
returns boolean language sql stable security definer set search_path=public as $$
 select auth.uid() is not null and (previous-'category'-'updated_at')=(replacement-'category'-'updated_at')
 and exists(select 1 from purchase_order_category_corrections c,jsonb_array_elements(c.changes) x
  where c.transaction_id=txid_current() and c.recorded_by=auth.uid()
  and x->>case when kind='expense' then 'expense_id' else 'item_id' end=previous->>'id'
  and x->>'before'=previous->>'category' and x->>'after'=replacement->>'category');
$$;
revoke all on function public.po_category_change_allowed_104(text,jsonb,jsonb) from public,anon,authenticated;

-- Inject exact category-only exceptions into the installed guards, leaving all
-- other checks intact. Refuse to install against an unexpected implementation.
do $$ declare d text; needle text; injected text; begin
 d:=pg_get_functiondef('public.guard_tracker_purchase_order()'::regprocedure);
 needle:='if parent.status=''Received'' then raise exception ''Received purchase order items are read-only.''; end if;';
 if strpos(d,needle)=0 then raise exception 'Unexpected PO guard; review before applying 104.'; end if;
 injected:='if parent.status=''Received'' then
   if tg_op=''UPDATE'' and public.po_category_change_allowed_104(''item'',to_jsonb(old),to_jsonb(new)) then return new; end if;
   raise exception ''Received purchase order items are read-only. Use Edit category.''; end if;';
 execute replace(d,needle,injected);
 d:=pg_get_functiondef('public.guard_tracker_receipt_expense()'::regprocedure);
 needle:='if tg_op<>''INSERT'' and old.purchase_order_item_id is not null then';
 if strpos(d,needle)=0 then raise exception 'Unexpected expense guard; review before applying 104.'; end if;
 execute replace(d,needle,'if tg_op=''UPDATE'' and old.purchase_order_item_id is not null and public.po_category_change_allowed_104(''expense'',to_jsonb(old),to_jsonb(new)) then return new; end if; '||needle);
 d:=pg_get_functiondef('public.guard_po_basecoat_102()'::regprocedure);
 needle:='if new.destination_kind=''basecoat'' then';
 if strpos(d,needle)=0 then raise exception 'Unexpected basecoat guard; review before applying 104.'; end if;
 execute replace(d,needle,'if tg_op=''UPDATE'' and (to_jsonb(old)-''category'')=(to_jsonb(new)-''category'') then return new; end if; '||needle);
end $$;

create function public.guard_po_posted_cash_104() returns trigger language plpgsql security definer set search_path=public as $$
begin
 if exists(select 1 from purchase_order_cash_postings where cash_transaction_id=old.id) then
  if tg_op='DELETE' then raise exception 'PO cash deductions are linked to their receipt. An owner-reviewed correction is required.'; end if;
  if to_jsonb(old) is distinct from to_jsonb(new) then raise exception 'PO cash deductions are locked to their receipt.'; end if;
 end if;
 if tg_op='DELETE' then return old; end if; return new;
end $$;
create trigger guard_po_posted_cash_104 before update or delete on public.cash_transactions for each row execute function public.guard_po_posted_cash_104();
revoke all on function public.guard_po_posted_cash_104() from public,anon,authenticated;

create function public.post_purchase_order_cash_104(p_order_id uuid,p_reason text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare po public.purchase_orders%rowtype;exp_row public.expenses%rowtype;c public.cash_transactions%rowtype;
 total numeric:=0;missing numeric:=0;balance numeric:=0;amount numeric;cash_id uuid;added int:=0;matched int:=0;
begin
 select * into strict po from purchase_orders where id=p_order_id for update;
 if not public.can_receive_tracker_purchase_order(po.business_id,po.branch_id) then raise exception 'PO cash posting access is required.'; end if;
 if po.status<>'Received' or not exists(select 1 from purchase_order_receipts where purchase_order_id=po.id) then raise exception 'A confirmed PO receipt is required.'; end if;
 if po.payment_method is null or po.payment_method not in ('CIB','Petty Cash','Authorized Manager') then raise exception 'Review the PO payment source before receiving.'; end if;
 if (select count(*) from purchase_order_items where purchase_order_id=po.id)<>(select count(*) from purchase_order_receipt_lines where purchase_order_id=po.id)
  or exists(select 1 from purchase_order_items i join purchase_order_receipt_lines r on r.purchase_order_item_id=i.id join expenses e on e.id=r.expense_id
    where i.purchase_order_id=po.id and (r.purchase_order_id<>po.id or e.purchase_order_item_id is distinct from i.id or e.business_id<>po.business_id or e.branch_id<>po.branch_id or e.payment_method is distinct from po.payment_method or e.quantity<>i.quantity or e.unit_amount<>i.unit_cost)) then raise exception 'PO and linked Expenses do not match. Owner review is required.'; end if;
 if po.payment_method='Authorized Manager' then return jsonb_build_object('cash_account',po.payment_method,'cash_amount',0,'cash_added',0,'cash_recorded',true); end if;
 -- Serialize with every existing cash writer, including older clients. Reads
 -- remain available; this short lock makes the available-fund check reliable.
 lock table public.cash_transactions in share row exclusive mode;
 for exp_row in select e.* from expenses e join purchase_order_receipt_lines r on r.expense_id=e.id where r.purchase_order_id=po.id order by e.id loop
  amount:=round(exp_row.quantity*exp_row.unit_amount,2);total:=total+amount;
  if amount=0 then continue; end if;
  select * into c from cash_transactions where business_id=po.business_id and branch_id=po.branch_id and source_key=any(array['expense:'||exp_row.id,'receipt-line:'||exp_row.id,'petty-expense:'||exp_row.id,'cib-expense:'||exp_row.id]);
  if found then
   if (select count(*) from cash_transactions where business_id=po.business_id and branch_id=po.branch_id and source_key=any(array['expense:'||exp_row.id,'receipt-line:'||exp_row.id,'petty-expense:'||exp_row.id,'cib-expense:'||exp_row.id]))<>1 or c.direction<>'Out' or c.cash_account<>po.payment_method or c.amount<>amount or c.transaction_date<>exp_row.expense_date then raise exception 'Existing cash entry does not match this PO expense. Owner review is required.'; end if;
  else missing:=missing+amount; end if;
 end loop;
 select coalesce(sum(case when ct.direction='In' then ct.amount else -ct.amount end),0) into balance from cash_transactions ct where ct.business_id=po.business_id and ct.branch_id=po.branch_id and ct.cash_account=po.payment_method;
 if missing>0 and balance<missing then raise exception 'Insufficient %: available PHP %, required PHP %. Record the actual funding or correct the payment source first. Nothing was received or deducted.',po.payment_method,balance,missing; end if;
 for exp_row in select e.* from expenses e join purchase_order_receipt_lines r on r.expense_id=e.id where r.purchase_order_id=po.id order by e.id loop
  amount:=round(exp_row.quantity*exp_row.unit_amount,2);if amount=0 then continue; end if;
  select id into cash_id from cash_transactions where business_id=po.business_id and branch_id=po.branch_id and source_key=any(array['expense:'||exp_row.id,'receipt-line:'||exp_row.id,'petty-expense:'||exp_row.id,'cib-expense:'||exp_row.id]);
  if cash_id is null then
   insert into cash_transactions(business_id,branch_id,cash_account,direction,amount,transaction_date,source_key,reference_number,notes,created_by)
   values(po.business_id,po.branch_id,po.payment_method,'Out',amount,exp_row.expense_date,'expense:'||exp_row.id,exp_row.receipt_number,'PO '||po.po_number||' · '||exp_row.description,auth.uid()) returning id into cash_id;added:=added+1;
  else matched:=matched+1;end if;
  insert into purchase_order_cash_postings(expense_id,purchase_order_id,cash_transaction_id,amount,payment_source,recorded_by,reason)
  values(exp_row.id,po.id,cash_id,amount,po.payment_method,auth.uid(),p_reason) on conflict(expense_id) do nothing;
 end loop;
 return jsonb_build_object('cash_account',po.payment_method,'cash_amount',total,'cash_added',added,'cash_existing',matched,'cash_recorded',true,'cash_balance_after',balance-missing);
end $$;
revoke all on function public.post_purchase_order_cash_104(uuid,text) from public,anon,authenticated;

alter function public.purchase_order_receive_preview(uuid,uuid,uuid) rename to purchase_order_receive_preview_before_104;
alter function public.receive_purchase_order_to_tracker(uuid,uuid,uuid,text,text,jsonb) rename to receive_purchase_order_to_tracker_before_104;
revoke all on function public.purchase_order_receive_preview_before_104(uuid,uuid,uuid),public.receive_purchase_order_to_tracker_before_104(uuid,uuid,uuid,text,text,jsonb) from public,anon,authenticated;
create function public.purchase_order_receive_preview(p_business_id uuid,p_branch_id uuid,p_order_id uuid)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare result jsonb;source text;total numeric;balance numeric;
begin
 result:=purchase_order_receive_preview_before_104(p_business_id,p_branch_id,p_order_id);source:=result->'order'->>'payment_method';
 select coalesce(sum(round(quantity*unit_cost,2)),0) into total from purchase_order_items where purchase_order_id=p_order_id;
 if source in ('CIB','Petty Cash') then select coalesce(sum(case when direction='In' then amount else -amount end),0) into balance from cash_transactions where business_id=p_business_id and branch_id=p_branch_id and cash_account=source;end if;
 return result||jsonb_build_object('cash',jsonb_build_object('source',source,'amount',total,'balance',balance,'after',balance-total,'sufficient',case when source='Authorized Manager' then true else coalesce(balance>=total,false) end));
end $$;
create function public.receive_purchase_order_to_tracker(p_business_id uuid,p_branch_id uuid,p_order_id uuid,p_revision text,p_receipt_number text,p_lines jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare po public.purchase_orders%rowtype;prior jsonb;result jsonb;cash_result jsonb;
begin
 if not public.can_receive_tracker_purchase_order(p_business_id,p_branch_id) then raise exception 'Purchase Orders, Expenses and Inventory edit access is required for this branch.';end if;
 select * into po from purchase_orders where id=p_order_id and business_id=p_business_id and branch_id=p_branch_id for update;
 if not found then raise exception 'Purchase order is unavailable in this branch.';end if;
 select r.result into prior from purchase_order_receipts r where purchase_order_id=po.id;
 if found then return prior||jsonb_build_object('duplicate',true,'cash_review_required',not coalesce((prior->>'cash_recorded')::boolean,false));end if;
 if po.payment_method is null or po.payment_method not in ('CIB','Petty Cash','Authorized Manager') then raise exception 'Review the PO payment source before receiving.';end if;
 if po.payment_method in ('CIB','Petty Cash') then lock table public.cash_transactions in share row exclusive mode;end if;
 result:=receive_purchase_order_to_tracker_before_104(p_business_id,p_branch_id,p_order_id,p_revision,p_receipt_number,p_lines);
 cash_result:=post_purchase_order_cash_104(po.id,'Supplier payment confirmed on PO Receive');result:=result||cash_result;
 update purchase_order_receipts set result=purchase_order_receipts.result||cash_result where purchase_order_id=po.id;
 return result;
end $$;

create function public.repair_purchase_order_cash(p_business_id uuid,p_branch_id uuid,p_order_id uuid,p_revision text,p_receipt_number text,p_expected_total numeric,p_reason text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare po public.purchase_orders%rowtype;preview jsonb;r public.purchase_order_receipts%rowtype;cash_result jsonb;total numeric;
begin
 if auth.uid() is null or not(public.is_business_owner(p_business_id) or public.is_platform_admin()) or not public.can_receive_tracker_purchase_order(p_business_id,p_branch_id) then raise exception 'Owner access is required for historical cash reconciliation.';end if;
 if length(trim(coalesce(p_reason,'')))<10 then raise exception 'Enter a reconciliation reason.';end if;
 select * into po from purchase_orders where id=p_order_id and business_id=p_business_id and branch_id=p_branch_id for update;
 if not found then raise exception 'Purchase order is unavailable in this branch.';end if;
 preview:=purchase_order_receive_preview(p_business_id,p_branch_id,p_order_id);
 select * into r from purchase_order_receipts where purchase_order_id=po.id;
 select sum(round(quantity*unit_cost,2)) into total from purchase_order_items where purchase_order_id=po.id;
 if po.status<>'Received' or r.purchase_order_id is null or p_revision is distinct from preview->>'revision' or p_receipt_number is distinct from r.receipt_number or p_expected_total is distinct from total then raise exception 'Receipt, total or PO changed. Review before repairing.';end if;
 cash_result:=post_purchase_order_cash_104(po.id,trim(p_reason));
 update purchase_order_receipts set result=purchase_order_receipts.result||cash_result where purchase_order_id=po.id;
 return jsonb_build_object('ok',true,'po_number',po.po_number)||cash_result;
end $$;

create function public.update_received_po_categories(p_business_id uuid,p_branch_id uuid,p_order_id uuid,p_request_id uuid,p_revision text,p_categories jsonb,p_reason text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare po public.purchase_orders%rowtype;prior public.purchase_order_category_corrections%rowtype;preview jsonb;changes jsonb;fingerprint text;entry jsonb;v_result jsonb;
begin
 if not public.can_receive_tracker_purchase_order(p_business_id,p_branch_id) then raise exception 'Purchase Orders and branch edit access is required.';end if;
 if p_request_id is null or jsonb_typeof(p_categories) is distinct from 'array' or length(trim(coalesce(p_reason,'')))<5 then raise exception 'Review categories and enter a correction reason.';end if;
 fingerprint:=md5(jsonb_build_object('business',p_business_id,'branch',p_branch_id,'order',p_order_id,'revision',p_revision,'categories',p_categories,'reason',trim(p_reason))::text);
 perform pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
 select * into prior from purchase_order_category_corrections where request_id=p_request_id;
 if found then if prior.fingerprint<>fingerprint or prior.recorded_by<>auth.uid() then raise exception 'This request was already used with different inputs.';end if;return prior.result;end if;
 select * into po from purchase_orders where id=p_order_id and business_id=p_business_id and branch_id=p_branch_id for update;
 if not found or po.status<>'Received' then raise exception 'Choose a received PO in this branch.';end if;
 preview:=purchase_order_receive_preview(p_business_id,p_branch_id,p_order_id);
 if p_revision is distinct from preview->>'revision' then raise exception 'PO categories changed. Close and reopen Edit category.';end if;
 if jsonb_array_length(p_categories)=0 or jsonb_array_length(p_categories)<>(select count(*) from purchase_order_items where purchase_order_id=po.id)
 or (select count(distinct x->>'item_id') from jsonb_array_elements(p_categories) x)<>jsonb_array_length(p_categories)
 or exists(select 1 from jsonb_array_elements(p_categories) x where coalesce(x->>'category','') not in ('Cost of Sales','Parts & Materials','Supplies Expense','Other') or not exists(select 1 from purchase_order_items i where i.purchase_order_id=po.id and i.id::text=x->>'item_id')) then raise exception 'Every PO item needs exactly one valid category.';end if;
 if (select count(*) from purchase_order_receipt_lines where purchase_order_id=po.id)<>jsonb_array_length(p_categories) then raise exception 'Older PO links need owner review. No categories changed.';end if;
 perform 1 from expenses e join purchase_order_receipt_lines r on r.expense_id=e.id where r.purchase_order_id=po.id order by e.id for update of e;
 if exists(select 1 from purchase_order_items i join purchase_order_receipt_lines r on r.purchase_order_item_id=i.id join expenses e on e.id=r.expense_id where i.purchase_order_id=po.id and (e.category<>i.category or e.business_id<>po.business_id or e.branch_id<>po.branch_id or e.purchase_order_item_id is distinct from i.id)) then raise exception 'PO and expense categories need owner review.';end if;
 select jsonb_agg(jsonb_build_object('item_id',i.id,'expense_id',r.expense_id,'before',i.category,'after',x->>'category') order by i.id) into changes
 from purchase_order_items i join purchase_order_receipt_lines r on r.purchase_order_item_id=i.id join jsonb_array_elements(p_categories) x on x->>'item_id'=i.id::text where i.purchase_order_id=po.id;
 insert into purchase_order_category_corrections(request_id,purchase_order_id,business_id,branch_id,recorded_by,fingerprint,changes,reason)
 values(p_request_id,po.id,p_business_id,p_branch_id,auth.uid(),fingerprint,changes,trim(p_reason));
 for entry in select * from jsonb_array_elements(changes) loop
  update purchase_order_items set category=entry->>'after' where id=(entry->>'item_id')::uuid and category is distinct from entry->>'after';
  update expenses set category=entry->>'after' where id=(entry->>'expense_id')::uuid and category is distinct from entry->>'after';
 end loop;
 v_result:=jsonb_build_object('ok',true,'po_number',po.po_number,'changed_count',(select count(*) from jsonb_array_elements(changes) x where x->>'before' is distinct from x->>'after'));
 update purchase_order_category_corrections set result=v_result where request_id=p_request_id;
 return v_result;
end $$;

revoke all on function public.purchase_order_receive_preview(uuid,uuid,uuid),public.receive_purchase_order_to_tracker(uuid,uuid,uuid,text,text,jsonb),public.update_received_po_categories(uuid,uuid,uuid,uuid,text,jsonb,text),public.repair_purchase_order_cash(uuid,uuid,uuid,text,text,numeric,text) from public,anon;
grant execute on function public.purchase_order_receive_preview(uuid,uuid,uuid),public.receive_purchase_order_to_tracker(uuid,uuid,uuid,text,text,jsonb),public.update_received_po_categories(uuid,uuid,uuid,uuid,text,jsonb,text),public.repair_purchase_order_cash(uuid,uuid,uuid,text,text,numeric,text) to authenticated;
commit;
