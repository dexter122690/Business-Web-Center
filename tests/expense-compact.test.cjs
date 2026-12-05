const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const cash=require('../cash-movement-history.js');
const read=name=>fs.readFileSync(path.join(__dirname,'..',name),'utf8');
test('monthly cash query uses exact boundaries, including leap years and December',()=>{
 assert.deepEqual(cash.monthRange(2026,11),{from:'2026-12-01',to:'2026-12-31',label:'December 2026'});
 assert.equal(cash.monthRange(2028,1).to,'2028-02-29');assert.equal(cash.monthRange(2100,1).to,'2100-02-28');
 assert.equal(cash.monthRange(2026,3).to,'2026-04-30');assert.equal(cash.monthRange(2027,0).from,'2027-01-01');
 for(const [y,m] of [[0,1],[72026,10],[2026,12],[2026,-1],[2026,1.5],[NaN,1]])assert.throws(()=>cash.monthRange(y,m),/valid month/);
});
test('default month follows Philippine date at year rollover, not machine timezone',()=>{
 assert.deepEqual(cash.currentPeriod(new Date('2026-12-31T15:59:00Z')),{year:2026,month:11});
 assert.deepEqual(cash.currentPeriod(new Date('2026-12-31T16:00:00Z')),{year:2027,month:0});
});
test('green/red lists preserve chronological order and never change amounts or rows',()=>{
 const rows=[{id:'a',amount:50},{id:'b',amount:-12},{id:'c',amount:0},{id:'d',amount:30}],before=JSON.stringify(rows);
 assert.deepEqual(cash.directionRows(rows,'in').map(r=>r.id),['a','d']);assert.deepEqual(cash.directionRows(rows,'out').map(r=>r.id),['b']);assert.equal(JSON.stringify(rows),before);
});
test('compact entries escape all saved text and retain authorized correction action',()=>{
 const row={id:'x" onmouseover="bad',date:'2026-12-05',amount:-100,balance:500,description:'<script>bad</script>',reference:'<img>',status:'Replaced',correction_reason:'<b>reason</b>',can_correct:true};
 const html=cash.movementHtml(row);assert.doesNotMatch(html,/<script>|<img>|<b>reason/);assert.match(html,/&lt;script&gt;/);assert.match(html,/PHP 100.00/);assert.match(html,/Running balance: PHP 500.00/);assert.match(html,/Reverse \/ Correct/);assert.match(html,/Replaced/);
 assert.doesNotMatch(cash.movementHtml({...row,can_correct:false}),/data-history-correct/);
});
test('monthly view starts compact and private bank choices remain permission checked',()=>{
 const source=read('cash-movement-history.js');assert.match(source,/limits=\{in:8,out:8\}/);assert.match(source,/kind==='petty'/);assert.match(source,/p_from:period.from,p_to:period.to/);assert.doesNotMatch(source,/p_from:.*\|\|null/);
 assert.match(source,/<details id="cashHistoryDetails" class="expense-fold">/);assert.doesNotMatch(source,/<details id="cashHistoryDetails"[^>]* open/);
 assert.match(source,/Current balance · all dates/);assert.match(source,/a\?\.balance/);assert.match(source,/report.cash_in/);
 assert.equal(cash.visibleAccounts({bank_visible:false,accounts:[{kind:'bank'},{kind:'petty'}]}).length,1);
});
test('layout layer moves existing nodes, starts collapsed, and cannot mutate financial data',()=>{
 const source=read('expense-compact.js');assert.match(source,/root.prepend\(tools\)/);assert.match(source,/opened=false,shown=10/);assert.match(source,/body.append\(tableCard\)/);assert.match(source,/row.hidden/);assert.match(source,/shown\+=10/);
 assert.doesNotMatch(source,/\.rpc\(|\bdb\.from\(|fetch\(|localStorage\.setItem|root\.innerHTML|table\.innerHTML/);
 assert.match(source,/bwc:branch-ready/);assert.match(source,/expenseOnlineEditor/);
});
test('new presentation assets are versioned and included in offline cache',()=>{
 const html=read('index.html'),sw=read('sw.js'),css=read('expense-compact.css');
 for(const file of ['expense-compact.js','expense-compact.css','cash-movement-history.js']){assert.ok(html.includes(file+'?v=20261205-compact'));assert.ok(sw.includes(file+'?v=20261205-compact'));}
 assert.match(sw,/bwc-invoice-offline-v\d+-/);assert.match(css,/cash-list-out/);assert.match(css,/#166534/);assert.match(css,/#ad321f/);assert.match(css,/max-height:380px/);
});
