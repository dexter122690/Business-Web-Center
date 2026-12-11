-- Remove incorrectly encoded received lines atomically; retain complete audit snapshots.
-- Installing this migration does not remove or change any purchase/expense/cash record.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

create table public.bwc_received_po_removed_lines(
 item_id uuid primary key,
 purchase_order_id uuid not null references purchase_orders(id),
 request_id uuid not null references bwc_received_po_edits(request_id),
 removed_at timestamptz not null default clock_timestamp(),
 item_record jsonb not null,receipt_line_record jsonb not null,expense_record jsonb not null,
 batch_record jsonb,cash_posting_record jsonb,fund_link_record jsonb,
 reason text not null
);
alter table public.bwc_received_po_removed_lines enable row level security;
revoke all on public.bwc_received_po_removed_lines from public,anon,authenticated;

-- Only a line already archived by this owner in the active correction may leave active tables.
create function public.bwc_po_remove_context(p_order uuid,p_item uuid) returns boolean
language sql stable security definer set search_path=public as $$
 select bwc_po_edit_context(p_order) and exists(
  select 1 from bwc_received_po_removed_lines r join bwc_received_po_edits e on e.request_id=r.request_id
  where r.item_id=p_item and r.purchase_order_id=p_order and e.purchase_order_id=p_order
   and e.actor=auth.uid() and e.transaction_id=txid_current() and e.result is null);
$$;
revoke all on function public.bwc_po_remove_context(uuid,uuid) from public,anon,authenticated;

create function public.bwc_remove_received_po_line(p_order uuid,p_item uuid,p_request uuid,p_reason text) returns void
language plpgsql security definer set search_path=public as $$
declare po purchase_orders%rowtype;i purchase_order_items%rowtype;r purchase_order_receipt_lines%rowtype;
 e expenses%rowtype;m inventory_tracker_materials%rowtype;b inventory_tracker_basecoat_batches%rowtype;
 f bwc_fund_expense_links%rowtype;c cash_transactions%rowtype;cp purchase_order_cash_postings%rowtype;
 a bwc_fund_accounts%rowtype;amount numeric;before_material jsonb;
