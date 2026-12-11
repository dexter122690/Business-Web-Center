/* Existing receipts: assign a missing receiver without creating another payment. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else api.mount(root)})(typeof window!=='undefined'?window:this,function(){
 'use strict';
 const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const money=x=>'PHP '+Number(x||0).toLocaleString('en-PH',{minimumFractionDigits:2,maximumFractionDigits:2});
 function input(invoice,payment,receiver,reason,confirmed){
  if(!payment||payment.assigned)throw Error('Choose an existing payment with no saved receiver.');
  if(!receiver)throw Error('Choose who actually received this payment.');
  if(!confirmed||String(reason||'').trim().length<5)throw Error('Confirm this money is not already included in the funds and enter a reason.');
  return {invoice_id:invoice,payment_id:payment.id,amount:Number(payment.amount),date:payment.date,method:payment.method,receiver_account_id:receiver,reason:String(reason).trim(),confirmed:true};
 }
 function markup(data){
  const rows=data.payments||[];
  return '<b>Payment account / Receiver</b><p style="margin:8px 0">This is a saved invoice. Assign a missing receiver to the original receipt here; changing invoice details does not move money. Admin assigned is not the payment receiver.</p>'+
   (rows.length?'<label>Existing digital payment<select id="savedReceiverPayment" style="width:100%"><option value="">Choose the receipt to review</option>'+rows.map(p=>'<option value="'+esc(p.id)+'">'+esc(p.date+' · '+p.method+' · '+money(p.amount)+' · '+(p.receiver||'Receiver not recorded'))+'</option>').join('')+'</select></label><div id="savedReceiverDetails"></div>':'<p>No saved digital receipt found. Use Payment records to record a genuine new payment or confirm a legacy payment date. Do not re-enter an amount already paid.</p>')+
   '<div id="savedReceiverStatus" role="status" aria-live="polite"></div>';
 }
 function mount(win){
  const doc=win.document,b=()=>win.localStorage.getItem('bwc-active-branch')||'';
  let context='',data=null,generation=0,timer=0,pending=null,saving=false;
  const status=text=>{const el=doc.getElementById('savedReceiverStatus');if(el)el.textContent=text;};
  function detail(){
   const host=doc.getElementById('savedReceiverDetails'),id=doc.getElementById('savedReceiverPayment')?.value,p=data?.payments.find(x=>x.id===id);if(!host)return;
   if(!p){host.innerHTML='';return;}
   if(p.assigned){host.innerHTML='<p>Saved receiver: <b>'+esc(p.receiver||'Recorded account')+'</b>. This receipt is already assigned. A separate owner-reviewed correction is needed to change it; do not add it again.</p>';return;}
   if(!data.can_assign){host.innerHTML='<p>The owner must review and assign this older payment. No cash has been added.</p>';return;}
   host.innerHTML='<label>Who received this payment? *<select id="savedReceiverAccount" style="width:100%"><option value="">Choose the actual payment receiver</option>'+data.accounts.map(a=>'<option value="'+esc(a.id)+'">'+esc(a.name)+'</option>').join('')+'</select></label>'+
    '<p>Assigns '+esc(money(p.amount))+' on '+esc(p.date)+' to the chosen name. The amount, date, payment method and invoice total stay unchanged.</p>'+
    '<label>Reason / evidence *<input id="savedReceiverReason" maxlength="500" placeholder="Example: verified card settlement received by the chosen account"></label>'+
    '<label style="display:flex;gap:8px;margin:12px 0"><input id="savedReceiverConfirmed" type="checkbox" style="width:auto">I verified the receiver. This receipt is NOT already included in any opening balance or existing cash entry.</label>'+
    '<button type="button" id="assignSavedReceiver">Assign receiver to this payment</button>';
   if(!data.accounts.length)status('No active named accounts in this branch. Ask the owner to add one in Dashboard.');
  }
  async function load(force=false){
   const shortcut=doc.getElementById('invoicePaymentEditShortcut'),invoice=shortcut?.dataset.invoiceId||'',paid=doc.getElementById('paid'),method=doc.getElementById('method');
   const key=invoice&&paid?.disabled?b()+'|'+invoice:'';
   if(!force&&key===context)return;
   context=key;data=null;const ticket=++generation;doc.getElementById('savedReceiverReview')?.remove();
   if(!key||!method)return;
   const host=doc.createElement('div');host.id='savedReceiverReview';host.className='notice';host.style.gridColumn='1 / -1';host.innerHTML='<b>Payment account / Receiver</b><p>Loading saved payment receivers…</p>';
   method.closest('label').insertAdjacentElement('afterend',host);
   try{
    const db=win.getBusinessSupabaseClient?.();if(!db)throw Error('Connect online to review the saved payment.');
    const result=await db.rpc('bwc_invoice_receiver_review',{p_branch:b(),p_invoice:invoice});
    if(ticket!==generation||context!==key)return;if(result.error)throw Error(result.error.message);
    data=result.data;host.innerHTML=markup(data);
    if(data.payments.length===1){doc.getElementById('savedReceiverPayment').value=data.payments[0].id;detail();}
   }catch(e){if(ticket===generation)host.innerHTML='<b>Payment account / Receiver</b><p>'+esc(e.message)+'</p><button type="button" id="retrySavedReceiver">Retry loading receivers</button>';}
  }
  async function save(){
   if(saving||!data)return;
   const key=context,branch=b(),invoice=data.invoice_id,payment=data.payments.find(p=>p.id===doc.getElementById('savedReceiverPayment')?.value);
   let button=doc.getElementById('assignSavedReceiver');
   try{
    const payload=input(invoice,payment,doc.getElementById('savedReceiverAccount')?.value,doc.getElementById('savedReceiverReason')?.value,doc.getElementById('savedReceiverConfirmed')?.checked);
    const signature=JSON.stringify([branch,payload]);if(!pending||pending.signature!==signature)pending={signature,id:win.crypto.randomUUID()};
    saving=true;if(button)button.disabled=true;status('Saving receiver to the original receipt…');
    const result=await win.getBusinessSupabaseClient().rpc('bwc_assign_invoice_receiver',{p_branch:branch,p_request:pending.id,p_input:payload});
    if(result.error)throw Error(result.error.message);
    if(context!==key||b()!==branch)return;
    pending=null;await load(true);status('Assigned to '+result.data.receiver+'. The original receipt is retained; no second payment was created.');
    for(const name of ['bwc:invoice-payments-updated','bwc:cash-updated','bwc:invoices-loaded'])doc.dispatchEvent(new win.Event(name));
    win.bwcPublishInvoiceRefresh?.('invoice-receiver-assigned',{remoteId:invoice});
   }catch(e){if(context===key)status(e.message+' Your inputs are retained. Retry these same details if the response was delayed.');}
   finally{saving=false;if(button?.isConnected)button.disabled=false;}
  }
  doc.addEventListener('click',e=>{if(e.target.id==='assignSavedReceiver')save();if(e.target.id==='retrySavedReceiver')load(true);});
  doc.addEventListener('change',e=>{if(e.target.id==='savedReceiverPayment')detail();});
  doc.addEventListener('bwc:branch-ready',()=>{context='';data=null;++generation;load(true);});
  if(win.MutationObserver)new win.MutationObserver(()=>{if(timer)return;timer=win.setTimeout(()=>{timer=0;load()},60);}).observe(doc.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled','data-invoice-id']});
  load();return {load};
 }
 return {input,markup,mount};
});
