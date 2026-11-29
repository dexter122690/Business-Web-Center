/* Minimal one-way invoice identity link. No historical backfill or cross-tab deletes. */
(function(){
 'use strict';
 var box=null,options=null,invoiceId=null,epoch=0,loading=null;
 var BUSINESS='ce3d6ecf-239e-4b27-a1f6-0ce7ddd16875';
 function scope(){return [localStorage.getItem('bwc-active-business'),localStorage.getItem('bwc-active-branch')].join(':')}
 function key(v){return String(v||'').toUpperCase().replace(/[^A-Z0-9]/g,'')}
 function esc(v){return String(v||'').replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
 function mount(){
  var plate=document.getElementById('plate');if(!plate)return false;
  if(!box){box=document.createElement('div');box.id='invoiceTrackerLink';box.style.cssText='grid-column:1/-1;padding:12px;background:#fff7f0;border:1px solid #eaded8;border-radius:9px';plate.closest('label').after(box);}
  box.hidden=localStorage.getItem('bwc-active-business')!==BUSINESS;return !box.hidden;
 }
 function choices(){
  if(!box||!options)return;var select=box.querySelector('select'),track=box.querySelector('input'),plate=document.getElementById('plate'),old=select.value;
  var matches=options.units.filter(function(u){return key(u.plate_number)===key(plate.value)}),linked=options.link&&options.link.status==='linked',suppressed=options.link&&options.link.status==='suppressed';
  select.innerHTML='<option value="">Choose existing job or separate job</option>'+matches.map(function(u){return '<option value="'+esc(u.id)+'">Link to '+esc(u.vehicle_name)+' · '+esc(u.plate_number)+'</option>'}).join('')+'<option value="new">Create a separate job for this vehicle</option>';
  if(Array.from(select.options).some(function(o){return o.value===old}))select.value=old;
  var hide=!track.checked||!matches.length||linked||suppressed;
  select.parentElement.hidden=hide;select.parentElement.style.display=hide?'none':'block';
 }
 async function start(id){
  invoiceId=id||null;var version=++epoch,context=scope();options=null;if(!mount())return;
  box.innerHTML='<p role="status">Loading Inventory Tracker connection…</p>';
  var client=window.getBusinessSupabaseClient&&window.getBusinessSupabaseClient();
  function failed(){if(version!==epoch||context!==scope())return;box.innerHTML='<p>Inventory Tracker connection is unavailable. New offline invoices can still be saved; matching jobs will be checked on upload.</p><button type="button">Retry connection</button>';box.querySelector('button').onclick=function(){start(id)}}
  if(!client){failed();return;}
  loading=(async function(){
   var r=await client.rpc('inventory_invoice_options',{p_business_id:localStorage.getItem('bwc-active-business'),p_branch_id:localStorage.getItem('bwc-active-branch'),p_invoice_id:invoiceId});
   if(version!==epoch||context!==scope())return;
   if(r.error||!r.data||r.data.version!==1||!Array.isArray(r.data.units)){failed();return;}
   options=r.data;var status=options.link&&options.link.status,locked=status==='linked'||status==='suppressed';
   box.innerHTML='<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" style="width:auto" '+(!invoiceId||status==='linked'||status==='review'?'checked ':'')+(locked?'disabled ':'')+'>Track materials for this unit</label><small>'+(status==='suppressed'?'This Tracker unit was released/deleted. Saving this invoice will not recreate it.':status==='linked'?'Linked to the existing Tracker job. Only unit and plate are shared.':status==='review'?'Invoice is saved. Choose its existing Tracker job or a separate job below; no duplicate unit was created.':'On confirmed upload, add only unit and plate to Inventory Tracker. No stock or expense is created. Existing invoices are not imported automatically.')+'</small><label style="display:block;margin-top:10px" hidden>Matching active unit<select style="margin-top:5px"></select></label>';
   box.querySelector('input').onchange=choices;choices();
  })().catch(failed);await loading;
 }
 async function collect(x){
  if(localStorage.getItem('bwc-active-business')!==BUSINESS)return {};
  if(navigator.onLine===false&&!x.remoteId){var toggle=box&&box.querySelector('input');return {tracker_requested:toggle?toggle.checked:true,tracker_vehicle_id:null,tracker_new_job:false};}
  if(loading)await loading;
  if(!options)await start(x.remoteId||null);
  if(!options||invoiceId!==(x.remoteId||null)||options.business_id!==localStorage.getItem('bwc-active-business')||options.branch_id!==localStorage.getItem('bwc-active-branch'))throw Error('Inventory Tracker connection is not ready for this invoice. Reopen it or refresh before saving.');
  var requested=box.querySelector('input').checked,select=box.querySelector('select'),status=options.link&&options.link.status;
  if(status==='suppressed')return {tracker_requested:false};
  var matches=options.units.filter(function(u){return key(u.plate_number)===key(x.plate)});
  if(requested&&status!=='linked'&&matches.length&&!select.value)throw Error('Choose the matching Tracker job or explicitly create a separate job.');
  return {tracker_requested:requested,tracker_vehicle_id:requested&&select.value&&select.value!=='new'?select.value:null,tracker_new_job:requested&&select.value==='new'};
 }
 window.BwcInvoiceTracker={start:start,collect:collect};
 document.addEventListener('input',function(e){if(e.target.id==='plate')choices()});
 document.addEventListener('bwc:branch-ready',function(){start(null)});
 document.addEventListener('bwc:invoice-saved',async function(e){
  if(window.BWCInventoryTracker)window.BWCInventoryTracker.refresh();
  var detail=e.detail||{},context=scope(),client=window.getBusinessSupabaseClient&&window.getBusinessSupabaseClient();
  if(detail.remote||!detail.remoteId||!client||localStorage.getItem('bwc-active-business')!==BUSINESS)return;
  try{var r=await client.rpc('inventory_invoice_options',{p_business_id:localStorage.getItem('bwc-active-business'),p_branch_id:localStorage.getItem('bwc-active-branch'),p_invoice_id:detail.remoteId});
   if(context===scope()&&r.data&&r.data.link&&r.data.link.status==='review')alert('Invoice '+(detail.invoiceNumber||'')+' is saved. Inventory Tracker found a matching or changed job, so no duplicate unit was created. Edit this invoice, choose its existing Tracker job or a separate job, then save.');
  }catch(ignore){/* The invoice receipt remains valid even if this optional notification fails. */}
 });
 setTimeout(function(){start(null)},1200);
})();
