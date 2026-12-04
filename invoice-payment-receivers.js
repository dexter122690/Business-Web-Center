/* Explicit, branch-scoped invoice receivers. Never choose a default or persist balances. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.BwcPaymentReceivers=api.mount(root)})(typeof window!=='undefined'?window:this,function(){
 'use strict';
 const digital=method=>/^(gcash|maya|online banking|bank transfer|online|credit card|card)$/i.test(String(method||'').trim());
 function choose(state,branch,method,amount,value){
  if(!digital(method)||Number(amount)<=0)return null;
  if(!state||state.branch!==branch)throw Error('Payment receivers are still loading. Connect online to this branch before saving a digital payment.');
  if(!state.enabled)return null;
  const account=state.accounts.find(a=>a.id===value);
  if(!account)throw Error('Choose who actually received this digital payment. No receiver is selected automatically.');
  return {id:account.id,name:account.name};
 }
 function mount(win){
  const doc=win.document,branch=()=>win.localStorage.getItem('bwc-active-branch')||'';
  const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let state=null,generation=0,timer=0;
  const controls=[['method','paid','invoicePaymentReceiver'],['paymentMethod','paymentAmount','installmentPaymentReceiver']];
  function render(){
   for(const [methodId,amountId,id] of controls){
    const method=doc.getElementById(methodId),amount=doc.getElementById(amountId);if(!method||!amount)continue;
    let label=doc.getElementById(id+'Label'),select=doc.getElementById(id);
    if(!label){label=doc.createElement('label');label.id=id+'Label';label.style.display='block';label.style.marginTop='10px';label.innerHTML='Payment account / Receiver *<select id="'+id+'" style="width:100%"><option value="">Choose who received the payment</option></select><small data-receiver-help style="display:block;margin-top:6px"></small>';method.closest('label').insertAdjacentElement('afterend',label);select=doc.getElementById(id);}
    const active=digital(method.value)&&!amount.disabled&&(!state||state.branch!==branch()||state.enabled);
    label.hidden=!active;label.style.display=active?'block':'none';select.disabled=!active;
    const key=branch()+'|'+method.value;if(select.dataset.context!==key){select.value='';select.dataset.context=key;}
    const rows=state?.branch===branch()?state.accounts:[],signature=JSON.stringify([branch(),rows]);
    if(select.dataset.choices!==signature){const chosen=select.value;select.innerHTML='<option value="">Choose who received the payment</option>'+rows.map(a=>'<option value="'+esc(a.id)+'">'+esc(a.name)+'</option>').join('');select.value=rows.some(a=>a.id===chosen)?chosen:'';select.dataset.choices=signature;}
    select.required=active&&Number(amount.value)>0;
    const help=label.querySelector('[data-receiver-help]'),text=!state||state.branch!==branch()?'Loading receivers. Connect online if the list is unavailable.':!rows.length?'No names added for this branch. Ask the owner to add a name in Dashboard → Business funds by name.':'Choose the actual account for this payment. The next payment needs its own selection.';
    if(help.textContent!==text)help.textContent=text;
   }
  }
  async function load(){
   const b=branch(),ticket=++generation,db=win.getBusinessSupabaseClient?.();
   if(state&&state.branch!==b)state=null;render();if(!b||!db)return;
   try{const result=await db.rpc('bwc_invoice_receivers',{p_branch:b});if(result.error)throw Error(result.error.message);if(ticket!==generation||branch()!==b)return;state={branch:b,enabled:result.data.enabled===true,accounts:result.data.accounts||[]};render();}catch(e){if(ticket===generation){state=null;render();}}
  }
  function collect(method,amount,id){return choose(state,branch(),method,amount,doc.getElementById(id)?.value||'');}
  function clear(){for(const [, ,id] of controls){const el=doc.getElementById(id);if(el)el.value='';}render();}
  function schedule(){if(timer)return;timer=win.setTimeout(()=>{timer=0;render()},60);}
  doc.addEventListener('change',e=>{if(controls.some(c=>c[0]===e.target.id))render();});
  doc.addEventListener('input',e=>{if(controls.some(c=>c[1]===e.target.id))render();});
  doc.addEventListener('bwc:branch-ready',()=>{state=null;clear();load()});
  doc.addEventListener('bwc:funds-ready',load);
  win.addEventListener('online',load);
  if(win.MutationObserver)new win.MutationObserver(schedule).observe(doc.documentElement,{childList:true,subtree:true});
  if(typeof win.resetInvoice==='function'){const reset=win.resetInvoice;win.resetInvoice=function(){const result=reset.apply(this,arguments);clear();return result;};}
  function start(){if(!win.getBusinessSupabaseClient?.()||!branch()){win.setTimeout(start,600);return;}load();}
  start();return {collect,refresh:load,clear,digital};
 }
 return {digital,choose,mount};
});
