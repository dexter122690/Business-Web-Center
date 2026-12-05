/* Presentation only: preserve the original form, table nodes, handlers and records. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else api.mount(root)})(typeof window!=='undefined'?window:this,function(){
 'use strict';
 function mount(win){
  const doc=win.document,$=s=>doc.querySelector(s);let timer=0,opened=false,shown=10,context='';
  const setText=(el,text)=>{if(el&&el.textContent!==text)el.textContent=text};
  function arrange(){
   const root=$('#expenses');if(!root)return;
   const tools=root.querySelector('.expense-scanner-tabs');
   // Moving existing nodes retains unsaved inputs and their original handlers.
   if(tools&&root.firstElementChild!==tools&&!$('#expenseOnlineEditor'))root.prepend(tools);
   const table=$('#expenseReceiptTable'),categories=$('#expenseCategoryBrowser');
   if(table){
    const tableCard=table.parentElement;let fold=$('#expenseRecordsFold');
    if(!fold){fold=doc.createElement('details');fold.id='expenseRecordsFold';fold.className='card expense-fold';fold.open=opened;fold.innerHTML='<summary><span class="fold-show">Show expense records</span><span class="fold-hide">Hide expense records</span><small data-expense-fold-count></small></summary><div class="expense-records-body"></div>';tableCard.before(fold);}
    const body=fold.querySelector('.expense-records-body');
    if(categories&&categories.parentElement!==body)body.prepend(categories);
    if(tableCard.parentElement!==body)body.append(tableCard);
    const nextContext=JSON.stringify([win.localStorage.getItem('bwc-active-branch'),$('#exMonth')?.value,$('#exYear')?.value,$('#dashboardDateFrom')?.value,$('#dashboardDateTo')?.value,$('[data-expense-category][aria-pressed="true"]')?.dataset.expenseCategory]);
    if(nextContext!==context){context=nextContext;shown=10;}
    const rows=Array.from(table.querySelectorAll('tbody tr'));
    rows.forEach((row,i)=>{if(row.hidden!==(i>=shown))row.hidden=i>=shown});
    let more=fold.querySelector('[data-expense-show-more]');if(!more){more=doc.createElement('button');more.type='button';more.dataset.expenseShowMore='';more.className='expense-more';body.append(more);}
    if(more.hidden!==(rows.length<=shown))more.hidden=rows.length<=shown;
    setText(more,'Show more expenses ('+Math.min(shown,rows.length)+' of '+rows.length+')');
    setText(fold.querySelector('[data-expense-fold-count]'),$('#exCount')?.textContent||'Selected period');
   }
   // Cash controls support expense entry; they never sit above the receipt form.
   const transfers=$('#bwcFundExpenses'),history=$('#bwcCashHistory');
   if(transfers){if(history?.parentElement===root){if(root.lastElementChild!==history)root.append(history);if(history.previousElementSibling!==transfers)history.before(transfers);}else if(root.lastElementChild!==transfers)root.append(transfers);}
   else if(history&&root.lastElementChild!==history)root.append(history);
  }
  function schedule(){if(!timer)timer=win.setTimeout(()=>{timer=0;arrange()},70);}
  doc.addEventListener('toggle',e=>{if(e.target.id==='expenseRecordsFold')opened=e.target.open},true);
  doc.addEventListener('click',e=>{if(e.target.closest('[data-expense-show-more]')){shown+=10;arrange();}});
  doc.addEventListener('bwc:branch-ready',()=>{opened=false;shown=10;context='';const fold=$('#expenseRecordsFold');if(fold)fold.open=false;schedule();});
  ['bwc:expense-table-rendered','bwc:expenses-loaded','bwc:funds-ready'].forEach(name=>doc.addEventListener(name,schedule));
  new win.MutationObserver(schedule).observe(doc.documentElement,{childList:true,subtree:true});schedule();
  return {arrange};
 }
 return {mount};
});
