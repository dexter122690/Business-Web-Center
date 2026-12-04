/* Pre-opening receipts: request-only review, then an explicit upload by the
   original staff account. No invoice or cash movement is created by this UI's
   request/approval actions. Server authorization and reconciliation are final. */
(function(){
 'use strict';
 const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const money=x=>'PHP '+Number(x||0).toLocaleString('en-PH',{minimumFractionDigits:2,maximumFractionDigits:2});
 const branch=()=>localStorage.getItem('bwc-active-branch')||'';
 async function rpc(name,args){const db=window.getBusinessSupabaseClient?.();if(!db)throw Error('Connect online and wait for your branch to load.');const r=await db.rpc(name,args);if(r.error)throw Error(r.error.message);return r.data;}
 function dialog(title,body,wide=false){
  const el=document.createElement('dialog');el.className='fund-dialog late-review-dialog'+(wide?' wide':'');
  el.innerHTML=`<header><h2>${esc(title)}</h2><button type="button" data-close>Close</button></header><div class="fund-body">${body}<p class="fund-error" role="alert"></p></div>`;
  el.querySelector('[data-close]').onclick=()=>el.close();el.addEventListener('close',()=>el.remove());document.body.append(el);el.showModal();return el;
 }
 function summary(r){return `<p><b>${esc(r.client)} · ${esc(r.plate)}</b></p><p>Invoice date: ${esc(r.invoice_date)}<br>Actual payment: ${esc(r.payment_date)} · ${esc(r.method)} · <b>${money(r.amount)}</b></p>`;}
 async function request(record){
  if(record.scope.branchId!==branch())throw Error('Select the original branch before requesting review.');
  const args=BwcInvoiceOutbox.args(record),b=branch(),r={client:record.invoice.client,plate:record.invoice.plate,invoice_date:record.invoice.date,payment_date:record.invoice.paymentDate,method:record.invoice.method,amount:record.invoice.paid};
  const el=dialog('Request owner review',summary(r)+'<p>This sends the saved details for review only. It does not create an invoice, change its dates or add money. Keep the original saved copy and recovery backup.</p><p>Check for another copy of this client / plate before proceeding.</p><button type="button" class="primary" data-send>Send for owner review</button>');
  el.querySelector('[data-send]').onclick=async e=>{const btn=e.target;if(btn.disabled)return;btn.disabled=true;try{
   if(branch()!==b)throw Error('Branch changed. Reopen the request.');
   const saved=await rpc('bwc_request_late_invoice_review',args);
   if(branch()!==b||!el.isConnected)return;
   el.querySelector('.fund-body').innerHTML=`<p>Review status: <b>${esc(saved.status)}</b>.</p><p>No invoice or cash movement was posted. The owner can open <b>Late-payment reviews</b> in Invoice Making on their own laptop. After approval, use <b>Retry upload</b> on this original device.</p>`;
  }catch(ex){el.querySelector('.fund-error').textContent=ex.message;btn.disabled=false;}};
 }
 async function show(){
  const b=branch(),el=dialog('Late-payment reviews','<p>Loading review requests…</p>',true);
  async function render(){
   const data=await rpc('bwc_late_invoice_review_list',{p_branch:b});
   if(branch()!==b||!el.isConnected){el.close();return;}
   const body=el.querySelector('.fund-body');
   body.innerHTML='<p>For payments before cash-account opening or older pending copies without a named receiver. Requesting or approving a review does not upload an invoice or change balances. Approved copies still require <b>Retry upload</b> on the original device.</p>'+
    (!data.reviews.length?'<p>No review requests in this branch. Pending copies remain on their original device until the staff clicks <b>Request owner review</b>.</p>':
     '<div class="fund-sheet-wrap"><table class="fund-sheet"><thead><tr><th>Client / plate</th><th>Invoice / payment dates</th><th>Payment</th><th>Status / review</th><th>Action</th></tr></thead><tbody>'+
     data.reviews.map((r,i)=>`<tr><td><b>${esc(r.client)}</b><br>${esc(r.plate)}<br><small>Requested by ${esc(r.requested_by)}</small></td><td>Invoice: ${esc(r.invoice_date)}<br>Received: ${esc(r.payment_date)}</td><td>${esc(r.method)}<br>${money(r.amount)}</td><td><b>${esc(r.status)}</b>${r.same_details?'<p class="fund-error">Matching saved details in another request. Check for duplicate.</p>':''}${r.possible_existing?'<p class="fund-error">Possible matching invoice already online. Check the register.</p>':''}${r.reason?'<p>'+esc(r.reason)+'</p>':''}</td><td>${data.owner&&r.status==='pending'?`<button data-review="${i}">Review</button>`:r.status==='approved'?'Use Retry upload on the original device.':r.status==='rejected'?'Do not upload. Local copy is retained.':''}</td></tr>`).join('')+'</tbody></table></div>')+'<p class="fund-error" role="alert"></p>';
   body.querySelectorAll('[data-review]').forEach(btn=>btn.onclick=()=>decide(data.reviews[Number(btn.dataset.review)],data.accounts,b,render));
  }
  try{await render()}catch(e){if(el.isConnected)el.querySelector('.fund-body').textContent=e.message;}
 }
 function decide(r,accounts,b,refresh){
  const el=dialog('Review saved payment',summary(r)+
   '<div class="fund-note">Verify the original receipt and check duplicates first. Do not change its actual payment date. Approve only one copy of a transaction.</div>'+
   '<form><label>Decision<select name="decision" required><option value="">Choose decision</option><option value="approve">Approve this saved copy</option><option value="reject">Reject / duplicate — do not upload</option></select></label>'+
   '<div data-approval><label>Verified cash location<select name="account"><option value="">Choose verified account</option>'+accounts.filter(a=>a.opening_date).map(a=>`<option value="${esc(a.id)}">${esc(a.name)} · opening ${esc(a.opening_date)}</option>`).join('')+'</select></label>'+
   '<label>How was this payment included?<select name="treatment"><option value="">Choose after checking opening funds</option><option value="included">Already included in opening / existing cash records — do not add again</option><option value="add">Missing from opening funds — add a documented opening reconciliation</option></select></label>'+
   '<p class="fund-hint">If the actual receipt predates opening, a missing amount enters on the opening date. Otherwise it enters on its actual receipt date. The invoice/payment keep their real dates. Opening amounts are not overwritten.</p></div>'+
   '<label>Reason / evidence<textarea name="reason" required minlength="5" maxlength="500" rows="3" style="width:100%;box-sizing:border-box"></textarea></label>'+
   '<label class="fund-check"><input type="checkbox" name="confirmed" required>I checked the receipt, existing invoices and duplicate copies, and confirm this decision.</label>'+
   '<button type="submit" class="primary">Save review decision</button></form>');
  const f=el.querySelector('form'),choice=f.querySelector('[name=decision]');
  function treatment(){const a=accounts.find(x=>x.id===f.elements.account.value),included=f.elements.treatment.querySelector('option[value="included"]'),later=!!a&&r.payment_date>=a.opening_date;included.disabled=later;if(later&&f.elements.treatment.value==='included')f.elements.treatment.value='';}
  f.elements.account.onchange=treatment;
  function fields(){const approve=choice.value==='approve';f.querySelector('[data-approval]').hidden=!approve;for(const name of ['account','treatment']){f.elements[name].required=approve;f.elements[name].disabled=!approve;}}
  choice.onchange=fields;fields();
  f.onsubmit=async e=>{e.preventDefault();const btn=f.querySelector('[type=submit]');if(btn.disabled)return;btn.disabled=true;
   try{if(branch()!==b)throw Error('Branch changed. Reopen this review.');const input=Object.fromEntries(new FormData(f));input.confirmed=!!input.confirmed;
    await rpc('bwc_decide_late_invoice_review',{p_branch:b,p_request:r.request_id,p_input:input});el.close();await refresh();
   }catch(ex){if(el.isConnected)el.querySelector('.fund-error').textContent=ex.message+' No invoice was uploaded by this action.';btn.disabled=false;}
  };
 }
 function closeAll(){document.querySelectorAll('.late-review-dialog').forEach(el=>el.close());}
 document.addEventListener('bwc:branch-ready',closeAll);
 // A branch/account reload closes review details; no sensitive review data is stored locally.
 window.addEventListener('pagehide',closeAll);
 window.BwcInvoiceLateReview={request,show};
})();
