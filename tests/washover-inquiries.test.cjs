const {test,before,after}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {PGlite}=require(process.env.BWC_PGLITE_PATH||'@electric-sql/pglite');
let db;
const biz='ce3d6ecf-239e-4b27-a1f6-0ce7ddd16875',sr='84fecf85-fdd8-4dc6-bf8c-20f007782af7',st='c87de8df-6ab3-4392-9508-612de0ec05f6';
const data=(o={})=>({branch:'santa-rosa',branchId:sr,intent:'estimate',package:'full',name:'TEST Customer',phone:'09170000000',vehicle:'TEST Vios',noticeAcknowledged:true,noticeVersion:'bwc-inquiry-2026-12-11',analyticsAllowed:false,...o});
const submit=async(input,id=crypto.randomUUID(),code='9f8dab46da')=>(await db.query('select submit_washover_inquiry($1,$2,$3) as v',[code,id,JSON.stringify(input)])).rows[0].v;
const scalar=async(sql)=>(await db.query(sql)).rows[0].v;
before(async()=>{
 db=new PGlite();await db.exec(`create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key);
 create table businesses(id uuid primary key,status text);create table branches(id uuid primary key,business_id uuid references businesses(id),name text,is_active boolean);
 create function set_updated_at() returns trigger language plpgsql as $$begin return new;end$$;
 create function is_platform_admin() returns boolean language sql as $$select false$$;
 create function is_business_member(uuid) returns boolean language sql as $$select false$$;
 create function is_business_manager(uuid) returns boolean language sql as $$select false$$;`);
 const read=f=>fs.readFileSync(path.join(__dirname,'../supabase',f),'utf8');
 await db.exec(read('007_schedule.sql'));await db.exec('alter table scheduled_appointments add branch_id uuid references branches(id)');
 await db.exec(read('023_public_appointment_links.sql'));
 await db.exec('alter table branch_appointment_links add short_code text');
 await db.exec(read('115_washover_inquiry_requests.sql'));await db.exec(read('115_washover_inquiry_requests.sql'));
 await db.exec(`insert into businesses values('${biz}','active');insert into branches values('${sr}','${biz}','STA. ROSA',true),('${st}','${biz}','STO. TOMAS',true);insert into branch_appointment_links(business_id,branch_id,short_code) values('${biz}','${sr}','9f8dab46da')`);
});
after(async()=>db.close());
test('both branches route to existing pending client intake, not a staff calendar appointment',async()=>{
 for(const [branch,branchId] of [['santa-rosa',sr],['santo-tomas',st]]){
  const receipt=await submit(data({branch,branchId}));assert.equal(receipt.status,'pending-staff-review');
  const row=(await db.query('select a.* from scheduled_appointments a join washover_inquiry_receipts r on r.appointment_id=a.id where r.request_id=$1',[receipt.id])).rows[0];
  assert.equal(row.branch_id,branchId);assert.equal(row.created_by,null);assert.equal(row.client_response,'call');assert.match(row.notes,/Intake date only; no visit booked/);
  assert.equal(row.procedure,'Full Washover');assert.equal(row.contact_number,'639170000000');
  assert.ok(!JSON.stringify(receipt).includes('Customer'));assert.ok(!JSON.stringify(receipt).includes('63917'));
 }
});
test('safe retries and equivalent duplicate submissions create only one appointment',async()=>{
 const payload=data({phone:'09170000001'}),id=crypto.randomUUID(),n=Number(await scalar('select count(*) as v from scheduled_appointments'));
 const a=await submit(payload,id);assert.equal((await submit(payload,id)).id,a.id);
 assert.equal((await submit({...payload,phone:'+63 917 000 0001'})).id,a.id);
 assert.equal(Number(await scalar('select count(*) as v from scheduled_appointments')),n+1);
 await assert.rejects(submit({...payload,vehicle:'Changed'},id),/request changed/);
});
test('server blocks invalid input, closed links, other business and inactive branch',async()=>{
 for(const override of [{branchId:crypto.randomUUID()},{branchId:'bad'},{companyWebsite:'bot'},{noticeAcknowledged:false},{name:'x'},{phone:'hello'},{package:'cheap'},{intent:'visit',visitDate:'2026-02-30'},{intent:'visit',visitDate:'2000-01-01'},{intent:'visit',visitDate:'2099-01-01'},{notes:'x'.repeat(1501)}]) await assert.rejects(submit(data(override)));
 await assert.rejects(submit(data(),crypto.randomUUID(),'inactive'),/unavailable/);
 await db.exec(`update branches set is_active=false where id='${st}'`);await assert.rejects(submit(data({branch:'santo-tomas',branchId:st})),/active branch/);await db.exec(`update branches set is_active=true where id='${st}'`);
});
test('visit preference, privacy and campaign whitelist are saved without advertising transmission',async()=>{
 const day=await scalar("select ((now() at time zone 'Asia/Manila')::date+1)::text as v");
 const r=await submit(data({phone:'09170000002',intent:'visit',visitDate:day,visitTime:'14:30',analyticsAllowed:true,attribution:{utm_source:'facebook',utm_campaign:'washover',email:'secret@example.test',fbclid:'private',utm_term:'09170000000'}}));
 const saved=(await db.query('select r.*,a.client_response,a.scheduled_date::text as day,a.scheduled_time::text as clock from washover_inquiry_receipts r join scheduled_appointments a on a.id=r.appointment_id where request_id=$1',[r.id])).rows[0];
 assert.equal(saved.client_response,'visit');assert.equal(saved.day,day);assert.equal(saved.clock,'14:30:00');assert.deepEqual(saved.campaign_labels,{utm_source:'facebook',utm_campaign:'washover'});
 const off=await submit(data({phone:'09170000003',attribution:{utm_source:'facebook'}}));assert.deepEqual((await db.query('select campaign_labels from washover_inquiry_receipts where request_id=$1',[off.id])).rows[0].campaign_labels,{});
});
test('server throttles changed requests; anonymous callers cannot read receipts or appointments',async()=>{
 for(let i=0;i<3;i++) await submit(data({phone:'09170000004',vehicle:'TEST unit '+i}));
 await assert.rejects(submit(data({phone:'09170000004',vehicle:'TEST unit 4'})),/Too many/);
 await db.exec('set role anon');
 try {await assert.rejects(db.query('select * from washover_inquiry_receipts'),/permission denied/);await assert.rejects(db.query('select * from scheduled_appointments'),/permission denied/);
  assert.equal((await submit(data({phone:'09170000005'}))).status,'pending-staff-review');
 }finally{await db.exec('reset role')}
});
