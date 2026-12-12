(function(){
 'use strict';
 const core=window.WashoverLeads,api=window.WashoverBooking,pixel=window.WashoverPixel,el=id=>document.getElementById(id);
 const prefKey='15m-washover-consent-20261212',campaignKey='15m-washover-campaign-20261212';
 const read=key=>{try{return JSON.parse(sessionStorage.getItem(key));}catch{return null;}};
 const write=(key,value)=>{try{value===null?sessionStorage.removeItem(key):sessionStorage.setItem(key,JSON.stringify(value));}catch{}};
 let allowed=read(prefKey)===true,candidate=core.attribution(new URLSearchParams(location.search)),campaign={},active=null,busy=false;
 // Remove unknown URL parameters before any optional third-party script loads.
 const cleanUrl=new URL(location.href);cleanUrl.search='';cleanUrl.hash=['#inquiry','#packages','#results','#top'].includes(cleanUrl.hash)?cleanUrl.hash:'';
 for(const [k,v] of Object.entries(candidate))cleanUrl.searchParams.set(k,v);
 history.replaceState(null,'',cleanUrl.pathname+cleanUrl.search+cleanUrl.hash);
 const stored=read(campaignKey);if(allowed&&stored&&Date.now()-stored.at<3600000)campaign=core.attribution(stored.labels);
 const fields=['branch','vehicle','name','phone','package','visit-date','visit-time','color','notes','privacy-ack'];
 for(const id of fields){if(!el(id+'-error')){const p=document.createElement('p');p.id=id+'-error';p.className='field-error';p.hidden=true;el(id).after(p);}el(id).addEventListener('input',()=>clearError(id));}
 el('visit-date').min=core.manilaDate();
 function consent(value,userAction){
  allowed=value===true;
  if(allowed){if(Object.keys(candidate).length)campaign=candidate;write(campaignKey,{at:Date.now(),labels:campaign});}
  else{campaign={};write(campaignKey,null);}
  if(userAction)write(prefKey,allowed);
  el('necessary-only').setAttribute('aria-pressed',String(!allowed));el('allow-measurement').setAttribute('aria-pressed',String(allowed));
  el('consent-status').textContent=allowed?'Optional Meta measurement allowed for this browser tab. You can turn it off anytime.':'Optional measurement is off. You can still submit your inquiry.';
  pixel.consent(allowed);
 }
 el('necessary-only').addEventListener('click',()=>consent(false,true));el('allow-measurement').addEventListener('click',()=>consent(true,true));
 const privacy=el('privacy-dialog');let opener;
 document.querySelectorAll('[data-open-privacy]').forEach(b=>b.addEventListener('click',()=>{opener=b;privacy.showModal();}));
 el('close-privacy').addEventListener('click',()=>privacy.close());privacy.addEventListener('close',()=>opener?.focus());
 function payload(){return {branch:el('branch').value,intent:intent(),package:el('package').value,vehicle:el('vehicle').value,name:el('name').value,phone:el('phone').value,
  visitDate:el('visit-date').value,visitTime:el('visit-time').value,color:el('color').value,notes:el('notes').value,companyWebsite:el('company-website').value,
  noticeAcknowledged:el('privacy-ack').checked,analyticsAllowed:allowed,attribution:campaign};}
 function solve(challenge){return new Promise((resolve,reject)=>{
  const worker=new Worker('/washover/browser-check.js?v=20261212');const timer=setTimeout(()=>{worker.terminate();reject(new Error('Browser check timed out. Retry, or call 0969 165 0652.'));},45000);
  worker.onmessage=({data})=>{clearTimeout(timer);worker.terminate();data.error?reject(new Error(data.error)):resolve(data.solution);};
  worker.onerror=()=>{clearTimeout(timer);worker.terminate();reject(new Error('Browser check unavailable. Try a regular browser or call 0969 165 0652.'));};worker.postMessage(challenge);
 });}
 form.addEventListener('submit',async event=>{
  event.preventDefault();if(busy)return;fields.forEach(clearError);
  const checked=core.validate(payload());
  if(!checked.valid){for(const [id,message] of Object.entries(checked.errors))setError(id,message);el('form-status').textContent='Please check the highlighted fields. Nothing has been saved.';el(Object.keys(checked.errors)[0])?.focus();return;}
  if(checked.value.companyWebsite){el('form-status').textContent='The spam check blocked this request.';return;}
  const signature=JSON.stringify(checked.value);if(!active||active.signature!==signature)active={id:crypto.randomUUID(),signature};
  busy=true;form.setAttribute('aria-busy','true');for(const c of form.elements)c.disabled=true;
  el('necessary-only').disabled=true;el('allow-measurement').disabled=true;
  submitButton.textContent='Checking and sending…';el('form-status').textContent='Checking your browser, then sending to the selected branch. Please keep this page open.';
  try{
   if(active.solution===undefined){const challenge=await api.verify(active.id);active.solution=await solve(challenge);}
   const receipt=await api.submit(checked.value,active.id,active.solution);
   pixel.lead(receipt);renderPreviewReceipt(receipt);
   el('receipt-status').textContent=receipt.duplicate?'Your existing request is confirmed. No second inquiry was created.':'Saved to the selected branch for review. This is not yet a confirmed appointment.';
   el('form-status').textContent='';
  }catch(error){if(/verification.*expired|verification.*failed/i.test(error.message))delete active.solution;el('form-status').textContent=error.message||'Save not confirmed. Your inputs remain; retry with the same details.';}
  finally{busy=false;form.setAttribute('aria-busy','false');for(const c of form.elements)c.disabled=false;el('necessary-only').disabled=false;el('allow-measurement').disabled=false;syncIntent();}
 });
 el('edit-inquiry').addEventListener('click',()=>{form.reset();active=null;syncIntent();el('form-status').textContent='';});
 consent(allowed,false);
})();
