const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const J=require('../payroll-v2/job-order.js'),root=path.resolve(__dirname,'../payroll-v2'),W=require(path.join(root,'workflow.js')),S=require(path.join(root,'simple-painter.js')),K=require(path.join(root,'contract-ledger.js'));
let n=0;const uid=()=>`jo-test-${++n}`;
function setup(){const s=S.save(W.emptyWorkspace([{id:'p',name:'Test Painter',position:'Auto painter',type:'contract',rate:0}],undefined,'2026-12-05'),'p',[{unit:'AVANZA',invoice:'DEMO-001',plate:'DEMO 001',year:'2025',color:'Gray',agreementMode:true,agreedWorkItems:[{description:'Repaint',amount:4200},{description:'Polish',amount:500}],weekly:1000},{unit:'SWIFT',invoice:'DEMO-002',plate:'DEMO 002',agreementMode:true,agreedWorkItems:[{description:'Washover',amount:10000}],weekly:500}],200,uid);return s;}
function input(s){const c=S.view(s,'p').snapshot;return {row:c.rows[0],employee:c.employee,period:c.period,preparedOn:'2026-12-05'};}
test('one-unit agreed labor print excludes other units, weekly pay, advance and balances',()=>{const s=setup(),before=structuredClone(s),m=J.model(input(s)),html=J.paper(m);assert.equal(m.total,470000);assert.equal(m.lines.length,2);assert.match(html,/₱4,700.00/);assert.doesNotMatch(html,/SWIFT|₱1,000.00|₱200.00|₱3,700.00|₱10,000.00/);assert.deepEqual(s,before);assert.match(html,/Accepted by/);assert.match(html,/Prepared \/ approved by/);});
test('additional work is included once at its effective cutoff',()=>{let s=setup();const id=input(s).row.job.id;s=K.apply(s,K.createEvent(s,'p',id,{kind:'addition',amount:800,effectiveOn:'2026-12-08',description:'Extra mirror repair',reason:'Sample authorized work',itemizedAgreement:true},uid));const m=J.model(input(s));assert.equal(m.total,550000);assert.equal(m.lines.length,3);assert.equal(m.lines.at(-1).amount,80000);});
test('pending, mismatched and unsaved agreements are blocked rather than inventing prices',()=>{const a=input(setup());assert.throws(()=>J.model({...a,dirty:true}),/Save table/);assert.throws(()=>J.model({...a,row:{job:{}}}),/Save the unit/);assert.throws(()=>J.model({...a,row:{...a.row,job:{...a.row.job,contractPending:true}}}),/Confirm/);assert.throws(()=>J.model({...a,items:[{description:'Bad mismatch',amount:1}]}),/do not match/);assert.throws(()=>J.model({...a,items:[{description:'Invalid',amount:NaN}]}),/Confirm/);});
test('legacy agreements remain a single total; old weekly lines are not reinterpreted as prices',()=>{let s=S.save(W.emptyWorkspace([{id:'p',name:'Legacy sample',type:'contract',position:'Painter',rate:0}],undefined,'2026-12-05'),'p',[{unit:'LEGACY',contract:9000,work:'Washover and polishing',workItems:[{description:'Weekly payment',amount:1200}]}],0,uid);const a=input(s);a.items=K.agreementItems(s,'p',a.row.job,a.period.end);const m=J.model(a);assert.equal(m.total,900000);assert.equal(m.lines.length,1);assert.equal(m.lines[0].amount,900000);});
test('print text is escaped and print-specific protections are present',()=>{const m=J.model({...input(setup()),preparedBy:'<img onerror=bad>',instructions:'<script>bad</script>'}),html=J.documentHtml(m,'https://example.test/payroll-v2/index.html');assert.ok(html.includes('&lt;script&gt;'));assert.ok(html.includes('&lt;img'));assert.doesNotMatch(html,/<img onerror|<script>bad/);const css=fs.readFileSync(path.join(root,'job-order.css'),'utf8');assert.match(css,/size:Letter portrait/);assert.match(css,/thead\{display:table-header-group/);assert.match(css,/break-inside:avoid/);assert.match(html,/STAFF WORK ASSIGNMENT/);});
test('compact strip keeps job details and signatures without an empty remarks block',()=>{const m=J.model(input(setup())),html=J.paper(m),css=fs.readFileSync(path.join(root,'job-order.css'),'utf8');assert.match(html,/jo-strip-body/);assert.match(html,/DEMO-001/);assert.match(html,/DEMO 001/);assert.match(html,/2025/);assert.match(html,/Gray/);assert.match(html,/Test Painter/);assert.match(html,/Staff signature/);assert.doesNotMatch(html,/jo-writing-lines|jo-instructions/);assert.match(css,/min-height:1\.375in/);assert.doesNotMatch(css,/overflow:hidden/);});
test('long work descriptions and optional remarks are preserved rather than truncated',()=>{const text='Detailed work instruction '.repeat(20),a=input(setup());a.items=[{description:text,amount:4700}];const m=J.model({...a,instructions:text});const html=J.paper(m);assert.equal(m.lines[0].description,text.trim());assert.ok(html.includes(text.trim()));assert.ok(html.includes('Notes:'));assert.equal(m.total,470000);});
const vm=require('node:vm'),A=require('../payroll-v2/payslip-archive.js');
function openFromApp(s,overrides={}){
 const source=fs.readFileSync(path.join(root,'app-v2.js'),'utf8'),part=source.match(/  function showJobOrder\(jobId\)\{[\s\S]*?\n  }/)[0];let printed;
 const env={state:s,ui:{employeeId:'p'},bootError:'',painterSaving:false,painterDirty:false,O:{access:'owner',branchName:'Test branch',busy:false},A,S,K,parent:{document:{querySelector:()=>({textContent:'Test business'})}},window:{PayrollJobOrder:{open:a=>{printed=J.model(a);return printed;}}},...overrides};
 vm.runInNewContext(part+';this.show=showJobOrder',env);
 return {run:id=>env.show(id),printed:()=>printed};
}
test('production uses the frozen released snapshot and never rewrites payroll',()=>{
 let s=setup();s=A.release(s,S.savedFor(s,'p').id,uid(),'2026-12-12');const before=structuredClone(s),id=input(s).row.job.id;
 const ui=openFromApp(s,{O:{access:'view',branchName:'Read-only branch'}});ui.run(id);
 assert.equal(ui.printed().total,470000);assert.equal(ui.printed().branch,'Read-only branch');assert.equal(ui.printed().company,'Test business');assert.deepEqual(s,before);
});
test('app print guard rejects unavailable access, unsaved input, saves in progress and wrong unit',()=>{
 const s=setup(),id=input(s).row.job.id;
 assert.throws(()=>openFromApp(s,{O:{access:'none'}}).run(id),/payroll access/);
 assert.throws(()=>openFromApp(s,{bootError:'Disconnected'}).run(id),/payroll access/);
 assert.throws(()=>openFromApp(s,{painterDirty:true}).run(id),/Save table/);
 assert.throws(()=>openFromApp(s,{painterSaving:true}).run(id),/Saving/);
 assert.throws(()=>openFromApp(s).run('another-employees-unit'),/selected payroll/);
});
test('compact print has dynamic escaped branding and no browser or server storage',()=>{
 const m=J.model({...input(setup()),company:'<b>Other business</b>',branch:'Branch & name'}),html=J.documentHtml(m,'https://bwc.test/payroll-v2/index.html');
 assert.match(html,/&lt;b&gt;Other business/);assert.match(html,/Branch &amp; name/);assert.match(html,/job-order.css\?v=20261205-strip/);
 assert.doesNotMatch(html,/LOCAL SAMPLE|NOT ISSUED|DEMO-002|15M AUTOCARE/);
 const src=fs.readFileSync(path.join(root,'job-order.js'),'utf8');assert.doesNotMatch(src,/sessionStorage|localStorage|fetch\(|\.rpc\(|supabase|\.upload\(|\.save\(/i);
 assert.match(src,/frame\.srcdoc=documentHtml/);assert.match(src,/dialog\.onclose=.*dialog\.remove/);
 assert.throws(()=>J.documentHtml(m,'javascript:bad'),/Invalid URL|Open Payroll/);
});
test('print action stays available in locked rows without unlocking inputs or submitting',()=>{
 const rows=['unit-1','','retained-1'].map((id,n)=>({dataset:n===2?{retainedJob:id}:{painterRow:id},querySelector:()=>null,append(el){this.child=el;}}));
 const win={document:{querySelectorAll:()=>rows,createElement:tag=>({tag,dataset:{}})}};
 vm.runInNewContext(fs.readFileSync(path.join(root,'job-order.js'),'utf8'),{window:win});win.PayrollJobOrder.mountButtons();
 assert.equal(rows[0].child.tag,'a');assert.equal(rows[0].child.role,'button');assert.equal(rows[1].child,undefined);assert.equal(rows[2].child.dataset.printJobOrder,'retained-1');
});
test('Invoice Making no longer loads or writes a separate repair order; old DB history remains',()=>{
 const shell=fs.readFileSync(path.join(root,'../index.html'),'utf8'),legacy=fs.readFileSync(path.join(root,'../repair-orders-online.js'),'utf8'),sw=fs.readFileSync(path.join(root,'../sw.js'),'utf8');
 assert.doesNotMatch(shell,/<script[^>]+src="repair-orders-online/);assert.doesNotMatch(sw,/repair-orders-online/);
 vm.runInNewContext(legacy,{});assert.doesNotMatch(legacy,/\.from\(|addEventListener|localStorage|supabase\.storage/);
 assert.ok(fs.existsSync(path.join(root,'../supabase/018_service_repair_orders.sql')));
 const cacheVersion=sw.match(/bwc-invoice-offline-v(\d+)-/)[1];assert.ok(Number(cacheVersion)>=75);assert.ok(sw.includes('version:'+cacheVersion));
});
