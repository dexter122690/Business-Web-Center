-- Additive landing-page intake. Reuses the existing public booking link boundary.
-- Client-created rows remain in Client Requests until staff prepares a schedule.
-- No existing appointments or cash/invoice records are changed.
begin;

create table if not exists public.washover_inquiry_receipts (
  request_id uuid primary key,
  business_id uuid not null references public.businesses(id),
  branch_id uuid not null references public.branches(id),
  appointment_id uuid references public.scheduled_appointments(id) on delete set null,
  fingerprint text not null,
  input_signature text not null,
  contact_hash text not null,
  receipt jsonb not null,
  notice_version text not null,
  measurement_allowed boolean not null default false,
  campaign_labels jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists washover_receipts_branch_time on public.washover_inquiry_receipts(branch_id,created_at);
create index if not exists washover_receipts_fingerprint on public.washover_inquiry_receipts(branch_id,fingerprint,created_at);
alter table public.washover_inquiry_receipts enable row level security;
revoke all on public.washover_inquiry_receipts from public,anon,authenticated;

create or replace function public.submit_washover_inquiry(p_short_code text,p_request_id uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path = public,pg_temp as $$
declare
  bid uuid; brid uuid; branch_label text; branch_slug text;
  link public.branch_appointment_links%rowtype;
  old public.washover_inquiry_receipts%rowtype;
  v jsonb; labels jsonb := '{}'; k text; val text;
  client_name text; phone text; unit_name text; choice text; package_name text;
  visit_day date; visit_clock time; today date := (now() at time zone 'Asia/Manila')::date;
  sig text; fp text; contact_fp text; appt uuid; result jsonb;
  allowed boolean;
begin
  if p_request_id is null or p_input is null or jsonb_typeof(p_input)<>'object' or octet_length(p_input::text)>12000 then
    raise exception 'Invalid request. Please reload the form.';
  end if;
  select l.* into link from public.branch_appointment_links l
    join public.businesses b on b.id=l.business_id
    join public.branches br on br.id=l.branch_id and br.business_id=b.id
    where l.short_code=lower(trim(p_short_code)) and l.enabled and b.status='active' and br.is_active;
  if link.branch_id is null then raise exception 'Booking connection is unavailable. Please contact the branch.'; end if;
  bid := link.business_id;
  branch_slug := trim(coalesce(p_input->>'branch',''));
  -- Explicit configured IDs are supplied by the page; membership is checked here.
  begin brid := (p_input->>'branchId')::uuid;
  exception when invalid_text_representation then raise exception 'Choose a valid branch.'; end;
  select br.name into branch_label from public.branches br where br.id=brid and br.business_id=bid and br.is_active;
  if branch_label is null or branch_slug not in ('santa-rosa','santo-tomas') then raise exception 'Choose an active branch.'; end if;
  if trim(coalesce(p_input->>'companyWebsite',''))<>'' then raise exception 'Request blocked by the spam check.'; end if;
  if p_input->'noticeAcknowledged' is distinct from 'true'::jsonb or p_input->>'noticeVersion' is distinct from 'bwc-inquiry-2026-12-11' then
    raise exception 'Please read and acknowledge the current inquiry privacy notice.';
  end if;
  client_name := regexp_replace(trim(coalesce(p_input->>'name','')),'\s+',' ','g');
  unit_name := regexp_replace(trim(coalesce(p_input->>'vehicle','')),'\s+',' ','g');
  phone := regexp_replace(trim(coalesce(p_input->>'phone','')),'[\s()+.-]','','g');
  if phone ~ '^09[0-9]{9}$' then phone := '63'||substr(phone,2); end if;
  choice := coalesce(p_input->>'intent',''); package_name := coalesce(p_input->>'package','');
  if char_length(client_name) not between 2 and 100 or char_length(unit_name) not between 2 and 120 or phone !~ '^[0-9]{10,15}$'
    or choice not in ('estimate','visit') or package_name not in ('unsure','exterior','full')
    or char_length(coalesce(p_input->>'color',''))>100 or char_length(coalesce(p_input->>'notes',''))>1500 then
    raise exception 'Please check the name, mobile number, vehicle and package.';
  end if;
  if choice='visit' then
    if coalesce(p_input->>'visitDate','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then raise exception 'Choose a valid visit date.'; end if;
    begin visit_day := (p_input->>'visitDate')::date;
    exception when others then raise exception 'Choose a valid visit date.'; end;
    if coalesce(p_input->>'visitTime','')<>'' then
      if (p_input->>'visitTime') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then raise exception 'Choose a valid visit time.'; end if;
      visit_clock := (p_input->>'visitTime')::time;
    end if;
  end if;
  allowed := p_input->'analyticsAllowed'='true'::jsonb;
  if coalesce(allowed,false) and jsonb_typeof(p_input->'attribution')='object' then
    foreach k in array array['utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id','campaign_id','adset_id','ad_id'] loop
      val := p_input->'attribution'->>k;
      if (k in ('utm_id','campaign_id','adset_id','ad_id') and val ~ '^[0-9]{5,30}$') or
         (k not in ('utm_id','campaign_id','adset_id','ad_id') and val ~ '^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$' and val !~ '[0-9]{7}') then
        labels := labels || jsonb_build_object(k,val);
      end if;
    end loop;
  end if;
  v := jsonb_build_object('branchId',brid,'name',client_name,'phone',phone,'vehicle',unit_name,'intent',choice,'package',package_name,
    'visitDate',visit_day,'visitTime',visit_clock,'color',trim(coalesce(p_input->>'color','')),'notes',trim(coalesce(p_input->>'notes','')));
  fp := md5(lower(v::text)); sig := md5((v||jsonb_build_object('allowed',coalesce(allowed,false),'labels',labels))::text);
  contact_fp := md5(phone);
  -- Serialize retries and each business intake to make duplicate/rate checks atomic.
  perform pg_advisory_xact_lock(hashtextextended('washover-request:'||p_request_id::text,0));
  perform pg_advisory_xact_lock(hashtextextended('washover-business:'||bid::text,0));
  select * into old from public.washover_inquiry_receipts where request_id=p_request_id;
  if found then
    if old.business_id<>bid or old.branch_id<>brid or old.input_signature<>sig then raise exception 'This request changed. Start a new inquiry.'; end if;
    if old.appointment_id is null then raise exception 'This request was removed by staff. Contact the branch before submitting again.'; end if;
    return old.receipt||jsonb_build_object('duplicate',true);
  end if;
  if choice='visit' and (visit_day<today or visit_day>today+365) then raise exception 'Choose today or a date within the next year (Philippine time).'; end if;
  if (select count(*) from public.washover_inquiry_receipts where business_id=bid and created_at>now()-interval '1 hour')>=500 then
    raise exception 'Too many requests. Please wait before submitting another inquiry.';
  end if;
  select * into old from public.washover_inquiry_receipts where branch_id=brid and fingerprint=fp and created_at>now()-interval '24 hours' order by created_at limit 1;
  if found then
    if old.appointment_id is null then raise exception 'This request was removed by staff. Contact the branch before submitting again.'; end if;
    insert into public.washover_inquiry_receipts(request_id,business_id,branch_id,appointment_id,fingerprint,input_signature,contact_hash,receipt,notice_version,measurement_allowed,campaign_labels)
      values(p_request_id,bid,brid,old.appointment_id,fp,sig,contact_fp,old.receipt,'bwc-inquiry-2026-12-11',coalesce(allowed,false),labels);
    return old.receipt||jsonb_build_object('duplicate',true);
  end if;
  if (select count(distinct appointment_id) from public.washover_inquiry_receipts where business_id=bid and contact_hash=contact_fp and created_at>now()-interval '1 hour')>=3
     or (select count(distinct appointment_id) from public.washover_inquiry_receipts where business_id=bid and created_at>now()-interval '1 hour')>=100 then
    raise exception 'Too many requests. Please wait before submitting another inquiry.';
  end if;
  insert into public.scheduled_appointments(business_id,branch_id,scheduled_date,scheduled_time,client_name,contact_number,vehicle,color,procedure,notes,client_response,status,created_by)
  values(bid,brid,coalesce(visit_day,today),visit_clock,client_name,phone,unit_name,nullif(v->>'color',''),
    case package_name when 'exterior' then 'Exterior Washover' when 'full' then 'Full Washover' else 'Washover assessment — package to confirm' end,
    'WASHOVER WEBSITE · PENDING STAFF REVIEW. '||case when choice='estimate' then 'Estimate / callback request. Intake date only; no visit booked.' else 'Preferred visit only; date and time are not confirmed.' end||
    E'\nReference: '||p_request_id::text||case when v->>'notes'<>'' then E'\nClient notes: '||(v->>'notes') else '' end,
    case when choice='estimate' then 'call' else 'visit' end,'Scheduled',null) returning id into appt;
  result := jsonb_build_object('id',p_request_id,'branch',branch_slug,'branchId',brid,'branchName',branch_label,'intent',choice,'package',package_name,'status','pending-staff-review','createdAt',now(),'duplicate',false);
  insert into public.washover_inquiry_receipts(request_id,business_id,branch_id,appointment_id,fingerprint,input_signature,contact_hash,receipt,notice_version,measurement_allowed,campaign_labels)
    values(p_request_id,bid,brid,appt,fp,sig,contact_fp,result,'bwc-inquiry-2026-12-11',coalesce(allowed,false),labels);
  return result;
end;
$$;
revoke all on function public.submit_washover_inquiry(text,uuid,jsonb) from public;
grant execute on function public.submit_washover_inquiry(text,uuid,jsonb) to anon,authenticated;
notify pgrst,'reload schema';
commit;