begin
 if not bwc_po_edit_context(p_order) or not exists(select 1 from bwc_received_po_edits
  where request_id=p_request and purchase_order_id=p_order and actor=auth.uid() and transaction_id=txid_current() and result is null)
 then raise exception 'Remove items through the owner-reviewed PO editor.';end if;
 select * into strict po from purchase_orders where id=p_order and status='Received';
 select * into strict i from purchase_order_items where id=p_item and purchase_order_id=po.id;
 select * into strict r from purchase_order_receipt_lines where purchase_order_item_id=i.id and purchase_order_id=po.id;
 select * into strict e from expenses where id=r.expense_id for update;
 if e.purchase_order_item_id is distinct from i.id or e.business_id<>po.business_id or e.branch_id<>po.branch_id
  or e.quantity<>i.quantity or e.unit_amount<>i.unit_cost or e.payment_method is distinct from po.payment_method
 then raise exception 'PO and linked Expenses are not aligned. Nothing was removed.';end if;
 amount:=round(e.quantity*e.unit_amount,2);
 select * into f from bwc_fund_expense_links where expense_id=e.id;
 select * into cp from purchase_order_cash_postings where expense_id=e.id;
 if f.expense_id is not null then
  if f.voided or f.amount<>amount or f.entry_date<>e.expense_date or f.account_id is distinct from bwc_fund_source_id(e.payment_method)
   or f.branch_id<>po.branch_id then raise exception 'The expense cash link needs owner reconciliation. Nothing was removed.';end if;
 elsif e.payment_method in ('CIB','Petty Cash') and amount>0 then
  select * into c from cash_transactions where id=cp.cash_transaction_id;
  if cp.purchase_order_id is distinct from po.id or c.id is null or c.direction<>'Out' or c.amount<>amount
   or c.cash_account<>e.payment_method or c.transaction_date<>e.expense_date or c.branch_id<>po.branch_id or c.business_id<>po.business_id
  then raise exception 'The original legacy cash deduction could not be verified. Nothing was removed.';end if;
  select * into a from bwc_fund_accounts where branch_id=po.branch_id and kind=case e.payment_method when 'CIB' then 'cih' else 'petty' end;
  if a.id is null then raise exception 'The original cash account is unavailable.';end if;
 elsif e.payment_method<>'Authorized Manager' and not (e.payment_method in ('CIB','Petty Cash') and amount=0) then
  raise exception 'The original payment deduction cannot be verified. Nothing was removed.';
 end if;
 if i.destination_kind='basecoat' then
  select * into strict b from inventory_tracker_basecoat_batches where id=r.basecoat_batch_id for update;
  if b.used_ml<>0 or b.used_cost<>0 or exists(select 1 from inventory_tracker_basecoat_usage where batch_id=b.id)
  then raise exception 'This basecoat already has usage history. Review or reverse the actual usage before removing its purchase.';end if;
 else
  select * into strict m from inventory_tracker_materials where id=r.material_id and business_id=po.business_id and branch_id=po.branch_id for update;
  if m.quantity<r.stock_quantity or (m.cost_initialized and m.cost_value<round(i.quantity*i.unit_cost,6))
  then raise exception 'Not enough remaining stock or stock value to remove this purchase. Reconcile used stock first; nothing was changed.';end if;
 end if;
 insert into bwc_received_po_removed_lines(item_id,purchase_order_id,request_id,item_record,receipt_line_record,expense_record,batch_record,cash_posting_record,fund_link_record,reason)
 values(i.id,po.id,p_request,to_jsonb(i),to_jsonb(r),to_jsonb(e),case when b.id is not null then to_jsonb(b) end,
  case when cp.expense_id is not null then to_jsonb(cp) end,case when f.expense_id is not null then to_jsonb(f) end,p_reason);
 -- Restore the ORIGINAL source only, even when the remaining items change source.
 if f.expense_id is not null then
  if amount>0 then insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor)
   values(f.account_id,f.entry_date,amount,po.po_number,'PO item removed · reversal · '||i.description,'po-remove-refund:'||p_request||':'||e.id,auth.uid());end if;
  update bwc_fund_expense_links set voided=true,revision=revision+1 where expense_id=e.id;
 elsif c.id is not null then
  insert into bwc_fund_entries(account_id,entry_date,amount,reference,description,source_key,actor)
   values(a.id,c.transaction_date,c.amount,po.po_number,'PO item removed · legacy reversal · '||i.description,'po-remove-refund:'||p_request||':'||e.id,auth.uid());
 end if;
 if i.destination_kind<>'basecoat' then
  before_material:=to_jsonb(m);
  update inventory_tracker_materials set quantity=quantity-r.stock_quantity,
   cost_value=case when cost_initialized then cost_value-round(i.quantity*i.unit_cost,6) else null end,updated_by=auth.uid()
   where id=m.id returning * into m;
  insert into inventory_tracker_simple_events(request_id,business_id,branch_id,material_id,action,payload,before_record,after_record,result,recorded_by)
   values(gen_random_uuid(),po.business_id,po.branch_id,m.id,'po_item_removed',jsonb_build_object('purchase_order_id',po.id,'item_id',i.id,'correction_request',p_request,'reason',p_reason),before_material,to_jsonb(m),'{}',auth.uid());
 end if;
 -- Audit snapshots retain these identities and original details. Cash entries are not deleted.
 delete from purchase_order_receipt_lines where purchase_order_item_id=i.id;
 delete from purchase_order_cash_postings where expense_id=e.id;
 delete from expenses where id=e.id;
 if b.id is not null then delete from inventory_tracker_basecoat_batches where id=b.id;end if;
 delete from purchase_order_items where id=i.id;
end $$;
revoke all on function public.bwc_remove_received_po_line(uuid,uuid,uuid,text) from public,anon,authenticated;

