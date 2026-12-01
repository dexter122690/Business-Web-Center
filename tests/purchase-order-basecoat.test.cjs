const {test}=require('node:test'),assert=require('node:assert/strict');
const po=require('../purchase-order-basecoat.js'),cost=require('../inventory-costing.js');

test('basecoat defaults to Cost of Sales but preserves an explicitly chosen category',()=>{
 const units=[{id:'x',vehicle_name:'TEST',plate_number:'DEMO'}],v={vehicle_id:'x',quantity:1,measure:'L',cost:100};
 assert.equal(po.makeLine(v,units).category,'Cost of Sales');
 assert.equal(po.makeLine({...v,category:'Supplies Expense'},units).category,'Supplies Expense');
});
const units=[{id:'rosa-unit',vehicle_name:'Test Vios',plate_number:'TEST 001'},{id:'tomas-unit',vehicle_name:'Test City',plate_number:'TEST 002'}];
test('basecoat liters and milliliters are precise, positive and bounded',()=>{
 assert.equal(po.volume('0.125','L'),125);assert.equal(po.volume('1000','mL'),1000);
 for(const [q,u] of [[0,'L'],[-1,'L'],['no','L'],['Infinity','mL'],[0.1,'mL'],[0.0001,'L'],[1000000,'L']])assert.throws(()=>po.volume(q,u));
});
test('basecoat purchase is one batch with TOTAL cost, not cost times liters',()=>{
 const l=po.makeLine({vehicle_id:'rosa-unit',quantity:2,measure:'L',cost:3000,mix:'White'},units);
 assert.equal(l.quantity,1);assert.equal(l.basecoat_ml,2000);assert.equal(l.unit_cost,3000);assert.equal(l.vehicle_id,'rosa-unit');assert.equal(l.destination_kind,'basecoat');assert.match(l.description,/2000 mL/);
});
test('active unit choice must be from the supplied branch list',()=>{
 assert.throws(()=>po.makeLine({vehicle_id:'other-branch',quantity:1,measure:'L',cost:100},units),/active/);
 for(const u of units)assert.equal(po.makeLine({vehicle_id:u.id,quantity:500,measure:'mL',cost:100},[u]).vehicle_id,u.id);
});
test('money is finite, explicit and has at most cents',()=>{
 assert.equal(po.amount('123.45'),123.45);assert.equal(po.amount('0'),0);
 for(const n of [null,'',-1,'NaN','Infinity','1.001',1000000000])assert.throws(()=>po.amount(n));
});
test('receipt text escapes identity and does not show stock conversion for basecoat',()=>{
 const text=po.receiptRow({basecoat_ml:500,unit_cost:700,mix_reference:'<script>x</script>',vehicle_id:'rosa-unit'},0,units);
 assert.match(text,/data-po-basecoat-unit/);assert.match(text,/&lt;script&gt;/);assert.doesNotMatch(text,/<script>|data-po-material|data-po-stock-qty/);
 assert.match(text,/No General Inventory addition/);
});
test('production shell loads all three integration helpers before their consumers',()=>{
 const fs=require('fs'),html=fs.readFileSync(require('path').join(__dirname,'../index.html'),'utf8');
 for(const name of ['inventory-po-basecoat','invoice-tracker-link'])assert.match(html,new RegExp(name+'\\.js\\?v=20261130-connected'));
 assert.ok(html.indexOf('purchase-order-basecoat.js')<html.indexOf('purchase-orders-online.js'));
});
test('unit material totals include consumed batch cost once, not purchased unused paint',()=>{
 const batch={id:'b',business_id:'biz',branch_id:'branch',vehicle_id:'unit',volume_ml:1000,purchase_cost:1800,used_ml:250,used_cost:450,po_number:'QA',receipt_number:'QA-OR'};
 const raw={version:1,simple_pricing_version:1,business_id:'biz',branch_id:'branch',vehicle:{id:'unit'},can_edit:true,materials:[],history:[],basecoat_batches:[batch]};
 const r=cost.model(raw);assert.equal(r.total,450);assert.equal(r.poBasecoatTotal,450);assert.match(cost.basecoatHTML(r,false),/Remaining 750 mL/);assert.match(cost.basecoatHTML(r,false),/Record basecoat used/);assert.doesNotMatch(cost.basecoatHTML(r,true),/data-po-basecoat-use/);
 assert.equal(cost.model({...raw,basecoat_batches:[{...batch,used_ml:0,used_cost:0}]}).total,0);
 assert.throws(()=>cost.model({...raw,basecoat_batches:[batch,batch]}));assert.throws(()=>cost.model({...raw,basecoat_batches:[{...batch,branch_id:'other'}]}));
});
