const {test,before,after}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {PGlite}=require(process.env.BWC_PGLITE_PATH||'@electric-sql/pglite');
const {create}=require('../washover/pixel.js'),api=require('../washover/booking-api.js');
let db;
const biz='ce3d6ecf-239e-4b27-a1f6-0ce7ddd16875',sr='84fecf85-fdd8-4dc6-bf8c-20f007782af7',st='c87de8df-6ab3-4392-9508-612de0ec05f6';
const data=(o={})=>({branch:'santa-rosa',intent:'estimate',package:'exterior',name:'TEST ONLY Customer',phone:'09170000000',vehicle:'TEST ONLY Vios',noticeAcknowledged:true,noticeVersion:'bwc-washover-2026-12-12',analyticsAllowed:false,...o});
const q=async(sql,args=[])=>(await db.query(sql,args)).rows;
const challenge=async id=>(await q('select create_washover_browser_challenge($1) as v',[id]))[0].v;
const solve=c=>{for(let i=0;i<=c.maxNumber;i++)if(crypto.createHash('sha256').update(c.salt+i).digest('hex')===c.challenge)return i;throw new Error('unsolved');};
const post=async(value,id,solution)=>(await q('select submit_public_washover_inquiry($1,$2,$3) as v',[id,JSON.stringify(value),solution]))[0].v;
const submit=async value=>{const id=crypto.randomUUID(),c=await challenge(id),solution=solve(c);return post(value,id,solution);};
before(async()=>{
 db=new PGlite();await db.exec(`create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key);
 create table businesses(id uuid primary key,status text);create table branches(id uuid primary key,business_id uuid references businesses(id),name text,is_active boolean);
 create function set_updated_at() returns trigger language plpgsql as $$begin new.updated_at=now();return new;end$$;
 create function is_platform_admin() returns boolean language sql as $$select false$$;
 create function is_business_member(uuid) returns boolean language sql as $$select false$$;
 create function is_business_manager(uuid) returns boolean language sql as $$select coalesce(current_setting('test.manager',true),'no')='yes'$$;
 create table audit_logs(entity_type text,entity_id text,details jsonb);
 create function fake_audit() returns trigger language plpgsql as $$begin insert into audit_logs values('scheduled_appointments',new.id,jsonb_build_object('before',case when TG_OP='UPDATE' then to_jsonb(old) else null end,'after',to_jsonb(new)));return new;end$$;`);
 const read=f=>fs.readFileSync(path.join(__dirname,'../supabase',f),'utf8');
 await db.exec(read('007_schedule.sql'));await db.exec('alter table scheduled_appointments add branch_id uuid references branches(id)');
 await db.exec(read('023_public_appointment_links.sql'));await db.exec('alter table branch_appointment_links add short_code text');
 await db.exec(read('115_washover_inquiry_requests.sql'));await db.exec(read('122_public_washover_intake.sql'));await db.exec(read('122_public_washover_intake.sql'));
 await db.exec(`create trigger fake_audit after insert or update on scheduled_appointments for each row execute function fake_audit();insert into businesses values('${biz}','active');insert into branches values('${sr}','${biz}','STA. ROSA',true),('${st}','${biz}','STO. TOMAS',true);insert into branch_appointment_links(business_id,branch_id,short_code) values('${biz}','${sr}','9f8dab46da');insert into auth.users values('10000000-0000-4000-8000-000000000001');`);
});
after(async()=>db.close());
test('public intake routes both branches and records actual consent; no PII in receipt or audit',async()=>{
 for(const [branch,branchId] of [['santa-rosa',sr],['santo-tomas',st]]){
  const r=await submit(data({branch,phone:branch==='santa-rosa'?'09170000100':'09170000101',analyticsAllowed:true}));
  assert.equal(r.branchId,branchId);assert.equal(r.status,'pending-staff-review');assert.equal(r.analyticsAllowed,true);assert.equal(r.eventId,'washover-lead-'+r.id);
  const a=(await q('select a.* from scheduled_appointments a join washover_inquiry_receipts r on r.appointment_id=a.id where r.request_id=$1',[r.id]))[0];
  assert.equal(a.created_by,null);assert.equal(a.washover_notice_version,'bwc-washover-2026-12-12');
  const logs=JSON.stringify(await q('select details from audit_logs where entity_id=$1',[a.id]));assert.ok(!logs.includes('Customer'));assert.ok(!logs.includes('63917'));assert.ok(logs.includes('not copied to audit'));
  assert.ok(!JSON.stringify(r).includes('Customer'));
 }
});
test('missing, incorrect, expired and cross-request browser proofs are rejected',async()=>{
 const id=crypto.randomUUID(),c=await challenge(id),answer=solve(c);
 await assert.rejects(post(data(),id,null),/verification failed/);await assert.rejects(post(data(),id,(answer+1)%20001),/verification failed/);
 await assert.rejects(post(data(),crypto.randomUUID(),answer),/verification failed/);
 await db.query("update washover_browser_challenges set expires_at=now()-interval '1 second' where request_id=$1",[id]);
 await assert.rejects(post(data(),id,answer),/verification expired/);
});
test('lost-response retries and duplicate submissions preserve one receipt and event ID',async()=>{
 const id=crypto.randomUUID(),c=await challenge(id),answer=solve(c),v=data({phone:'09170000102'});
 const a=await post(v,id,answer);await db.query("update washover_browser_challenges set expires_at=now()-interval '1 second' where request_id=$1",[id]);
 const b=await post(v,id,answer);assert.equal(b.id,a.id);assert.equal(b.duplicate,true);assert.equal(b.eventId,a.eventId);
 await assert.rejects(post({...v,vehicle:'Changed'},id,answer),/request changed/);
 const d=await submit(v);assert.equal(d.id,a.id);assert.equal(d.eventId,a.eventId);
});
test('server canonicalizes branch ID, validates notice and drops unsafe attribution',async()=>{
 const r=await submit(data({phone:'09170000103',branchId:st,analyticsAllowed:true,attribution:{utm_source:'facebook',email:'secret@example.test',utm_term:'09170000000'}}));
 assert.equal(r.branchId,sr);const saved=(await q('select * from washover_inquiry_receipts where request_id=$1',[r.id]))[0];assert.deepEqual(saved.campaign_labels,{utm_source:'facebook'});
 assert.equal(saved.notice_version,'bwc-washover-2026-12-12');
 await assert.rejects(submit(data({noticeVersion:'old'})),/privacy notice/);await assert.rejects(submit(data({companyWebsite:'spam'})),/spam/);
});
test('anonymous access cannot bypass verified gate or read private data',async()=>{
 await db.exec('set role anon');try{
  await assert.rejects(q('select submit_washover_inquiry($1,$2,$3)',['9f8dab46da',crypto.randomUUID(),JSON.stringify(data())]),/permission denied/);
  for(const table of ['washover_browser_challenges','washover_inquiry_lifecycle','washover_inquiry_receipts','scheduled_appointments'])await assert.rejects(q('select * from '+table),/permission denied/);
  await assert.rejects(q('select expire_washover_inquiries()'),/permission denied/);
  await assert.rejects(q('select touch_washover_inquiry($1)',[crypto.randomUUID()]),/permission denied/);
  assert.equal((await submit(data({phone:'09170000104'}))).status,'pending-staff-review');
 }finally{await db.exec('reset role');}
});
test('six-month cleanup erases only old unconverted inquiry PII; totals and financial data are not targeted',async()=>{
 const r=await submit(data({phone:'09170000105'}));const l=(await q('select * from washover_inquiry_lifecycle where request_id=$1',[r.id]))[0];
 await db.query("update washover_inquiry_lifecycle set last_contact_at=now()-interval '7 months' where request_id=$1",[r.id]);
 assert.equal((await q('select expire_washover_inquiries() as n'))[0].n,1);
 const a=(await q('select * from scheduled_appointments where id=$1',[l.appointment_id]))[0];assert.equal(a.client_name,'Expired washover inquiry');assert.equal(a.contact_number,'');assert.equal(a.status,'Cancelled');
 const saved=(await q('select * from washover_inquiry_receipts where request_id=$1',[r.id]))[0];assert.equal(saved.contact_hash,'expired');assert.equal(saved.input_signature,'expired');assert.deepEqual(saved.campaign_labels,{});
 assert.ok(!(JSON.stringify(await q('select details from audit_logs where entity_id=$1',[a.id]))).includes('Customer'));
 assert.equal((await q('select expire_washover_inquiries() as n'))[0].n,0);
});
test('genuine staff contact restarts retention; unauthorized caller is rejected',async()=>{
 const r=await submit(data({phone:'09170000106'})),l=(await q('select * from washover_inquiry_lifecycle where request_id=$1',[r.id]))[0];
 await db.query("update washover_inquiry_lifecycle set last_contact_at=now()-interval '7 months' where request_id=$1",[r.id]);
 await assert.rejects(q('select touch_washover_inquiry($1)',[l.appointment_id]),/Not permitted/);
 await db.exec("select set_config('test.manager','yes',false)");await q('select touch_washover_inquiry($1)',[l.appointment_id]);await db.exec("select set_config('test.manager','no',false)");
 assert.equal((await q('select expire_washover_inquiries() as n'))[0].n,0);
});
test('prepared staff booking is retained and marks its source inquiry converted',async()=>{
 const r=await submit(data({phone:'09170000107'})),l=(await q('select * from washover_inquiry_lifecycle where request_id=$1',[r.id]))[0];
 await db.query(`insert into scheduled_appointments(business_id,branch_id,scheduled_date,client_name,contact_number,vehicle,notes,created_by)
 select business_id,branch_id,scheduled_date,client_name,contact_number,vehicle,notes,'10000000-0000-4000-8000-000000000001' from scheduled_appointments where id=$1`,[l.appointment_id]);
 await db.query("update washover_inquiry_lifecycle set last_contact_at=now()-interval '7 months' where request_id=$1",[r.id]);
 assert.ok((await q('select converted_at from washover_inquiry_lifecycle where request_id=$1',[r.id]))[0].converted_at);
 assert.equal((await q('select expire_washover_inquiries() as n'))[0].n,0);
 assert.equal((await q('select client_name from scheduled_appointments where id=$1',[l.appointment_id]))[0].client_name,'TEST ONLY Customer');
});
function browser(host='www.business-web-center.com',pathname='/washover/'){
 const store=new Map(),scripts=[];return {location:{hostname:host,pathname},document:{cookie:'',documentElement:{dataset:{}},createElement:()=>({}),head:{appendChild:s=>scripts.push(s)}},sessionStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)},scripts};
}
const receipt={id:'10000000-0000-4000-8000-000000000010',eventId:'washover-lead-10000000-0000-4000-8000-000000000010',status:'pending-staff-review',analyticsAllowed:true,branch:'santa-rosa',package:'full'};
test('no Pixel script before consent, on localhost, or in private dashboard',()=>{
 for(const b of [browser('localhost'),browser('www.business-web-center.com','/index.html')]){const p=create(b);p.consent(true);assert.equal(b.scripts.length,0);assert.equal(p.lead(receipt),false);}
 const b=browser(),p=create(b);p.consent(false);assert.equal(b.scripts.length,0);assert.equal(p.lead(receipt),false);
 p.consent(true);assert.equal(b.scripts.length,1);assert.deepEqual(Array.from(b.fbq.queue[0]),['consent','revoke']);
 assert.ok(b.fbq.queue.some(x=>x[0]==='set'&&x[1]==='autoConfig'&&x[2]===false));
});
test('only confirmed permitted Lead sends, and duplicate retries never send a second event',()=>{
 const b=browser(),p=create(b);p.consent(true);
 b.fbq.callMethod=function(){this.queue.push(arguments);};b.scripts[0].onload();
 for(const r of [null,{...receipt,status:'test-only-not-sent'},{...receipt,analyticsAllowed:false},{...receipt,eventId:'fake'},{...receipt,branch:'other'}])assert.equal(p.lead(r),false);
 assert.equal(p.lead({...receipt,name:'DO NOT SEND',phone:'SECRET'}),true);assert.equal(p.lead(receipt),false);
 const leads=b.fbq.queue.filter(x=>x[2]==='Lead');assert.equal(leads.length,1);assert.ok(!JSON.stringify(leads).includes('SECRET'));assert.ok(!JSON.stringify(leads).includes('DO NOT SEND'));
 assert.equal(leads[0][4].eventID,receipt.eventId);
 p.consent(false);assert.equal(p.lead({...receipt,eventId:'washover-lead-10000000-0000-4000-8000-000000000011'}),false);assert.equal(b.fbq.queue.filter(x=>x[0]==='trackSingle').length,0);
});
test('public booking client requires valid confirmed branch receipt and retains safe errors',async()=>{
 const fetcher=async(url,options)=>{assert.ok(url.endsWith('submit_public_washover_inquiry'));assert.equal(options.credentials,'omit');assert.equal(JSON.parse(options.body).p_solution,3);return {ok:true,json:async()=>({...receipt,branchId:sr})};};
 assert.equal((await api.submit(data(),receipt.id,3,fetcher)).id,receipt.id);
 await assert.rejects(api.submit(data(),receipt.id,3,async()=>({ok:true,json:async()=>({...receipt,branchId:st})})),/incomplete/);
});
test('public page has approved contact, no owner simulator and no direct unconditional Pixel',()=>{
 const html=fs.readFileSync(path.join(__dirname,'../washover/index.html'),'utf8');
 for(const text of ['15mbranch2@gmail.com','0969 165 0652','six months','15M Automotive Care Services'])assert.ok(html.includes(text));
 for(const text of ['id="test-tools"','id="test-scenario"','PRIVATE CONNECTED PREVIEW','<noscript','src="https://connect.facebook'])assert.ok(!html.includes(text));
 assert.ok(html.includes('/washover/pixel.js'));assert.ok(html.includes('href="tel:+639691650652"'));
});
