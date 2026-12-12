-- Public washover intake: expiring proof-of-work, strict branch routing and
-- six-month retention for NEW website inquiries only. No financial changes.
begin;

create table if not exists public.washover_browser_challenges (
 request_id uuid primary key, salt text not null, challenge text not null,
 created_at timestamptz not null default now(), expires_at timestamptz not null,
 consumed_at timestamptz
);
alter table public.washover_browser_challenges enable row level security;
revoke all on public.washover_browser_challenges from public,anon,authenticated;
create index if not exists washover_challenge_expiry on public.washover_browser_challenges(expires_at);

alter table public.scheduled_appointments add column if not exists washover_notice_version text;
create table if not exists public.washover_inquiry_lifecycle (
 appointment_id uuid primary key references public.scheduled_appointments(id) on delete cascade,
 business_id uuid not null references public.businesses(id), branch_id uuid not null references public.branches(id),
 request_id uuid not null, last_contact_at timestamptz not null default now(),
 converted_at timestamptz, erased_at timestamptz,
 notice_version text not null default 'bwc-washover-2026-12-12'
);
alter table public.washover_inquiry_lifecycle enable row level security;
revoke all on public.washover_inquiry_lifecycle from public,anon,authenticated;

create or replace function public.create_washover_browser_challenge(p_request_id uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare c public.washover_browser_challenges%rowtype; v_salt text; v_answer integer;
begin
 if p_request_id is null then raise exception 'Invalid verification request.'; end if;
 perform pg_advisory_xact_lock(hashtextextended('washover-challenge',0));
 select * into c from public.washover_browser_challenges where request_id=p_request_id;
 if found and c.expires_at>now() and c.consumed_at is null then
  return jsonb_build_object('salt',c.salt,'challenge',c.challenge,'maxNumber',20000,'expiresAt',c.expires_at);
 end if;
 if (select count(*) from public.washover_browser_challenges where created_at>now()-interval '1 hour')>=1000 then
  raise exception 'Verification is busy. Please call 0969 165 0652 or try again later.';
 end if;
 -- Only short-lived random verification material, never customer information.
 delete from public.washover_browser_challenges where expires_at<now()-interval '1 day';
 v_salt:=gen_random_uuid()::text||':'||p_request_id::text||':';
 v_answer:=floor(random()*20001)::integer;
 insert into public.washover_browser_challenges(request_id,salt,challenge,expires_at)
 values(p_request_id,v_salt,encode(sha256(convert_to(v_salt||v_answer::text,'UTF8')),'hex'),now()+interval '5 minutes')
 on conflict(request_id) do update set salt=excluded.salt,challenge=excluded.challenge,expires_at=excluded.expires_at,created_at=now(),consumed_at=null
 returning * into c;
 return jsonb_build_object('salt',c.salt,'challenge',c.challenge,'maxNumber',20000,'expiresAt',c.expires_at);
end; $$;
revoke all on function public.create_washover_browser_challenge(uuid) from public;
grant execute on function public.create_washover_browser_challenge(uuid) to anon,authenticated;

-- The existing validated intake is now callable only through the verified gate.
revoke all on function public.submit_washover_inquiry(text,uuid,jsonb) from public,anon,authenticated;

create or replace function public.tag_public_washover_inquiry()
returns trigger language plpgsql set search_path=public,pg_temp as $$
begin
 if current_setting('bwc.public_washover',true)='yes' and new.created_by is null
    and new.notes like 'WASHOVER WEBSITE · PENDING STAFF REVIEW.%' then
  new.washover_notice_version:='bwc-washover-2026-12-12';
 end if;
 return new;
end; $$;
drop trigger if exists tag_public_washover_inquiry on public.scheduled_appointments;
create trigger tag_public_washover_inquiry before insert on public.scheduled_appointments for each row execute function public.tag_public_washover_inquiry();

-- New landing inquiries must not copy customer PII into immutable audit logs.
-- Staff-created bookings and ALL pre-existing/financial audit trails are unchanged.
create or replace function public.minimize_washover_inquiry_audit()
returns trigger language plpgsql set search_path=public,pg_temp as $$
declare k text; d jsonb;
begin
 if new.entity_type='scheduled_appointments' and
 (new.details#>>'{after,washover_notice_version}'='bwc-washover-2026-12-12' or
  new.details#>>'{before,washover_notice_version}'='bwc-washover-2026-12-12') then
  foreach k in array array['before','after'] loop
   d:=new.details->k;
   if jsonb_typeof(d)='object' then
    new.details:=jsonb_set(new.details,array[k],jsonb_build_object('id',d->'id','business_id',d->'business_id','branch_id',d->'branch_id',
     'status',d->'status','created_at',d->'created_at','updated_at',d->'updated_at','washover_notice_version',d->'washover_notice_version','personal_details','not copied to audit'));
   end if;
  end loop;
 end if;
 return new;
end; $$;
drop trigger if exists minimize_washover_inquiry_audit on public.audit_logs;
create trigger minimize_washover_inquiry_audit before insert on public.audit_logs for each row execute function public.minimize_washover_inquiry_audit();

create or replace function public.submit_public_washover_inquiry(p_request_id uuid,p_input jsonb,p_solution integer)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare c public.washover_browser_challenges%rowtype; r jsonb; aid uuid; b uuid; br uuid; v jsonb;
begin
 if p_request_id is null or p_input is null or jsonb_typeof(p_input)<>'object' or octet_length(p_input::text)>12000 then raise exception 'Invalid inquiry.'; end if;
 if p_input->>'noticeVersion' is distinct from 'bwc-washover-2026-12-12' or p_input->'noticeAcknowledged' is distinct from 'true'::jsonb then
  raise exception 'Please read and acknowledge the current privacy notice.';
 end if;
 br:=case p_input->>'branch' when 'santa-rosa' then '84fecf85-fdd8-4dc6-bf8c-20f007782af7'::uuid
    when 'santo-tomas' then 'c87de8df-6ab3-4392-9508-612de0ec05f6'::uuid end;
 if br is null then raise exception 'Choose Santa Rosa or Santo Tomas.'; end if;
 -- A client cannot redirect intake to another tenant or branch ID.
 v:=(p_input-'branchId')||jsonb_build_object('branchId',br,'noticeVersion','bwc-inquiry-2026-12-11');
 perform pg_advisory_xact_lock(hashtextextended('washover-request:'||p_request_id::text,0));
 select * into c from public.washover_browser_challenges where request_id=p_request_id for update;
 if not found or p_solution is null or p_solution<0 or p_solution>20000 or
    encode(sha256(convert_to(c.salt||p_solution::text,'UTF8')),'hex')<>c.challenge then raise exception 'Browser verification failed. Please retry.'; end if;
 -- Lost-response retries may reuse the original proof, but cannot create another inquiry.
 if c.expires_at<=now() and not exists(select 1 from public.washover_inquiry_receipts where request_id=p_request_id) then
  raise exception 'Browser verification expired. Please retry.';
 end if;
 if exists(select 1 from public.washover_inquiry_receipts r join public.washover_inquiry_lifecycle l on l.appointment_id=r.appointment_id
   where r.request_id=p_request_id and l.erased_at is not null) then raise exception 'This old inquiry has expired. Please start a new inquiry.'; end if;
 perform set_config('bwc.public_washover','yes',true);
 r:=public.submit_washover_inquiry('9f8dab46da',p_request_id,v);
 perform set_config('bwc.public_washover','no',true);
 select appointment_id,business_id into aid,b from public.washover_inquiry_receipts where request_id=p_request_id;
 insert into public.washover_inquiry_lifecycle(appointment_id,business_id,branch_id,request_id) values(aid,b,br,(r->>'id')::uuid) on conflict do nothing;
 update public.washover_inquiry_receipts set notice_version='bwc-washover-2026-12-12' where request_id=p_request_id;
 update public.washover_browser_challenges set consumed_at=coalesce(consumed_at,now()) where request_id=p_request_id;
 return r||jsonb_build_object('analyticsAllowed',p_input->'analyticsAllowed'='true'::jsonb,'eventId','washover-lead-'||(r->>'id'));
end; $$;
revoke all on function public.submit_public_washover_inquiry(uuid,jsonb,integer) from public;
grant execute on function public.submit_public_washover_inquiry(uuid,jsonb,integer) to anon,authenticated;

create or replace function public.touch_washover_inquiry(p_appointment_id uuid)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
declare l public.washover_inquiry_lifecycle%rowtype;
begin
 select * into l from public.washover_inquiry_lifecycle where appointment_id=p_appointment_id for update;
 if not found or not (public.is_platform_admin() or public.is_business_manager(l.business_id)) then raise exception 'Not permitted.'; end if;
 if l.erased_at is not null or l.converted_at is not null then raise exception 'This inquiry is closed.'; end if;
 update public.washover_inquiry_lifecycle set last_contact_at=now() where appointment_id=p_appointment_id;
end; $$;
revoke all on function public.touch_washover_inquiry(uuid) from public;
grant execute on function public.touch_washover_inquiry(uuid) to authenticated;

create or replace function public.track_washover_staff_activity()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare ref text;
begin
 if new.created_by is not null and new.notes like 'WASHOVER WEBSITE · PENDING STAFF REVIEW.%' then
  ref:=substring(new.notes from 'Reference: ([0-9a-f-]{36})');
  update public.washover_inquiry_lifecycle set converted_at=coalesce(converted_at,now()),last_contact_at=now()
   where request_id::text=ref and business_id=new.business_id and branch_id=new.branch_id and erased_at is null;
 elsif tg_op='UPDATE' and new.washover_notice_version='bwc-washover-2026-12-12' and
  (to_jsonb(new)-'updated_at')<>(to_jsonb(old)-'updated_at') and
  new.client_name<>'Expired washover inquiry' then
  update public.washover_inquiry_lifecycle set last_contact_at=now() where appointment_id=new.id and erased_at is null;
 end if;
 return new;
end; $$;
drop trigger if exists track_washover_staff_activity on public.scheduled_appointments;
create trigger track_washover_staff_activity after insert or update on public.scheduled_appointments for each row execute function public.track_washover_staff_activity();

-- Returns counts only. Explicitly scoped to new, unconverted, inactive intake.
create or replace function public.expire_washover_inquiries()
returns integer language plpgsql security definer set search_path=public,pg_temp as $$
declare l record; n integer:=0;
begin
 for l in select x.* from public.washover_inquiry_lifecycle x join public.scheduled_appointments a on a.id=x.appointment_id
  where x.last_contact_at<now()-interval '6 months' and x.converted_at is null and x.erased_at is null
  and a.created_by is null and a.washover_notice_version='bwc-washover-2026-12-12'
  and not exists(select 1 from public.scheduled_appointments s where s.business_id=a.business_id and s.created_by is not null
   and (s.contact_number=a.contact_number or s.notes like '%'||x.request_id::text||'%'))
  order by x.last_contact_at limit 200 for update of x skip locked
 loop
  update public.washover_inquiry_lifecycle set erased_at=now() where appointment_id=l.appointment_id;
  update public.scheduled_appointments set client_name='Expired washover inquiry',contact_number='',vehicle='',year_model=null,color=null,
   notes='Personal details removed after six months of inactivity.',reference_number=null,status='Cancelled'
   where id=l.appointment_id and created_by is null;
  update public.washover_inquiry_receipts set fingerprint='expired:'||request_id,input_signature='expired',contact_hash='expired',campaign_labels='{}',
   receipt=jsonb_build_object('id',request_id,'status','expired') where appointment_id=l.appointment_id;
  n:=n+1;
 end loop;
 delete from public.washover_browser_challenges where expires_at<now()-interval '1 day';
 return n;
end; $$;
revoke all on function public.expire_washover_inquiries() from public,anon,authenticated;
notify pgrst,'reload schema';
commit;
