/* Only the public publishable key. No staff login or service-role credential. */
(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.WashoverBooking=factory();})(typeof globalThis!=='undefined'?globalThis:this,function(){
 'use strict';
 const base='https://bcgrzfrxuccvmznafake.supabase.co/rest/v1/rpc/';
 const key='sb_publishable_jNlv1zVj4lBbbBBgVMYTug_zBLiCfOK';
 const branches={'santa-rosa':'84fecf85-fdd8-4dc6-bf8c-20f007782af7','santo-tomas':'c87de8df-6ab3-4392-9508-612de0ec05f6'};
 async function rpc(name,body,fetcher=globalThis.fetch){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
  try{
   const response=await fetcher(base+name,{method:'POST',credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer',signal:controller.signal,headers:{'Content-Type':'application/json',apikey:key},body:JSON.stringify(body)});
   const result=await response.json();
   if(!response.ok)throw new Error(result.code==='P0001'&&typeof result.message==='string'?result.message:'Save not confirmed. Keep your details and retry, or call 0969 165 0652.');
   return result;
  }catch(error){
   if(error.name==='AbortError'||error instanceof TypeError)throw new Error('Connection interrupted. Your save is not yet confirmed. Retry with these same details to check the same request.');
   throw error;
  }finally{clearTimeout(timer);}
 }
 async function verify(requestId,fetcher=globalThis.fetch){return rpc('create_washover_browser_challenge',{p_request_id:requestId},fetcher);}
 async function submit(value,requestId,solution,fetcher=globalThis.fetch){
  if(!branches[value.branch])throw new Error('Choose Santa Rosa or Santo Tomas.');
  const result=await rpc('submit_public_washover_inquiry',{p_request_id:requestId,p_input:value,p_solution:solution},fetcher);
  if(result.status!=='pending-staff-review'||result.branchId!==branches[value.branch]||! /^[0-9a-f-]{36}$/i.test(result.id||'')||result.eventId!=='washover-lead-'+result.id)
   throw new Error('The save confirmation was incomplete. Retry with the same details to check the original request.');
  return result;
 }
 return {verify,submit};
});
