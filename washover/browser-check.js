/* An expiring, server-issued computational challenge. This is bot friction,
   not an identity check or a claim to stop every automated submission. */
'use strict';
self.onmessage=async({data})=>{
 try{
  if(!data||typeof data.salt!=='string'||data.salt.length>120||! /^[a-f0-9]{64}$/.test(data.challenge)||data.maxNumber!==20000)throw new Error('Invalid browser check.');
  const enc=new TextEncoder();
  for(let i=0;i<=data.maxNumber;i++){
   const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(data.salt+i)));
   const hex=Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('');
   if(hex===data.challenge){self.postMessage({solution:i});return;}
  }
  throw new Error('Browser check could not complete.');
 }catch(error){self.postMessage({error:error.message});}
};
