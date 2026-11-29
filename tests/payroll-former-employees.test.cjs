const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const W=require('../payroll-v2/workflow.js'),S=require('../payroll-v2/simple-painter.js'),A=require('../payroll-v2/payslip-archive.js'),R=require('../payroll-v2/retained-payday.js'),M=require('../payroll-v2/cash-summary.js');
let serial=0;const uid=()=>`former-qa-${++serial}`,copy=structuredClone;
function seed(){
 let s=W.emptyWorkspace([{id:'p',name:'Test Painter',position:'Auto painter',type:'contract',rate:0},{id:'d',name:'Test Admin',position:'Admin',type:'daily',rate:600}],undefined,'2026-11-14');
 s=S.save(s,'p',[{unit:'Test retained car',plate:'TEST 100',agreementMode:true,agreedWorkItems:[{description:'Repair',amount:10000}],weekly:7000,retentionStatus:'retained',unitReleasedOn:'2026-10-01'}],500,uid);
 s=A.release(s,S.savedFor(s,'p').id,uid(),'2026-11-21');
 s=S.save(W.selectWeek(s,'2026-11-21'),'p',[],0,uid);
 s.attendance.push({employeeId:'d',date:'2026-11-23',status:'present',lateMinutes:0});
 s.advances.push({id:uid(),employeeId:'d',date:'2026-11-23',amount:100});
 return s;
}
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function context(s,manage=true){return {state:s,ui:{cashWeek:'2026-11-21'},C:W,esc,peso:n=>'PHP '+n,dateText:String,range:p=>p.start+' to '+p.end,initials:n=>n[0],canManageEmployees:manage,button:(text,action,attrs='')=>`<button data-action="${action}" ${attrs}>${text}</button>`}}
const window={SimplePainter:S,PayrollCashSummary:M};vm.runInNewContext(fs.readFileSync(require.resolve('../payroll-v2/board.js'),'utf8'),{window});const B=window.PayrollBoard;

