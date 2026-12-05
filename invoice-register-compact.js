/* Presentation only: retain the original invoice rows, filters and action handlers. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else api.mount(root)})(typeof window!=='undefined'?window:this,function(){
 'use strict';
 function recordLabel(count){return count+' invoice'+(count===1?'':'s')+' in this view';}
 function mount(win){
  const doc=win.document;let timer=0;
  function arrange(){
   const root=doc.getElementById('invoices'),table=doc.getElementById('invoiceTable');
   if(!root||!table||!root.contains(table))return;
   let fold=doc.getElementById('invoiceRecordsFold');
   if(!fold){
    fold=doc.createElement('details');fold.id='invoiceRecordsFold';fold.className='card invoice-register-fold';
    const summary=doc.createElement('summary');
    const show=doc.createElement('span');show.className='invoice-fold-show';show.textContent='Show invoice records';
    const hide=doc.createElement('span');hide.className='invoice-fold-hide';hide.textContent='Hide invoice records';
    const count=doc.createElement('small');count.id='invoiceRecordsCount';
    summary.append(show,hide,count);
    const body=doc.createElement('div');body.className='invoice-register-body';
    fold.append(summary,body);table.before(fold);
   }
   const body=fold.querySelector('.invoice-register-body');
   // Move the existing container, never rebuild rows or replace invoice data.
   if(table.parentElement!==body)body.append(table);
   table.setAttribute('tabindex','0');table.setAttribute('role','region');
   table.setAttribute('aria-label','Invoice records — scroll to see all columns and records');
   const label=recordLabel(table.querySelectorAll('tbody tr').length),count=doc.getElementById('invoiceRecordsCount');
   if(count.textContent!==label)count.textContent=label;
  }
  function schedule(){if(!timer)timer=win.setTimeout(()=>{timer=0;arrange()},70);}
  function reset(){const fold=doc.getElementById('invoiceRecordsFold');if(fold)fold.open=false;schedule();}
  ['bwc:branch-ready','bwc:business-ready'].forEach(name=>doc.addEventListener(name,reset));
  ['bwc:invoices-loaded','bwc:invoice-saved'].forEach(name=>doc.addEventListener(name,schedule));
  // Existing renderRegister() replaces table contents after filtering or saving.
  new win.MutationObserver(schedule).observe(doc.documentElement,{childList:true,subtree:true});
  arrange();return {arrange};
 }
 return {mount,recordLabel};
});
