const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../purchase-orders-online.js'),'utf8');
const basecoat=require('../purchase-order-basecoat.js');
const unit=(id,branch='a',business='business')=>({id,business_id:business,branch_id:branch,vehicle_name:'Test unit '+id,plate_number:'TEST '+id});
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}};
const tick=()=>new Promise(setImmediate);

function fixture(respond,orderResponse={data:[]}){
  const elements={},events={},windowEvents={},calls=[],alerts=[],timers=new Map(),storage={'bwc-active-business':'business','bwc-active-branch':'a'};
  let timerId=0;
  function element(tag='input'){
    let html='',value='';const node={tagName:tag.toUpperCase(),dataset:{},style:{},attributes:{},children:[],textContent:'',disabled:false,
      get value(){return value},set value(v){value=String(v)},get innerHTML(){return html},set innerHTML(v){html=v;
        if(tag==='select'){const options=Array.from(v.matchAll(/<option value="([^"]*)"([^>]*)>(.*?)<\/option>/g));value=(options.find(x=>/selected/.test(x[2]))||options[0]||['',''])[1];}
      },setAttribute(k,v){this.attributes[k]=v},closest(){return this},insertAdjacentElement(where,e){elements[e.id]=e},appendChild(e){this.children.push(e);if(e.id)elements[e.id]=e},
      querySelector(s){if(!this[s])this[s]=element(s);return this[s]},querySelectorAll(){return []}};return node;
  }
  for(const id of ['poNumber','poDate','poSupplier','poExpected','poPayment','poNotes','poItem','poCategory','poQty','poCost','poMix','poMeasure','poStatus'])elements[id]=element();
  elements.poBasecoatUnit=element('select');elements.poDestination=element('select');elements.poDestination.value='basecoat';elements.poDestination.onchange=()=>{};
  const host=element('div');host.classList={contains:()=>true};elements.purchaseorders=host;
  const document={visibilityState:'visible',getElementById:id=>elements[id]||null,createElement:element,body:element('body'),addEventListener:(n,f)=>events[n]=f};
  const db={from(table){const q={table,filters:{},orders:[]};calls.push(q);const b={select(fields,options){q.fields=fields;q.options=options;return b},eq(k,v){q.filters[k]=v;return b},is(k,v){q.filters[k]=v;return b},order(k){q.orders.push(k);return b},range(a,z){q.range=[a,z];return b},then(resolve,reject){return Promise.resolve().then(()=>table==='inventory_tracker_vehicles'?respond(q):table==='purchase_orders'?orderResponse:{data:[],count:0}).then(resolve,reject)}};return b},rpc:async()=>({data:{version:1,business_id:'business',branch_id:storage['bwc-active-branch'],prices:[]}})};
  const window={getBusinessSupabaseClient:()=>db,BWCPurchaseBasecoat:{...basecoat,mount(){}},addEventListener:(n,f)=>windowEvents[n]=f};
  vm.runInNewContext(source.replace(/\}\)\(\);\s*$/,`window.qa={load,loadTrackerUnits,refreshTrackerUnits,updateTrackerUnitPicker,addLine,captureOrderInputs,restoreOrderInputs,render,resetForm,
    get units(){return trackerUnits},get state(){return trackerUnitsState},get lines(){return lines},
    ready(){db=window.getBusinessSupabaseClient();businessId=localStorage.getItem('bwc-active-business');online=true;renderedScope=formScope()},editLine(){editingLine=0}};})();`),
    {window,document,localStorage:{getItem:k=>storage[k]||null},console,alert:m=>alerts.push(m),
      setTimeout(fn,ms){const id=++timerId;timers.set(id,{fn,ms});return id},clearTimeout(id){timers.delete(id)}});
  window.qa.ready();
  return {api:window.qa,elements,events,windowEvents,calls,alerts,timers,storage,document,
    message:()=>elements.poUnitStatus?.querySelector('span').textContent,
    units:()=>Array.from(window.qa.units,u=>u.id),load:()=>window.qa.refreshTrackerUnits()};
}

