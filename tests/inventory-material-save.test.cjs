const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const api=require('../inventory-costing.js'),{setup,ids}=require('./helpers/inventory-cost-db.cjs');
const sql=fs.readFileSync(path.join(__dirname,'../supabase/105_inventory_material_price_stock.sql'),'utf8');
test('Manage Stock payload saves one material identity, count and price with both conflict checks',()=>{
 const report={rows:[{id:'m',material:{updated_at:'time'}}],referencePrices:{m:{revision:'ref'}},referenceError:''},v={material_id:'m',quantity:'10',price:'12',unit:'1PC',note:'Verified supplier'};
 const p=api.payloadFrom({action:'stock',report},v);assert.equal(p.expected_updated_at,'time');assert.equal(p.expected_reference_revision,'ref');assert.equal(p.quantity,10);assert.equal(p.price,12);
 const c=api.payloadFrom({action:'create',report},{...v,name:'New material'});assert.equal(c.name,'New material');assert.equal(c.material_id,undefined);assert.equal(c.expected_reference_revision,null);
 for(const extra of [{price:''},{price:-1},{price:12.00001},{quantity:-1},{quantity:0.001},{unit:''},{name:' '.repeat(4)}])assert.throws(()=>api.payloadFrom({action:'create',report},{...v,name:'Valid material',...extra}));
 assert.throws(()=>api.payloadFrom({action:'stock',report:{...report,referenceError:'Could not verify prices'}},v),/verify/);
});
test('atomic material + price + stock PostgreSQL suite',{skip:!process.env.BWC_PGLITE_PATH},async t=>{
 const f=await setup(),{db}=f;
 const read=n=>fs.readFileSync(path.join(__dirname,'../supabase',n),'utf8');
 const scalar=async(s,p=[])=>Object.values((await db.query(s,p)).rows[0])[0];
 const save=(payload,key=crypto.randomUUID(),branch=ids.branch)=>scalar('select inventory_tracker_material_save($1,$2,$3,$4::jsonb)',[ids.business,branch,key,JSON.stringify(payload)]);
 const row=async(id=ids.material)=>scalar('select to_jsonb(m) from inventory_tracker_materials m where id=$1',[id]);
 const ref=async(id=ids.material)=>scalar('select coalesce((select to_jsonb(p) from inventory_tracker_reference_prices p where material_id=$1),null)',[id]);
 const stock=async(extra={})=>({action:'stock',material_id:ids.material,quantity:10,price:12,unit:'1PC',note:'Fictional verified count and price',expected_updated_at:(await row()).updated_at,expected_reference_revision:(await ref())?.revision||null,...extra});
 const fresh={action:'create',name:'QA tape',quantity:5,price:25,unit:'1 roll',note:'Fictional material'};
 try{
  await db.exec(read('074_inventory_reference_prices.sql'));await db.exec(read('091_inventory_simple_prices.sql'));
  const before=await f.snapshot();await db.exec(sql);await db.exec(sql);
  await t.test('install and reinstall do not change any original stock or usage',async()=>assert.deepEqual(await f.snapshot(),before));
  await t.test('creates stock and price together; retry creates neither twice',async()=>{const key=crypto.randomUUID(),r=await save(fresh,key);assert.equal((await row(r.material_id)).quantity,5);assert.equal((await ref(r.material_id)).price,25);assert.equal((await save(fresh,key)).duplicate,true);assert.equal(Number(await scalar("select count(*) from inventory_tracker_materials where item_name='QA tape'")),1);await assert.rejects(save({...fresh,price:26},key),/different operation/)});
  await t.test('duplicate normalized names cannot create a second stock pool',async()=>assert.rejects(save({...fresh,name:' qa TAPE '}),/already exists/));
  await t.test('invalid price or unit rolls back new material creation',async()=>{for(const change of [{price:-1},{price:0.12345},{unit:''},{quantity:-1}])await assert.rejects(save({...fresh,name:'Bad material',...change}));assert.equal(Number(await scalar("select count(*) from inventory_tracker_materials where item_name='Bad material'")),0)});
  await t.test('same count may set a missing price; price-only update does not touch stock',async()=>{const b=await row();await save(await stock());assert.deepEqual(await row(),b);assert.equal((await ref()).price,12)});
  await t.test('usage deducts correct count and preserves original saved cost after future price edits',async()=>{
   const m=await row(),p=await ref();await scalar('select inventory_tracker_simple_action($1,$2,$3,$4::jsonb)',[ids.business,ids.branch,crypto.randomUUID(),JSON.stringify({action:'use',material_id:ids.material,vehicle_id:ids.unit,quantity:2,note:'Fictional unit usage',expected_updated_at:m.updated_at,expected_reference_revision:p.revision})]);
   const old=await f.snapshot();assert.equal((await row()).quantity,8);assert.equal(old.materials.find(m=>m.id===ids.material).new_cost,24);
   await save(await stock({quantity:8,price:15}));assert.equal((await ref()).price,15);assert.deepEqual((await f.snapshot()).history,old.history);
  });
  await t.test('stale stock or price rejects both writes atomically',async()=>{const stale=await stock({quantity:20,price:20});await save(await stock({quantity:9,price:16}));const b=await row(),p=await ref();await assert.rejects(save(stale),/Stock changed/);assert.deepEqual(await row(),b);assert.deepEqual(await ref(),p);await assert.rejects(save({...await stock({quantity:30,price:30}),expected_reference_revision:crypto.randomUUID()}),/price changed/);assert.deepEqual(await row(),b);assert.deepEqual(await ref(),p)});
  await t.test('stock-only count change does not rewrite saved price history',async()=>{const p=await ref(),n=await scalar('select count(*) from inventory_tracker_reference_price_events');await save(await stock({quantity:12,price:16}));assert.deepEqual(await ref(),p);assert.equal(await scalar('select count(*) from inventory_tracker_reference_price_events'),n)});
  await t.test('branch isolation and same material name in both branches',async()=>{await assert.rejects(save(await stock(),crypto.randomUUID(),ids.other),/unavailable/);const r=await save(fresh,crypto.randomUUID(),ids.other);assert.equal((await row(r.material_id)).branch_id,ids.other);assert.equal((await ref(r.material_id)).branch_id,ids.other)});
  await t.test('read-only staff cannot save and anon has no execution grant',async()=>{await db.query("select set_config('test.user',$1,false)",[ids.staff]);await assert.rejects(save({...fresh,name:'Forbidden'}),/edit access/);await db.query("select set_config('test.user',$1,false)",[ids.user]);await db.exec('set role anon');await assert.rejects(save({...fresh,name:'Forbidden'}),/permission denied/);await db.exec('reset role')});
  await t.test('authenticated owner can use the atomic function without direct price writes',async()=>{await db.exec('set role authenticated');try{const r=await save({...fresh,name:'Owner sample',quantity:0,price:0});assert.equal(r.ok,true)}finally{await db.exec('reset role')}});
 }finally{await db.close()}
});