test('resigned/inactive archive changes only employee status, reason and date; financial history stays byte-for-byte',()=>{
 for(const branch of ['Sta. Rosa','Sto. Tomas']){
  const before=seed(),other=seed(),otherBefore=JSON.stringify(other),n=W.archiveEmployee(before,'p','Resigned','2026-11-27');
  assert.equal(n.employees[0].archived,true,branch);assert.equal(n.employees[0].removedOn,'2026-11-27');assert.equal(n.employees[0].removalReason,'Resigned');
  const {employees:oldPeople,...oldRecords}=before,{employees:newPeople,...newRecords}=n;
  assert.deepEqual(newRecords,oldRecords);assert.deepEqual(newPeople[1],oldPeople[1]);assert.equal(oldPeople[0].archived,undefined);
  assert.equal(JSON.stringify(other),otherBefore);assert.deepEqual(W.validateTransition(before,n,'2026-11-29'),[]);
  assert.deepEqual(S.validate(n,before),[]);assert.deepEqual(A.validate(n,before),[]);
  assert.equal(W.activeEmployees(n).some(e=>e.id==='p'),false);
 }
});
test('former employee due retention remains in cash planning exactly once, with no payment creation',()=>{
 const s=W.archiveEmployee(seed(),'p','Resigned','2026-11-27'),before=copy(s),m=M.calculate(s,'2026-11-21'),r=m.rows.find(r=>r.id==='p');
 assert.equal(r.archived,true);assert.equal(r.dueRetained,3000);assert.equal(r.cashToPrepare,3000);assert.equal(m.cashToPrepare,3500);
 assert.match(M.render(context(s)),/Former employee/);assert.deepEqual(s,before);
 const future=M.calculate(s,'2026-12-05').rows.find(r=>r.id==='p');assert.equal(future.dueRetained,3000);assert.equal(future.status,'Retained balance due');assert.deepEqual(future.warnings,[]);
});
test('former daily employee keeps unpaid saved earnings and cash advances; a future empty cutoff creates no salary',()=>{
 const s=W.archiveEmployee(seed(),'d','Resigned','2026-11-23');
 const row=M.calculate(s,'2026-11-21').rows.find(r=>r.id==='d');assert.equal(row.weeklyNet,500);assert.equal(row.cashToPrepare,500);
 assert.equal(M.calculate(s,'2026-12-05').rows.some(r=>r.id==='d'),false);
});
test('recorded retained receipt and original payslips survive archiving; reactivation reuses the same employee',()=>{
 let s=seed(),j=S.jobs(s,'p')[0],basis=S.receiptBasis(s,'p',j.id);
 s=R.receive(s,{employeeId:'p',jobId:j.id,date:'2026-11-26',expectedAmount:basis.amount,expectedReleaseDate:basis.unitReleasedOn,expectedPeriod:R.target(s,'p','2026-11-26').period,acknowledge:true},uid,'2026-11-26T00:00:00Z','2026-11-26');
 const n=W.archiveEmployee(s,'p','Resigned','2026-11-27');assert.deepEqual(n.painterRetentionReceipts,s.painterRetentionReceipts);assert.deepEqual(n.retainedPaydayCopies,s.retainedPaydayCopies);assert.deepEqual(n.releasedPainterSlips,s.releasedPainterSlips);
 const r=M.calculate(n,'2026-11-21').rows.find(r=>r.id==='p');assert.equal(r.receivedRetained,3000);assert.equal(r.dueRetained,0);assert.equal(r.cashToPrepare,0);
 const restored=copy(n);restored.employees[0].archived=false;assert.deepEqual(restored,{...n,employees:[{...n.employees[0],archived:false},n.employees[1]]});assert.equal(restored.employees.filter(e=>e.id==='p').length,1);assert.deepEqual(W.validateTransition(n,restored,'2026-11-29'),[]);
});
test('Former Employees is discoverable for payroll viewers without granting employee management',()=>{
 const s=W.archiveEmployee(seed(),'p','Private reason','2026-11-27');s.employees[0].name='<script>unsafe</script>';
 assert.match(B.home(context(s,false)),/data-action="former-employees"/);
 const read=B.directory(context(s,false),true);assert.match(read,/Former Employees/);assert.match(read,/Payroll & balances/);assert.match(read,/Past payslips/);assert.match(read,/Last working \/ inactive date: 2026-11-27/);
 assert.doesNotMatch(read,/employee-new|employee-edit|employee-remove|employee-restore|Private reason|<script>/);assert.match(read,/&lt;script&gt;/);
 const managed=B.directory(context(s),true);assert.match(managed,/Reactivate employee/);assert.match(managed,/Private reason/);
 assert.match(B.directory(context(seed()),false),/Mark as Resigned \/ Inactive/);
 assert.match(B.formerNotice(context(s),s.employees[0]),/45-day rule/);assert.equal(B.formerNotice(context(s),s.employees[1]),'');
});
test('UI requires explicit confirmation, saved inputs and a non-future Manila date; data keys stay compatible',()=>{
 const app=fs.readFileSync(require.resolve('../payroll-v2/app-v2.js'),'utf8');
 assert.match(app,/title='Mark as Resigned \/ Inactive'/);assert.match(app,/input\('Last working \/ inactive date'/);
 assert.match(app,/f.get\('date'\)>S.manilaDay\(\)/);assert.match(app,/if\(!f.get\('acknowledge'\)\)throw Error\('Confirm that records/);
 assert.match(app,/next=C.archiveEmployee\(state,id,String\(f.get\('reason'\)/);assert.match(app,/if\(!person\|\|person.archived\)throw Error\('Choose an active employee/);
 assert.match(app,/title='Reactivate employee'/);assert.match(app,/former:\(\)=>B.directory\(boardContext\(\),true\)/);assert.match(app,/if\(!f.get\('acknowledge'\)\)throw Error\('Confirm this employee/);assert.doesNotMatch(app,/Delete employee|Removed employees|Restore employee/);
 new vm.Script(app);
});