test('active units load all pages, with explicit business/branch and release filters',async()=>{
  const rows=Array.from({length:501},(_,i)=>unit(String(i))),f=fixture(q=>({count:rows.length,data:rows.slice(q.range[0],q.range[1]+1)}));
  await f.load();assert.equal(f.units().length,501);assert.equal(f.api.state,'ready');
  assert.deepEqual(f.calls.map(q=>q.range),[[0,499],[500,999]]);
  for(const q of f.calls){assert.equal(q.table,'inventory_tracker_vehicles');assert.deepEqual(q.filters,{business_id:'business',branch_id:'a',released_at:null});}
});

test('a delayed old same-branch response cannot replace a newer unit list',async()=>{
  const old=deferred(),fresh=deferred();let count=0;const f=fixture(()=>++count===1?old.promise:fresh.promise);
  const a=f.load();await tick();const b=f.load();await tick();fresh.resolve({count:2,data:[unit('old'),unit('new')]});await b;
  old.resolve({count:1,data:[unit('old')]});await a;assert.deepEqual(f.units(),['old','new']);assert.equal(f.api.state,'ready');
});

test('an old success cannot hide a newer failure; an old failure cannot clear a newer success',async()=>{
  for(const oldFails of [false,true]){
    const old=deferred(),fresh=deferred();let count=0;const f=fixture(()=>++count===1?old.promise:fresh.promise);
    const a=f.load();await tick();const b=f.load();await tick();fresh.resolve(oldFails?{count:1,data:[unit('new')]}:{error:{message:'unavailable'}});await b;
    if(oldFails)old.reject(Error('old network error'));else old.resolve({count:1,data:[unit('old')]});await a;
    assert.equal(f.api.state,oldFails?'ready':'error');assert.deepEqual(f.units(),oldFails?['new']:[]);
  }
});

test('rapid branch changes, including returning to the same branch, reject earlier results',async()=>{
  const old=deferred();let count=0;const f=fixture(q=>++count===1?old.promise:{count:1,data:[unit('new-'+q.filters.branch_id,q.filters.branch_id)]});
  const a=f.load();await tick();f.storage['bwc-active-branch']='b';await f.load();assert.deepEqual(f.units(),['new-b']);
  f.storage['bwc-active-branch']='a';await f.load();old.resolve({count:1,data:[unit('stale-a')]});await a;assert.deepEqual(f.units(),['new-a']);
});

test('incomplete, duplicate, wrong-scope and failed unit responses are explicit, not partial lists',async()=>{
  const bad=[{error:{message:'no access'}},{count:2,data:[]},{count:-1,data:[]},{count:1,data:null},{data:[]},
    {count:1,data:[unit('1','b')]},{count:1,data:[unit('1','a','other')]},{count:2,data:[unit('1'),unit('1')]},{count:1,data:[null]}];
  for(const result of bad){const f=fixture(()=>result);await f.load();assert.equal(f.api.state,'error');assert.deepEqual(f.units(),[]);assert.equal(f.elements.poBasecoatUnit.disabled,true);assert.match(f.message(),/could not be verified/);f.api.addLine();assert.match(f.alerts[0],/not verified/);assert.equal(f.api.lines.length,0);}
  const f=fixture(()=>{throw Error('network')});await f.load();assert.equal(f.api.state,'error');
});

test('changing counts during pagination never publish a partial list',async()=>{
  const f=fixture(q=>q.range[0]===0?{count:2,data:[unit('1')]}:{count:3,data:[unit('2'),unit('3')]});
  await f.load();assert.equal(f.api.state,'error');assert.deepEqual(f.units(),[]);
});

test('timed-out load is retryable and its late result does not restore stale units',async()=>{
  const wait=deferred();let first=true;const f=fixture(()=>first?wait.promise:{count:1,data:[unit('new')]});
  const a=f.load();await tick();Array.from(f.timers.values()).find(t=>t.ms===15000).fn();await a;assert.equal(f.api.state,'error');
  first=false;await f.elements.poUnitStatus.querySelector('button').onclick();assert.deepEqual(f.units(),['new']);
  wait.resolve({count:1,data:[unit('old')]});await tick();assert.deepEqual(f.units(),['new']);
});