do $patch$ declare d text;needle text;replacement text;begin
 d:=pg_get_functiondef('public.guard_tracker_purchase_order()'::regprocedure);
 needle:='begin';replacement:=E'begin\n if tg_op=''DELETE'' and tg_table_name=''purchase_order_items'' and public.bwc_po_remove_context((to_jsonb(old)->>''purchase_order_id'')::uuid,old.id) then return old;end if;';
 if strpos(d,needle)=0 then raise exception 'Unexpected PO guard.';end if;execute replace(d,needle,replacement);
 d:=pg_get_functiondef('public.guard_tracker_receipt_expense()'::regprocedure);
 replacement:=E'begin\n if tg_op=''DELETE'' and old.purchase_order_item_id is not null and public.bwc_po_remove_context((select purchase_order_id from purchase_order_items where id=old.purchase_order_item_id),old.purchase_order_item_id) then return old;end if;';
 if strpos(d,needle)=0 then raise exception 'Unexpected expense guard.';end if;execute replace(d,needle,replacement);
 -- Keep legacy original cash rows protected even after their active expense is removed.
 d:=pg_get_functiondef('public.guard_po_posted_cash_104()'::regprocedure);
 needle:='if exists(select 1 from purchase_order_cash_postings where cash_transaction_id=old.id) then';
 replacement:='if exists(select 1 from purchase_order_cash_postings where cash_transaction_id=old.id) or exists(select 1 from bwc_received_po_removed_lines where cash_posting_record->>''cash_transaction_id''=old.id::text) then';
 if strpos(d,needle)=0 then raise exception 'Unexpected cash guard.';end if;execute replace(d,needle,replacement);

 d:=pg_get_functiondef('public.bwc_received_po_preview(uuid,uuid,uuid)'::regprocedure);
 needle:='jsonb_array_length(links)=0 or';
 replacement:='(jsonb_array_length(links)=0 and not exists(select 1 from bwc_received_po_removed_lines where purchase_order_id=p_order)) or';
 if strpos(d,needle)=0 then raise exception 'Unexpected PO preview.';end if;d:=replace(d,needle,replacement);
 needle:='''receipt_number'',(select receipt_number';
 replacement:='''removed_items'',(select coalesce(jsonb_agg(jsonb_build_object(''item_id'',item_id,''description'',item_record->>''description'',''quantity'',item_record->''quantity'',''unit_cost'',item_record->''unit_cost'',''expense_date'',expense_record->>''expense_date'',''removed_at'',removed_at,''reason'',reason) order by removed_at,item_id),''[]''::jsonb) from bwc_received_po_removed_lines where purchase_order_id=p_order),
 ''receipt_number'',(select receipt_number';
 if strpos(d,needle)=0 then raise exception 'Unexpected PO preview fields.';end if;execute replace(d,needle,replacement);

 d:=pg_get_functiondef('public.bwc_edit_received_po(uuid,uuid,uuid,uuid,text,jsonb,jsonb,text,boolean)'::regprocedure);
 needle:='Keep each original receipt line exactly once. Adding or deleting received lines requires a separate reviewed receipt.';
 if strpos(d,needle)=0 then raise exception 'Unexpected received PO editor validation.';end if;
 d:=replace(d,needle,'Keep each current receipt line exactly once; mark removals explicitly. Adding new lines requires a separate receipt.');
 needle:='supplier:=trim(coalesce(p_header->>''supplier_name'',''''));';
 replacement:='if exists(select 1 from jsonb_array_elements(p_lines) j where j ? ''remove'' and jsonb_typeof(j->''remove'') is distinct from ''boolean'') then raise exception ''Invalid removal choice.'';end if;
 '||needle;
 if strpos(d,needle)=0 then raise exception 'Unexpected header validation.';end if;d:=replace(d,needle,replacement);
 needle:='qty:=(x->>''quantity'')::numeric;cost:=(x->>''unit_cost'')::numeric;';
 -- Only first loop handles removals. Second loop selects the surviving active items.
 replacement:='if x->>''remove''=''true'' then perform bwc_remove_received_po_line(po.id,line.id,p_request,trim(p_reason));continue;end if;
  '||needle;
 if strpos(d,needle)=0 then raise exception 'Unexpected edit loop.';end if;
 d:=overlay(d placing replacement from strpos(d,needle) for length(needle));
 needle:='''total'',(select sum(round(quantity*unit_cost,2))';
 replacement:='''removed_count'',(select count(*) from bwc_received_po_removed_lines where request_id=p_request),''total'',(select coalesce(sum(round(quantity*unit_cost,2)),0)';
 if strpos(d,needle)=0 then raise exception 'Unexpected edit total.';end if;execute replace(d,needle,replacement);
end $patch$;
commit;
