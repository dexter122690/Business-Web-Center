const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.resolve(__dirname,'..');
const source=fs.readFileSync(path.join(root,'purchase-orders-online.js'),'utf8');
const material=(id,name,branch='a',business='business')=>({id,item_name:name,branch_id:branch,business_id:business});

function fixture(respond,referenceRows=[]){
  const elements={},events={},calls=[],alerts=[],storage={'bwc-active-business':'business','bwc-active-branch':'a'};
  function element(tag='input'){
    let html='';return {tagName:tag.toUpperCase(),value:'',children:[],attributes:{},dataset:{},textContent:'',
      get innerHTML(){return html},set innerHTML(v){html=v;this.children=[]},
      setAttribute(k,v){this.attributes[k]=v},appendChild(e){this.children.push(e);if(e.id)elements[e.id]=e},
      insertAdjacentElement(where,e){elements[e.id]=e}};
  }
  for(const id of ['poItem','poCategory','poQty','poCost','poSupplier','poNumber','poDate','poExpected','poPayment','poNotes','poStatus'])elements[id]=element();
  elements.poQty.value='1';elements.poCost.value='45';elements.poCategory.value='Other';
  const db={auth:{getSession:async()=>({data:{session:{user:{id:'user'}}}})},rpc:async()=>{const prices=typeof referenceRows==='function'?referenceRows():referenceRows;return Array.isArray(prices)?{data:{version:1,business_id:storage['bwc-active-business'],branch_id:storage['bwc-active-branch'],prices,history:[]}}:prices},from(table){
    const request={table,filters:{},orders:[]};calls.push(request);
    const builder={select(fields,options){request.fields=fields;request.options=options;return builder},eq(k,v){request.filters[k]=v;return builder},is(k,v){request.filters[k]=v;return builder},order(k){request.orders.push(k);return builder},range(a,b){request.range=[a,b];return builder},then(resolve,reject){return Promise.resolve().then(()=>table==='inventory_tracker_vehicles'?{data:[],count:0}:respond(request)).then(resolve,reject)}};
    return builder;
  }};
  const window={BUSINESS_WEB_CENTER_SUPABASE:{url:'fictional',publishableKey:'fictional'},supabase:{},getBusinessSupabaseClient:()=>db};
  const document={getElementById:id=>elements[id]||null,createElement:element,body:element('body'),addEventListener:(name,fn)=>events[name]=fn};
  vm.runInNewContext(source.replace(/\}\)\(\);\s*$/,`window.qa={load,loadMaterials,setupMaterialPicker,addLine,start,get lines(){return lines},get orders(){return orders},ready(){db=window.getBusinessSupabaseClient();businessId=localStorage.getItem('bwc-active-business');online=true}};})();`),{window,document,localStorage:{getItem:k=>storage[k]||null},setTimeout(){},clearTimeout(){},alert:m=>alerts.push(m),console});
  window.qa.ready();
  return {api:window.qa,elements,events,calls,alerts,storage,options:()=>elements.poMaterialOptions?.children.map(o=>o.dataset.materialName||o.value)||[]};
}
function responses(rows){return q=>q.table==='purchase_orders'?{data:[]}:{data:rows.filter(r=>r.branch_id===q.filters.branch_id&&r.business_id===q.filters.business_id).slice(q.range[0],q.range[1]+1),count:rows.filter(r=>r.branch_id===q.filters.branch_id&&r.business_id===q.filters.business_id).length}}

test('PO suggestions use the current branch tracker names, including zero-stock items, in tracker order',async()=>{
  const rows=[material('1','Masking tape'),material('2','Liha 1000'),material('3','Liha 220'),material('4','Liha 120'),material('5','Other branch material','b')];
  const f=fixture(responses(rows));await f.api.load();
  assert.deepEqual(f.options(),['Liha 120','Liha 220','Liha 1000','Masking tape']);
  const request=f.calls.find(q=>q.table==='inventory_tracker_materials');
  assert.deepEqual(request.filters,{business_id:'business',branch_id:'a'});
  assert.deepEqual(request.orders,['item_name','id']);
  assert.equal(f.calls.some(q=>q.table==='inventory_sku_catalog'),false);
  assert.equal(f.elements.poItem.tagName,'INPUT');assert.equal(f.elements.poItem.attributes.list,'poMaterialOptions');
  assert.equal(f.elements.poCost.value,'45');assert.equal(f.elements.poCategory.value,'Other');
});