test('invoice-save events (including another tab) refresh only units and preserve every typed field',async()=>{
  let rows=[unit('1')];const f=fixture(()=>({count:rows.length,data:rows}));await f.load();f.elements.poBasecoatUnit.value='1';
  for(const id of ['poSupplier','poItem','poQty','poCost','poMix','poMeasure','poCategory'])f.elements[id].value='Unsaved '+id;
  const before=Object.fromEntries(Object.entries(f.elements).filter(([id])=>id!=='poUnitStatus').map(([id,el])=>[id,el.value]));
  rows=[...rows,unit('2')];await f.events['bwc:invoice-saved']({detail:{remote:true}});
  assert.deepEqual(f.units(),['1','2']);for(const [id,value] of Object.entries(before))assert.equal(f.elements[id].value,value,id);
  assert.ok(f.calls.every(q=>q.table==='inventory_tracker_vehicles'));assert.equal(f.elements.purchaseorders.innerHTML,'');
});

test('returning to a visible PO tab refreshes units, hidden pages do not',async()=>{
  const f=fixture(()=>({count:0,data:[]}));await f.windowEvents.focus();await f.windowEvents.online();await f.events.visibilitychange();assert.equal(f.calls.length,3);
  f.document.visibilityState='hidden';await f.windowEvents.focus();await f.events.visibilitychange();assert.equal(f.calls.length,3);
});

test('selected unit survives a failed refresh and retry without silently selecting a different unit',async()=>{
  let result={count:1,data:[unit('1')]};const f=fixture(()=>result);await f.load();f.elements.poBasecoatUnit.value='1';
  result={error:{message:'offline'}};await f.load();assert.equal(f.elements.poBasecoatUnit.value,'1');assert.equal(f.elements.poBasecoatUnit.disabled,true);
  result={count:1,data:[unit('1')]};await f.load();assert.equal(f.elements.poBasecoatUnit.value,'1');assert.equal(f.elements.poBasecoatUnit.disabled,false);
  result={count:1,data:[unit('2')]};await f.load();assert.equal(f.elements.poBasecoatUnit.value,'1');assert.match(f.message(),/no longer active/);assert.match(f.elements.poBasecoatUnit.innerHTML,/selected disabled/);
});

test('empty active list has useful guidance; unit errors survive a whole PO render',async()=>{
  let fail=false;const f=fixture(()=>fail?{error:{message:'offline'}}:{count:0,data:[]});await f.load();assert.match(f.message(),/No active/);
  fail=true;await f.load();f.api.render();assert.match(f.message(),/could not be verified/);assert.equal(f.elements.poBasecoatUnit.disabled,true);
});

test('manual PO refresh captures current header, pending item and material identity, but never another branch',async()=>{
  const f=fixture(()=>({count:1,data:[unit('1')]}));await f.load();f.elements.poForm={};
  f.elements.poBasecoatUnit.value='1';f.elements.poCost.value='510';f.elements.poQty.value='180';f.elements.poSupplier.value='Typed supplier';f.elements.poItem.dataset.materialId='material';
  const inputs=f.api.captureOrderInputs();f.elements.poCost.value='0';f.elements.poQty.value='1';f.elements.poItem.dataset={};f.api.editLine();f.api.restoreOrderInputs(inputs);
  assert.equal(f.elements.poCost.value,'510');assert.equal(f.elements.poQty.value,'180');assert.equal(f.elements.poItem.dataset.materialId,'material');assert.equal(f.elements.purchaseorders.querySelector('[data-po-add-line]').textContent,'Update item');
  f.storage['bwc-active-branch']='b';assert.equal(f.api.captureOrderInputs(),null);
});

test('successful save/cancel resets cannot resurrect the previous order during the following load',()=>{
  const f=fixture(()=>({count:0,data:[]}));f.elements.poForm={};f.elements.poSupplier.value='Already saved supplier';
  assert.ok(f.api.captureOrderInputs());f.api.resetForm();assert.equal(f.api.captureOrderInputs(),null);
});

test('order refresh failure preserves same-branch inputs but never leaves another branch form usable',async()=>{
  const f=fixture(()=>({count:0,data:[]}),{error:{message:'offline'}});f.elements.poForm={};f.elements.poSupplier.value='Branch A only';
  await f.api.load();assert.match(f.elements.poStatus.textContent,/inputs are kept/);assert.equal(f.elements.purchaseorders.innerHTML,'');
  f.storage['bwc-active-branch']='b';await f.api.load();assert.match(f.elements.purchaseorders.innerHTML,/Purchase Orders could not load/);assert.doesNotMatch(f.elements.purchaseorders.innerHTML,/Branch A only/);
});
