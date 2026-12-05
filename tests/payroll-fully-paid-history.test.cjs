const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const W=require('../payroll-v2/workflow.js'),S=require('../payroll-v2/simple-painter.js'),K=require('../payroll-v2/contract-ledger.js'),A=require('../payroll-v2/payslip-archive.js'),PDF=require('../payroll-v2/pdf.js');
let serial=0;const uid=()=>`fully-paid-${++serial}`,copy=structuredClone;
const seed=(name='Fictional Painter')=>W.emptyWorkspace([{id:'p',name,position:'Auto painter',type:'contract',rate:0}],undefined,'2026-11-21');
const ctx=state=>({state,esc:v=>String(v??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;'),peso:String,button:()=>'',range:()=>'',access:'owner',agreedJobPricing:true});
const snap=s=>S.view(s,'p').snapshot,upper=s=>S.render(ctx(s),'p').split('<form id="painterWorksheet"')[1].split('</tbody>')[0];
function paid(name){return S.save(seed(name),'p',[
 {unit:'QA Avanza',invoice:'QA-1',plate:'TEST PAID',agreementMode:true,agreedWorkItems:[{description:'Repair',amount:4700}],weekly:4700},
 {unit:'QA Ongoing',invoice:'QA-2',plate:'TEST OPEN',agreementMode:true,agreedWorkItems:[{description:'Paint',amount:5000}],weekly:1000},
 {unit:'QA Retained',invoice:'QA-3',plate:'TEST RETAINED',agreementMode:true,agreedWorkItems:[{description:'Repair',amount:3000}],weekly:1000,retentionStatus:'retained',unitReleasedOn:'2026-11-25'}
],200,uid)}
const next=s=>W.selectWeek(s,'2026-11-28');

test('fully paid ongoing units hide only after their payment cutoff, without physical release or deletion',()=>{
 const s=paid(),before=copy(s),c=snap(s),future=next(s),f=snap(future);
 assert.deepEqual(S.activeRows(c).map(r=>r.job.unit),['QA Avanza','QA Ongoing']);
 assert.equal(S.fullyPaidRows(c).length,0);assert.match(upper(s),/QA Avanza/);
 assert.deepEqual(S.activeRows(f).map(r=>r.job.unit),['QA Ongoing']);assert.doesNotMatch(upper(future),/QA Avanza/);
 assert.deepEqual(S.fullyPaidRows(f).map(r=>r.job.unit),['QA Avanza']);assert.equal(f.rows.length,3);
 assert.equal(S.isReleased(f.rows[0].job),false);assert.ok(!f.rows[0].job.unitReleasedOn);
 assert.match(S.fullyPaidHistory(ctx(future),f),/QA Avanza/);assert.deepEqual(s,before);
});

test('a payment that clears the balance this week stays in the editor and payslip until the following cutoff',()=>{
 const s=paid(),id=snap(s).rows[1].job.id,future=next(s);
 const cleared=S.save(future,'p',[{id,agreementMode:true,weekly:4000}],0,uid),c=snap(cleared);
 assert.deepEqual(S.activeRows(c).map(r=>r.job.unit),['QA Ongoing']);assert.equal(c.rows[1].remaining,0);
 assert.match(upper(cleared),/QA Ongoing/);assert.match(JSON.stringify(PDF.definition(S.savedFor(cleared,'p'))),/QA Ongoing/);
 assert.equal(c.net,4000);assert.equal(S.fullyPaidRows(c).length,1);
 const later=W.selectWeek(cleared,'2026-12-05');assert.equal(S.activeRows(snap(later)).length,0);assert.equal(S.fullyPaidRows(snap(later)).length,2);
 // A later payment must never make an earlier opening balance look settled.
 assert.match(upper(W.selectWeek(cleared,'2026-11-21')),/QA Ongoing/);
});

test('unknown, reset, zero-price, missing and overpaid values are never silently classified as fully paid',()=>{
 const c={period:W.weeklyPeriod('2026-11-28')},row={job:{id:'qa',employeeId:'p',contract:1000},opening:0,remaining:0,weekly:0};
 assert.equal(S.fullyPaidBeforeWeek(row,c),true);
 for(const job of [{contractPending:true},{pricingSetup:{firstWeek:'2026-11-21'}},{contract:0},{contract:null},{contract:undefined},{contract:'1000'},{contract:NaN}]){
  assert.equal(S.fullyPaidBeforeWeek({...row,job:{...row.job,...job}},c),false);
 }
 for(const change of [{opening:null},{opening:undefined},{opening:NaN},{opening:-1},{remaining:null},{remaining:-1},{weekly:1},{weekly:undefined},{weekly:'0'},{opening:1000,remaining:1000}])assert.equal(S.fullyPaidBeforeWeek({...row,...change},c),false);
 const pending=S.save(seed(),'p',[{unit:'Unconfirmed',contract:'',weekly:0}],0,uid),later=next(pending);
 assert.match(upper(later),/Unconfirmed/);assert.equal(S.fullyPaidRows(snap(later)).length,0);
});

test('outstanding ongoing and physically released units remain in their separate tables',()=>{
 const s=next(paid()),c=snap(s);
 assert.deepEqual(S.activeRows(c).map(r=>r.job.unit),['QA Ongoing']);
 assert.deepEqual(S.balanceRows(c).map(r=>r.job.unit),['QA Retained']);
 assert.doesNotMatch(S.fullyPaidHistory(ctx(s),c),/QA Ongoing|QA Retained/);
});

test('historical retained receipts count only before this cutoff, never for current or future payment dates',()=>{
 const row={job:{id:'qa',employeeId:'p',contract:1000,retentionStatus:'retained'},opening:200,remaining:200,weekly:0},c={period:W.weeklyPeriod('2026-11-28')};
 const receipt={jobId:'qa',employeeId:'p',amount:200,receivedOn:'2026-11-27'};
 assert.equal(S.fullyPaidBeforeWeek(row,c,[receipt]),true);
 for(const change of [{receivedOn:'2026-11-28'},{receivedOn:'2026-12-05'},{receivedOn:'invalid'},{amount:199},{amount:201},{amount:'200'},{employeeId:'other'},{jobId:'other'}])assert.equal(S.fullyPaidBeforeWeek(row,c,[{...receipt,...change}]),false);
 assert.equal(S.fullyPaidBeforeWeek({...row,weekly:1},c,[receipt]),false);
 assert.equal(S.fullyPaidBeforeWeek({...row,job:{...row.job,contractPending:true}},c,[receipt]),false);
});

test('fully paid physically released units remain searchable but do not offer an automatic reopen',()=>{
 const s=S.save(seed(),'p',[{unit:'Released settled',contract:1000,weekly:1000,retentionStatus:'retained',unitReleasedOn:'2026-11-25'}],0,uid),future=next(s),c=snap(future),html=S.fullyPaidHistory(ctx(future),c);
 assert.equal(S.fullyPaidRows(c).length,1);assert.match(html,/Released settled|separate new transaction/);
 assert.doesNotMatch(html,/data-contract-action="addition"/);assert.match(html,/data-contract-action="history"/);
 assert.equal(S.activeRows(c).length,0);assert.equal(S.balanceRows(c).length,0);
});

for(const branch of ['Sta. Rosa','Sto. Tomas'])test(`${branch}: saving visible rows preserves hidden units and all earlier payments`,()=>{
 const s=paid(branch),past=copy(s.painterTestSheets),future=next(s),hidden=copy(snap(future).rows[0]);
 const visible=S.activeRows(snap(future)).map(r=>({id:r.job.id,agreementMode:true,weekly:500}));
 const saved=S.save(future,'p',visible,100,uid),c=snap(saved);
 assert.deepEqual(c.rows.find(r=>r.job.id===hidden.job.id),hidden);assert.equal(c.basic,500);assert.equal(c.net,400);
 assert.deepEqual(saved.painterTestSheets.slice(0,-1),past);assert.deepEqual(S.validate(saved,s),[]);
 const reloaded=JSON.parse(JSON.stringify(saved));assert.doesNotMatch(upper(reloaded),/QA Avanza/);
 assert.match(S.fullyPaidHistory(ctx(reloaded),snap(reloaded)),/QA Avanza/);
 const resaved=S.save(reloaded,'p',S.activeRows(c).map(r=>({id:r.job.id,agreementMode:true,weekly:r.weekly})),100,uid);
 assert.deepEqual(snap(resaved).rows,c.rows);assert.equal(resaved.painterTestSheets.length,saved.painterTestSheets.length);
});

test('additional work from history reactivates the ongoing unit from its effective cutoff without changing old amounts',()=>{
 let s=paid();s=A.release(s,S.savedFor(s,'p').id,uid(),'2026-11-28');s=S.save(next(s),'p',[],0,uid);
 const before=copy(s),id=snap(s).rows[0].job.id,oldPrint=JSON.stringify(PDF.definition(s.releasedPainterSlips[0]));
 assert.match(S.fullyPaidHistory(ctx(s),snap(s)),/data-contract-action="addition"/);
 const event=K.createEvent(s,'p',id,{kind:'addition',amount:500,effectiveOn:'2026-11-28',description:'Extra polishing',reason:'Approved new work',itemizedAgreement:true},uid);
 const changed=K.apply(s,event),c=snap(changed);
 assert.equal(c.rows[0].job.contract,5200);assert.equal(c.rows[0].opening,500);assert.equal(c.rows[0].weekly,0);assert.equal(c.rows[0].remaining,500);
 assert.match(upper(changed),/QA Avanza/);assert.equal(S.fullyPaidRows(c).length,0);
 assert.equal(c.net,snap(s).net);assert.deepEqual(changed.painterTestSheets[0],s.painterTestSheets[0]);
 assert.deepEqual(changed.releasedPainterSlips,s.releasedPainterSlips);assert.equal(JSON.stringify(PDF.definition(changed.releasedPainterSlips[0])),oldPrint);
 assert.deepEqual(S.validate(changed,s),[]);assert.deepEqual(s,before);
 const laterEvent=K.createEvent(s,'p',id,{kind:'addition',amount:500,effectiveOn:'2026-12-05',description:'Later polishing',reason:'Later approved work',itemizedAgreement:true},uid);
 const later=K.apply(s,laterEvent);assert.doesNotMatch(upper(later),/QA Avanza/);assert.match(upper(W.selectWeek(later,'2026-12-05')),/QA Avanza/);
});

test('locked historical print rows and snapshots are never filtered or rewritten by editor visibility',()=>{
 let s=paid();s=A.release(s,S.savedFor(s,'p').id,uid(),'2026-11-28');
 const before=copy(s),pdf=JSON.stringify(PDF.definition(s.releasedPainterSlips[0]));
 const c=snap(next(s));assert.ok(S.mainRows(c).some(r=>r.job.unit==='QA Avanza'));
 S.render(ctx(next(s)),'p');S.render(ctx(s),'p');
 assert.deepEqual(s,before);assert.equal(JSON.stringify(PDF.definition(s.releasedPainterSlips[0])),pdf);
 assert.throws(()=>S.save(s,'p',[],0,uid),/released payslip/);
});

test('history is collapsed, escaped and read-only for viewers; it never creates duplicate job inputs',()=>{
 let s=S.save(seed(),'p',[{unit:'<img src=x>',plate:'<script>',invoice:'"injected',contract:1000,weekly:1000}],0,uid);s=next(s);
 const html=S.fullyPaidHistory(ctx(s),snap(s)),viewer=S.fullyPaidHistory({...ctx(s),access:'view'},snap(s));
 assert.match(html,/<details id="painterFullyPaid" class="painter-histories">/);assert.doesNotMatch(html,/<details[^>]*\bopen\b/);
 assert.match(html,/&lt;img/);assert.match(html,/&quot;injected/);assert.doesNotMatch(html,/<img|<script|<input|data-painter-row/);
 assert.match(html,/data-contract-action="addition"/);assert.doesNotMatch(viewer,/data-contract-action="addition"/);assert.match(viewer,/Job history/);
});

test('updated assets are cache-versioned and duplicate-unit guidance names fully paid history',()=>{
 const html=fs.readFileSync(require.resolve('../payroll-v2/index.html'),'utf8'),app=fs.readFileSync(require.resolve('../payroll-v2/app-v2.js'),'utf8');
 for(const name of ['simple-painter.js','painter-table.css'])assert.ok(html.includes(name+'?v=20261129-fully-paid-history'));
 assert.ok(html.includes('app-v2.js?v=20261205-job-order'));
 assert.match(app,/Check the upper table, Fully Paid Units \/ History, or Balance and retained units/);
});