test('both a tracker material and any custom item remain addable without changing prices or stock',async()=>{
  const f=fixture(responses([material('1','Liha 120')]));await f.api.load();
  for(const name of ['Liha 120','Custom supplier item - large','PTN-OLD-001']){f.elements.poItem.value=name;f.api.addLine()}
  assert.deepEqual(JSON.parse(JSON.stringify(f.api.lines)),['Liha 120','Custom supplier item - large','PTN-OLD-001'].map(description=>({description,quantity:1,unit_cost:45,category:'Other',destination_kind:'general'})));
  assert.equal(f.alerts.length,0);assert.ok(f.calls.every(q=>['purchase_orders','inventory_tracker_materials','inventory_tracker_vehicles'].includes(q.table)));
});

test('suggestions use option values safely, without interpreting material names as HTML',async()=>{
  const name='Custom <img src=x onerror=alert(1)> & "material"';const f=fixture(responses([material('1',name)]));await f.api.loadMaterials();
  assert.deepEqual(f.options(),[name]);assert.equal(f.elements.poMaterialOptions.children[0].innerHTML,'');
});

test('material suggestions paginate beyond the default database response limit',async()=>{
  const f=fixture(responses(Array.from({length:1205},(_,i)=>material(String(i),'Material '+i))));await f.api.loadMaterials();
  assert.equal(f.options().length,1205);assert.deepEqual(f.calls.map(q=>q.range),[[0,499],[500,999],[1000,1499]]);
});

test('an incomplete, wrong-scope or failed list clears suggestions but still permits custom entry',async()=>{
  for(const result of [{error:{message:'offline'}},{count:2,data:[]},{count:1,data:[material('1','Wrong branch','b')]},{count:1,data:[material('1','Wrong business','a','other')]}]){
    let fail=false;const good=responses([material('1','Old suggestion')]);const f=fixture(q=>fail?result:good(q));await f.api.loadMaterials();assert.equal(f.options().length,1);fail=true;await f.api.loadMaterials();
    assert.equal(f.options().length,0);assert.match(f.elements.poMaterialHint.textContent,/could not load/);
    f.elements.poItem.value='Still typeable';f.api.addLine();assert.equal(f.api.lines[0].description,'Still typeable');
  }
});

test('tracker refresh updates suggestions without overwriting a typed item or supplier price',async()=>{
  let rows=[material('1','Liha 120')];const f=fixture(q=>responses(rows)(q));await f.api.loadMaterials();
  f.elements.poItem.value='Unsaved custom item';f.elements.poCost.value='19.75';rows.push(material('2','New tracker material'));
  f.events['bwc:inventory-cost-changed']({detail:{business:'business',branch:'a'}});await new Promise(setImmediate);
  assert.deepEqual(f.options(),['Liha 120','New tracker material']);assert.equal(f.elements.poItem.value,'Unsaved custom item');assert.equal(f.elements.poCost.value,'19.75');
});

test('late previous-branch responses cannot restore its material list or orders',async()=>{
  let release;const pending=new Promise(resolve=>release=resolve);
  const f=fixture(q=>q.filters.branch_id==='a'?pending:q.table==='purchase_orders'?{data:[]}:{count:1,data:[material('b1','Branch B material','b')]});
  const old=f.api.load();await new Promise(setImmediate);f.storage['bwc-active-branch']='b';f.events['bwc:branch-ready']();
  assert.deepEqual(f.options(),[]);await new Promise(setImmediate);assert.deepEqual(f.options(),['Branch B material']);
  release({count:1,data:[material('a1','Stale branch A material')]});await old;
  assert.deepEqual(f.options(),['Branch B material']);assert.equal(f.api.orders.length,0);
});

