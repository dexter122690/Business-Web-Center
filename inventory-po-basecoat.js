/* PO-linked paint is separate from legacy/custom basecoat; usage is atomic and retry-safe. */
(function(){
 'use strict';var pending=null,busy=false;
 function esc(v){return String(v||'').replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
 function peso(v){return '₱'+Number(v).toLocaleString('en-PH',{minimumFractionDigits:2,maximumFractionDigits:2})}
 function scope(){return {business:localStorage.getItem('bwc-active-business'),branch:localStorage.getItem('bwc-active-branch')}}
 async function open(id,vehicle){
  if(busy)return;var context=scope(),db=window.getBusinessSupabaseClient(),r=await db.rpc('inventory_tracker_simple_snapshot',{p_business_id:context.business,p_branch_id:context.branch,p_vehicle_id:vehicle});
  if(JSON.stringify(context)!==JSON.stringify(scope()))return;
  if(r.error){alert(r.error.message);return;}var batch=(r.data.basecoat_batches||[]).find(function(b){return b.id===id});
  if(!batch||!r.data.can_edit||r.data.vehicle.released_at){alert('Select an active unit with available basecoat.');return;}
  var dlg=document.createElement('dialog');dlg.setAttribute('aria-label','Record PO basecoat used');dlg.style.cssText='max-width:560px;width:calc(100vw - 40px);padding:24px;border:1px solid #d8c9bf;border-radius:14px';
  dlg.innerHTML='<form><h2>Record basecoat used</h2><p>'+esc(r.data.vehicle.vehicle_name)+' · '+esc(r.data.vehicle.plate_number)+'</p><p>PO '+esc(batch.po_number)+' · Receipt '+esc(batch.receipt_number)+'<br>'+Number(batch.volume_ml-batch.used_ml)+' mL remaining.</p><label>Quantity actually used<input name="quantity" type="number" min="0.001" step="0.001" required></label><label>Measure<select name="measure"><option>L</option><option>mL</option></select></label><label>Note / reference<input name="note" maxlength="1000"></label><p data-estimate></p><p>No new Expense. Only this purchase batch is consumed. Do not record the same paint again as custom basecoat.</p><p role="alert"></p><button type="button" data-close>Cancel</button> <button type="submit" class="primary">Save usage</button></form>';
  var form=dlg.querySelector('form'),error=dlg.querySelector('[role=alert]'),submit=dlg.querySelector('[type=submit]');
  function payload(){var d=new FormData(form);return {vehicle_id:vehicle,batch_id:id,expected_revision:batch.revision,volume_ml:window.BWCPurchaseBasecoat.volume(d.get('quantity'),d.get('measure')),note:String(d.get('note')||'').trim()}}
  function estimate(){try{var p=payload();if(p.volume_ml>batch.volume_ml-batch.used_ml)throw Error('Quantity exceeds the remaining paint.');dlg.querySelector('[data-estimate]').textContent='Used cost: '+peso(Math.round(Number(batch.purchase_cost)*(Number(batch.used_ml)+p.volume_ml)/Number(batch.volume_ml)*100)/100-Number(batch.used_cost));}catch(e){dlg.querySelector('[data-estimate]').textContent=e.message;}}
  form.oninput=estimate;form.onchange=estimate;
  dlg.querySelector('[data-close]').onclick=function(){if(!busy)dlg.close()};dlg.oncancel=function(e){if(busy)e.preventDefault()};dlg.onclose=function(){dlg.remove()};
  form.onsubmit=async function(e){e.preventDefault();if(busy)return;try{
   if(JSON.stringify(context)!==JSON.stringify(scope()))throw Error('Branch changed. Close and reopen this form.');var p=payload();if(p.volume_ml>batch.volume_ml-batch.used_ml)throw Error('Quantity exceeds the remaining paint.');
   var signature=JSON.stringify({context:context,payload:p});if(!pending||pending.signature!==signature)pending={signature:signature,id:crypto.randomUUID()};
   busy=true;submit.disabled=true;error.textContent='Saving usage…';
   var saved=await db.rpc('inventory_tracker_basecoat_use',{p_business_id:context.business,p_branch_id:context.branch,p_request_id:pending.id,p_payload:p});
   if(saved.error)throw Error(saved.error.message);if(!saved.data||!saved.data.ok)throw Error('Save could not be confirmed. Retry with the same inputs.');
   pending=null;dlg.close();window.BWCInventoryTracker.refresh();document.dispatchEvent(new CustomEvent('bwc:inventory-cost-changed',{detail:context}));
  }catch(e){error.textContent=e.message+' Keep the same inputs when retrying to avoid recording twice.';}finally{busy=false;submit.disabled=false;}};
  document.body.appendChild(dlg);dlg.showModal();form.elements.quantity.focus();
 }
 document.addEventListener('click',function(e){var b=e.target.closest('[data-po-basecoat-use]');if(b){e.preventDefault();open(b.dataset.poBasecoatUse,b.dataset.vehicle).catch(function(err){alert(err.message)})}});
})();
