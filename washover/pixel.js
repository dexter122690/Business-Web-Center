/* Consent-first, page-local Meta Pixel. Never included by the BWC dashboard. */
(function(root,factory){if(typeof module==='object'&&module.exports)module.exports={create:factory};else root.WashoverPixel=factory(root);})(typeof window!=='undefined'?window:globalThis,function(w){
 'use strict';
 const id='1407515504608359',hosts=['www.business-web-center.com','business-web-center.com'];
 const enabled=hosts.includes(w.location.hostname)&&/^\/washover(?:\/|$)/.test(w.location.pathname);
 let allowed=false,started=false,pageSent=false,ready=false,owned=false;
 const sent=new Set(),pending=new Map();
 const state=value=>{w.document.documentElement.dataset.pixelState=value;};
 function remembered(){try{const v=JSON.parse(w.sessionStorage.getItem('15m-washover-sent-leads')||'[]');return Array.isArray(v)?v:[];}catch{return [];}}
 function flush(){
  if(!allowed||!ready||!owned)return;
  // Grant through the initialized SDK, not its bootstrap queue. Meta stops
  // draining that queue at a consent lock, so a queued grant cannot unlock it.
  w.fbq('consent','grant');
  if(!pageSent){w.fbq('trackSingle',id,'PageView',{content_name:'Washover landing page'});pageSent=true;}
  for(const [eventId,r] of pending){
   const old=remembered();
   if(!sent.has(eventId)&&!old.includes(eventId)){
    w.fbq('trackSingle',id,'Lead',{content_name:'Washover inquiry',content_category:r.package,branch:r.branch},{eventID:eventId});
    sent.add(eventId);try{w.sessionStorage.setItem('15m-washover-sent-leads',JSON.stringify([...old,eventId].slice(-100)));}catch{}
   }
   pending.delete(eventId);
  }
  state('loaded'); // SDK initialized; ingestion must still be checked in Meta.
 }
 function start(){
  if(started||!enabled)return;
  started=true;
  // Refuse to share a pre-existing/global pixel owned by another application.
  if(w.fbq){state('conflict');return;}
  const q=function(){if(q.callMethod)q.callMethod.apply(q,arguments);else q.queue.push(arguments);};
  q.queue=[];q.push=q;q.loaded=true;q.version='2.0';w.fbq=q;w._fbq=q;owned=true;
  q('consent','revoke');q('set','autoConfig',false,id);q('init',id);
  const script=w.document.createElement('script');script.async=true;script.src='https://connect.facebook.net/en_US/fbevents.js';script.referrerPolicy='no-referrer';
  script.onload=()=>{
   if(typeof q.callMethod!=='function'){state(allowed?'blocked':'off');return;}
   ready=true;if(allowed)flush();else state('off');
  };
  script.onerror=()=>state(allowed?'blocked':'off');
  w.document.head.appendChild(script);state('loading');
 }
 function consent(value){
  allowed=value===true;
  if(!allowed){
   pending.clear();
   if(owned&&ready)w.fbq('consent','revoke');
   // Cancel unsent tracking commands if permission was withdrawn while loading.
   if(owned&&w.fbq?.queue)w.fbq.queue=w.fbq.queue.filter(args=>!['track','trackSingle'].includes(args[0]));
   for(const name of ['_fbp','_fbc'])for(const domain of ['', '; domain=.business-web-center.com'])w.document.cookie=name+'=; Max-Age=0; path=/; SameSite=Lax; Secure'+domain;
   state('off');return;
  }
  if(!enabled){state('local-test-only');return;}
  start();if(!w.fbq||w.document.documentElement.dataset.pixelState==='conflict')return;
  flush();
 }
 function lead(receipt){
  if(!enabled||!allowed||!owned||!w.fbq||!receipt||receipt.analyticsAllowed!==true||receipt.status!=='pending-staff-review'
    ||! /^washover-lead-[0-9a-f-]{36}$/i.test(receipt.eventId||'')||!['santa-rosa','santo-tomas'].includes(receipt.branch)
    ||!['unsure','exterior','full'].includes(receipt.package)||sent.has(receipt.eventId)||pending.has(receipt.eventId))return false;
  if(remembered().includes(receipt.eventId))return false;
  // Retain only non-personal event parameters while the SDK is loading.
  pending.set(receipt.eventId,{branch:receipt.branch,package:receipt.package});flush();
  return true;
 }
 state('off');return {consent,lead};
});