test('empty tracker stays free-text and does not fall back to the old SKU list',async()=>{
  const f=fixture(responses([]));await f.api.loadMaterials();assert.deepEqual(f.options(),[]);assert.match(f.elements.poMaterialHint.textContent,/Type any item/);
  assert.doesNotMatch(source,/inventory_sku_catalog|poSkuOptions|PTN-THIN|setupSkuPicker/);
});

test('the PO update is versioned and cached with the app shell',()=>{
  const index=fs.readFileSync(path.join(root,'index.html'),'utf8'),sw=fs.readFileSync(path.join(root,'sw.js'),'utf8');
  const asset=index.match(/purchase-orders-online\.js\?v=[^"']+/)[0];assert.ok(sw.includes(asset));
});

const price=(id,value=12,extra={})=>({material_id:id,business_id:'business',branch_id:'a',price:value,price_unit:'1PC',revision:'revision-'+id,...extra});
test('PO options show saved price and package, and selection fills editable cost without polluting item identity',async()=>{
 const f=fixture(responses([material('1','Liha 120')]),[price('1')]);await f.api.loadMaterials();
 assert.equal(f.elements.poMaterialOptions.children[0].value,'Liha 120 — ₱12.00 / 1PC');
 f.elements.poItem.value=f.elements.poMaterialOptions.children[0].value;f.elements.poItem.oninput();assert.equal(f.elements.poCost.value,'12.00');
 f.elements.poCost.value='15';f.elements.poItem.onchange();assert.equal(f.elements.poCost.value,'15');
 f.api.addLine();assert.equal(f.api.lines[0].description,'Liha 120');assert.equal(f.api.lines[0].unit_cost,15);
});
test('price refresh preserves a selected material and manual supplier quote, while later choices use the new price',async()=>{
 let prices=[price('1')];const f=fixture(responses([material('1','Liha 120')]),()=>prices);await f.api.loadMaterials();
 f.elements.poItem.value=f.elements.poMaterialOptions.children[0].value;f.elements.poItem.oninput();f.elements.poCost.value='15';prices=[price('1',18)];await f.api.loadMaterials();
 f.api.addLine();assert.equal(f.api.lines[0].description,'Liha 120');assert.equal(f.api.lines[0].unit_cost,15);
 f.elements.poItem.value=f.elements.poMaterialOptions.children[0].value;f.elements.poItem.oninput();assert.equal(f.elements.poCost.value,'18.00');
});
test('missing and unavailable prices are explicit, zero is a valid saved price, decimals are labeled',async()=>{
 for(const [prices,label,cost] of [[[],'Price not set','45'],[[price('1',0)],'₱0.00 / 1PC','0.00'],[[price('1',12.3456)],'₱12.3456 / 1PC','12.35'],[{error:{message:'No access'}},'Price unavailable','45']]){
  const f=fixture(responses([material('1','Liha 120')]),prices);await f.api.loadMaterials();assert.ok(f.elements.poMaterialOptions.children[0].value.endsWith(label));f.elements.poItem.value=f.elements.poMaterialOptions.children[0].value;f.elements.poItem.oninput();assert.equal(f.elements.poCost.value,cost);
 }
});
test('wrong-branch or malformed reference prices fail closed without removing the material catalogue',async()=>{
 for(const prices of [[price('1',12,{branch_id:'b'})],[price('1',-1)],[price('1',null)],[price('1',12,{price_unit:''})],[price('1'),price('1')],[price('foreign')]]){
  const f=fixture(responses([material('1','Liha 120')]),prices);await f.api.loadMaterials();assert.deepEqual(f.options(),['Liha 120']);assert.match(f.elements.poMaterialOptions.children[0].value,/Price unavailable/);assert.equal(f.elements.poCost.value,'45');
 }
});
