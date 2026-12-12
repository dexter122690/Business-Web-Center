const {test}=require('node:test');
const assert=require('node:assert/strict');
const {create}=require('../washover/pixel.js');
const receipt={eventId:'washover-lead-10000000-0000-4000-8000-000000000010',status:'pending-staff-review',analyticsAllowed:true,branch:'santa-rosa',package:'full'};
function fixture(){
 const scripts=[],store=new Map(),events=[];
 const w={location:{hostname:'www.business-web-center.com',pathname:'/washover/'},document:{cookie:'',documentElement:{dataset:{}},createElement:()=>({}),head:{appendChild:s=>scripts.push(s)}},sessionStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)}};
 // Models the current Meta SDK: a queued revoke locks the queue drain.
 // Only a consent command called through the initialized SDK releases it.
 function load(){
  const q=w.fbq;let locked=false,initialized=false;
  function drain(){while(q.queue.length&&!locked)q.callMethod(...q.queue.shift());}
  q.callMethod=function(...args){
   if(args[0]==='consent'){locked=args[1]==='revoke';if(!locked)drain();return;}
   if(locked){q.queue.push(args);return;}
   if(args[0]==='init')initialized=true;
   if(args[0]==='trackSingle'){assert.ok(initialized);events.push(args);}
  };
  drain();scripts[0].onload();
 }
 return {w,scripts,store,events,load,p:create(w)};
}
test('late-loading SDK releases consent lock and sends PageView exactly once',()=>{
 const f=fixture();f.p.consent(true);assert.equal(f.events.length,0);
 assert.ok(!f.w.fbq.queue.some(a=>a[0]==='consent'&&a[1]==='grant'));
 f.load();assert.deepEqual(f.events.map(a=>a[2]),['PageView']);
 f.p.consent(true);assert.equal(f.events.length,1);
});
test('confirmed lead waits for initialized SDK and retains only safe parameters',()=>{
 const f=fixture();f.p.consent(true);assert.equal(f.p.lead({...receipt,name:'SECRET',phone:'SECRET'}),true);
 assert.equal(f.p.lead(receipt),false);assert.equal(f.store.size,0);f.load();
 assert.deepEqual(f.events.map(a=>a[2]),['PageView','Lead']);assert.ok(!JSON.stringify(f.events).includes('SECRET'));
 assert.equal(f.events[1][4].eventID,receipt.eventId);assert.equal(f.p.lead(receipt),false);
});
test('withdrawal during load cancels pending lead and all events; later opt-in can send',()=>{
 const f=fixture();f.p.consent(true);f.p.lead(receipt);f.p.consent(false);f.load();
 assert.equal(f.events.length,0);assert.equal(f.store.size,0);
 f.p.consent(true);assert.deepEqual(f.events.map(a=>a[2]),['PageView']);
 assert.equal(f.p.lead(receipt),true);assert.equal(f.events.length,2);
});
test('opt-in/off/on while loading follows the latest choice without duplicates',()=>{
 const f=fixture();f.p.consent(true);f.p.consent(false);f.p.consent(true);f.load();
 assert.equal(f.events.length,1);f.p.consent(false);assert.equal(f.p.lead(receipt),false);
 f.p.consent(true);assert.equal(f.events.length,1);
});
test('downloaded script without initialized SDK is not reported ready',()=>{
 const f=fixture();f.p.consent(true);f.scripts[0].onload();
 assert.equal(f.w.document.documentElement.dataset.pixelState,'blocked');assert.equal(f.events.length,0);
});
test('blocked script does not mark an unsent lead as sent',()=>{
 const f=fixture();f.p.consent(true);f.p.lead(receipt);f.scripts[0].onerror();
 assert.equal(f.store.size,0);assert.equal(f.events.length,0);assert.equal(f.w.document.documentElement.dataset.pixelState,'blocked');
});
test('persisted canonical receipt deduplicates retries after SDK readiness',()=>{
 const f=fixture();f.store.set('15m-washover-sent-leads',JSON.stringify([receipt.eventId]));f.p.consent(true);f.load();
 assert.equal(f.p.lead(receipt),false);assert.equal(f.events.length,1);
});
test('malformed saved dedupe data cannot interrupt successful inquiry tracking',()=>{
 const f=fixture();f.store.set('15m-washover-sent-leads','{}');f.p.consent(true);f.load();
 assert.equal(f.p.lead(receipt),true);assert.equal(f.events.length,2);
});
