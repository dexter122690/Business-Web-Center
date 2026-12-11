/* Online supplier metadata and read-only purchase report. Never posts expenses. */
(function(){
 'use strict';
 const R=window.BWCSupplierReport,$=id=>document.getElementById(id),E=R.esc;
 let snapshot=null,scope='',version=0,loading=false,loadError='',timer=0,db=null,busy=false,origin='',shown=30;
 let purchaseRows=null,purchaseScope='',purchaseVersion=0,purchaseLoading=false,purchaseError='';
 const requests=new Map(),months=['January','February','March','April','May','June','July','August','September','October','November','December'];
 const nowParts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit'}).formatToParts(new Date());
 const filters={supplier:'',month:nowParts.find(p=>p.type==='month').value,year:nowParts.find(p=>p.type==='year').value};
 function context(){return {business:localStorage.getItem('bwc-active-business')||'',branch:localStorage.getItem('bwc-active-branch')||''};}
 function contextKey(c=context()){return c.business+':'+c.branch;}
 function current(c){return contextKey(c)===contextKey()&&scope===contextKey(c);}
 function text(el,s){if(el&&el.textContent!==s)el.textContent=s;}
 function html(el,s){if(el&&el.dataset.rendered!==s){el.innerHTML=s;el.dataset.rendered=s;}}
 function directory(){return R.directory(snapshot||{suppliers:[],aliases:[]});}
 function verifiedRows(){return purchaseScope===contextKey()&&!purchaseLoading?purchaseRows:null;}
 function options(list,selected,all){return (all?'<option value="">All suppliers</option>':'<option value="">Choose supplier</option>')+list.map(s=>'<option value="'+E(s.id)+'"'+(s.id===selected?' selected':'')+'>'+E(s.name)+(s.archived?' (archived)':'')+'</option>').join('');}
 function client(){return db||(db=window.getBusinessSupabaseClient?.());}
 async function timed(promise){let timeout;try{return await Promise.race([promise,new Promise((resolve,reject)=>{timeout=setTimeout(()=>reject(Error('The server response was delayed.')),18000);})]);}finally{clearTimeout(timeout);}}
 async function loadPurchases(){const c=context(),v=++purchaseVersion;if(!c.business||!c.branch||!client())return;
  purchaseRows=null;purchaseScope=contextKey(c);purchaseLoading=true;purchaseError='';renderReport();let active=true;
  const fresh=()=>active&&v===purchaseVersion&&contextKey(c)===contextKey();
  try{const rows=await timed(R.readPurchases(client(),c.business,c.branch,fresh));if(!fresh()||rows===null)return;purchaseRows=rows;}
  catch(error){if(fresh())purchaseError=error.message||'Purchases could not be loaded.';}
  finally{if(fresh()){purchaseLoading=false;renderReport();}active=false;}
 }
 async function load(){const c=context(),v=++version;if(!c.business||!c.branch||!client())return;
  if(scope!==contextKey(c)){snapshot=null;scope=contextKey(c);filters.supplier='';closeDialogs();}
  loading=true;loadError='';render();
  try{const r=await timed(client().rpc('bwc_supplier_snapshot',{p_business:c.business,p_branch:c.branch}));if(v!==version||!current(c))return;if(r.error)throw r.error;
   if(r.data?.business_id!==c.business||r.data?.branch_id!==c.branch||!Array.isArray(r.data.suppliers)||!Array.isArray(r.data.aliases))throw Error('Supplier list could not be verified.');snapshot=r.data;
  }catch(error){if(v===version&&current(c)){snapshot=null;loadError=error.message||'Supplier list unavailable.';}}
  finally{if(v===version&&current(c)){loading=false;render();}}
 }
 function ready(){return snapshot&&scope===contextKey()&&!loading;}
 function status(s){text($('bwcSupplierStatus'),s);}
 function attach(){const host=$('expenses');if(!host)return;
  const tools=host.querySelector('.expense-scanner-tabs');if(tools&&!$('bwcSupplierTools')){const bar=document.createElement('div');bar.id='bwcSupplierTools';bar.className='supplier-tools';bar.innerHTML='<button type="button" class="secondary" data-supplier-manage>Manage Suppliers</button><button type="button" class="secondary" data-supplier-refresh>Refresh suppliers</button><small id="bwcSupplierStatus"></small>';const manual=$('expenseManual');if(manual&&manual.parentElement===tools)manual.before(bar);else tools.append(bar);}
  let report=$('bwcSupplierReport');if(!report){report=document.createElement('details');report.id='bwcSupplierReport';report.className='card supplier-panel';report.innerHTML='<summary>Purchases by Supplier<small>Show / hide monthly report</small></summary><div class="supplier-body"><div class="supplier-report-heading"><h3 id="bwcSupplierReportTitle">Supplier purchase history</h3><button type="button" class="secondary" data-supplier-refresh>Refresh</button></div><p class="supplier-note" id="bwcSupplierBranch"></p><div class="supplier-filters"><label>Supplier<select id="bwcSupplierFilter"></select></label><label>Month<select id="bwcSupplierMonth">'+('<option value="">All months</option>'+months.map((m,i)=>'<option value="'+String(i+1).padStart(2,'0')+'">'+m+'</option>').join(''))+'</select></label><label>Year<select id="bwcSupplierYear"></select></label></div><div id="bwcSupplierReportData"></div><p class="supplier-note">Uses recorded Expense lines only, including received PO purchases already recorded there. Draft / approved POs are not counted again. Quantities use the original receipt descriptions; package sizes are not guessed. Existing cash and inventory are unchanged.</p></div>';host.append(report);renderReport();}
  const records=$('expenseRecordsFold');if(records&&records.parentElement===host&&records.nextElementSibling!==report)records.after(report);
  let list=$('bwcSupplierChoices');if(!list){list=document.createElement('datalist');list.id='bwcSupplierChoices';document.body.append(list);}
  for(const id of ['receiptSupplier','exSupplier','expenseEditSupplier','poSupplier']){const input=$(id);if(!input||input.dataset.supplierPicker==='1')continue;input.dataset.supplierPicker='1';input.setAttribute('list','bwcSupplierChoices');input.setAttribute('autocomplete','off');
   const button=document.createElement('button');button.type='button';button.className='secondary supplier-add-link';button.dataset.supplierAdd=id;button.textContent='+ Add supplier';button.hidden=!ready()||!snapshot.can_add;input.insertAdjacentElement('afterend',button);
  }
 }
 function renderReport(){const box=$('bwcSupplierReportData');if(!box)return;const d=directory(),rows=verifiedRows();
  if(filters.supplier&&!d.all.has(filters.supplier)&&filters.supplier!=='__unassigned')filters.supplier='';
  html($('bwcSupplierFilter'),options(d.masters,d.canonical(filters.supplier),true)+'<option value="__unassigned"'+(filters.supplier==='__unassigned'?' selected':'')+'>Unassigned supplier</option>');
  $('bwcSupplierFilter').value=d.canonical(filters.supplier)||'';$('bwcSupplierMonth').value=filters.month;
  const years=[...new Set([filters.year,...(rows||[]).map(r=>String(r.date).slice(0,4))])].filter(Boolean).sort().reverse();
  html($('bwcSupplierYear'),'<option value="">All years</option>'+years.map(y=>'<option value="'+E(y)+'"'+(y===filters.year?' selected':'')+'>'+E(y)+'</option>').join(''));$('bwcSupplierYear').value=filters.year;
  text($('bwcSupplierBranch'),'Active branch: '+(localStorage.getItem('bwc-active-branch-name')||context().branch)+' · independent of the expense-register filters');
  text($('bwcSupplierReportTitle'),filters.supplier==='__unassigned'?'Unassigned supplier':d.all.get(d.canonical(filters.supplier))?.name||'All suppliers');
  if(!ready()){html(box,'<p class="supplier-note">'+E(loading?'Loading the verified supplier list…':loadError||'Connecting supplier directory…')+'</p>');return;}
  if(!rows){html(box,'<p class="supplier-note">'+E(purchaseLoading?'Loading the complete online purchase list…':purchaseError||'Open or refresh this report to load purchases. No incomplete total is shown.')+'</p>');return;}
  try{const m=R.model(rows,snapshot,{...filters,branch:context().branch});html(box,'<div class="supplier-stats"><div><small>Total purchases</small><b>'+R.money(m.total)+'</b></div><div><small>Purchase lines</small><b>'+m.rows.length+'</b></div><div><small>Item groups</small><b>'+m.groups.length+'</b></div></div>'+(m.rows.length?R.groupsHtml(m,snapshot):'<p class="supplier-empty">No recorded purchases for this supplier and period.</p>'));}catch(error){html(box,'<p class="supplier-error">'+E(error.message)+'</p>');}
 }
 function render(){attach();const d=directory(),active=ready()?d.masters.filter(s=>!s.archived):[];
  html($('bwcSupplierChoices'),active.map(s=>'<option value="'+E(s.name)+'">'+(s.priority?'Regular supplier':'')+'</option>').join(''));
  document.querySelectorAll('[data-supplier-add]').forEach(b=>{b.hidden=!ready()||!snapshot.can_add;});
  status(loading?'Loading suppliers…':loadError?'Supplier list unavailable. Refresh to retry.':snapshot?active.length+' active suppliers · this branch':'Connecting suppliers…');
  renderReport();if($('bwcSupplierManager')?.open)renderManager();
 }
 function dialog(id,title){let el=$(id);if(!el){el=document.createElement('dialog');el.id=id;el.className='supplier-dialog';el.setAttribute('aria-label',title);el.addEventListener('cancel',e=>{if(busy)e.preventDefault();});document.body.append(el);}el.innerHTML='<div class="supplier-dialog-head"><h2>'+E(title)+'</h2><button type="button" class="secondary" data-supplier-close="'+id+'">Close</button></div><div class="supplier-dialog-body"></div>';return el;}
 function closeDialogs(){for(const id of ['bwcSupplierEdit','bwcSupplierLink','bwcSupplierConfirm','bwcSupplierManager'])if($(id)?.open)$(id).close();}
 function manager(){let el=$('bwcSupplierManager');if(!el){el=dialog('bwcSupplierManager','Supplier master list');el.querySelector('.supplier-dialog-body').innerHTML='<div class="supplier-search"><input id="bwcSupplierSearch" aria-label="Search suppliers" placeholder="Search supplier names"><button class="primary" type="button" data-supplier-add="manager">Add Supplier</button></div><p class="supplier-note">Directory for the active branch. Existing receipt names remain unchanged. Only the owner can rename, archive or link suppliers.</p><label class="supplier-check"><input id="bwcSupplierArchived" type="checkbox">Show archived / linked names</label><div id="bwcSupplierReviewHint"></div><div id="bwcSupplierList"></div><button type="button" class="secondary" id="bwcSupplierMore">Show more suppliers</button>';
   $('bwcSupplierSearch').oninput=()=>{shown=30;renderManager();};$('bwcSupplierArchived').onchange=()=>{shown=30;renderManager();};$('bwcSupplierMore').onclick=()=>{shown+=30;renderManager();};
  }renderManager();if(!el.open)el.showModal();}
 function renderManager(){if(!$('bwcSupplierList'))return;const d=directory(),q=R.key($('bwcSupplierSearch').value),include=$('bwcSupplierArchived').checked;
  const aliases=s=>[s.name,...(snapshot?.aliases||[]).filter(a=>a.supplier_id===s.id).map(a=>a.original_name)];
  const list=[...d.all.values()].filter(s=>(include||!s.archived&&!s.merged_into)&&aliases(s).some(n=>R.key(n).includes(q))).sort((a,b)=>Number(b.priority)-Number(a.priority)||a.name.localeCompare(b.name));
  const can=ready()&&snapshot.can_manage;const pairs=ready()?R.candidates(snapshot):[];
  html($('bwcSupplierReviewHint'),pairs.length?'<div class="supplier-warning">Possible name matches (not merged): '+pairs.slice(0,5).map(p=>E(p[0].name)+' / '+E(p[1].name)).join('; ')+'. The owner can use “Link names” after checking receipts.</div>':'');
  html($('bwcSupplierList'),!ready()?'<p>'+E(loading?'Loading suppliers…':loadError||'Unavailable')+'</p>':list.length?list.slice(0,shown).map(s=>'<article class="supplier-row"><div><h3>'+E(s.name)+(s.priority?'<span class="supplier-tag">REGULAR</span>':'')+(s.archived?'<span class="supplier-tag">ARCHIVED</span>':'')+'</h3><p>'+E([s.contact,s.phone,s.address].filter(Boolean).join(' · ')||'No contact details added')+'</p>'+(s.merged_into?'<p>Linked to '+E(d.all.get(s.merged_into)?.name)+'</p>':'')+'</div><div class="supplier-row-actions"><button type="button" data-supplier-history="'+E(s.id)+'">View purchases</button>'+(can?(s.merged_into?'<button type="button" data-supplier-unlink="'+E(s.id)+'">Undo link</button>':'<button type="button" data-supplier-edit="'+E(s.id)+'">Edit</button><button type="button" data-supplier-archive="'+E(s.id)+'">'+(s.archived?'Restore':'Archive')+'</button>'+(!s.archived?'<button type="button" data-supplier-link="'+E(s.id)+'">Link names</button>':'')):'')+'</div></article>').join(''):'<p class="supplier-empty">No matching supplier. Add a supplier or change the search.</p>');
  $('bwcSupplierMore').hidden=list.length<=shown;const add=$('bwcSupplierManager').querySelector('[data-supplier-add]');add.hidden=!ready()||!snapshot.can_add;
 }
 async function action(input,errorEl,button){const c=context();if(!ready()||busy)return null;const sig=JSON.stringify([c,input]);let request=requests.get(sig);if(!request){request=crypto.randomUUID();requests.set(sig,request);}busy=true;
  if(errorEl)text(errorEl,'Saving securely…');const parent=button?.closest('dialog');parent?.querySelectorAll('button,input,select,textarea').forEach(el=>el.disabled=true);
  try{const r=await timed(client().rpc('bwc_supplier_action',{p_business:c.business,p_branch:c.branch,p_request:request,p_input:input}));if(!current(c))return null;if(r.error)throw r.error;
   if(r.data?.request_id!==request||!r.data.source_records_unchanged)throw Error('Server confirmation could not be verified.');await load();return r.data;
  }catch(error){if(current(c)&&errorEl)text(errorEl,(error.message||'Save could not be confirmed.')+'\nYour inputs remain. If the response was delayed, retry with these same inputs to check the same request.');return null;
  }finally{busy=false;parent?.querySelectorAll('button,input,select,textarea').forEach(el=>el.disabled=false);}
 }
 function edit(id,field){if(!ready())return;const s=directory().all.get(id);if(s&&!snapshot.can_manage||!s&&!snapshot.can_add)return;origin=field||'';const el=dialog('bwcSupplierEdit',s?'Edit supplier':'Add supplier');const initial=s?.name||(field&&$(field)?.value)||'';
  el.querySelector('.supplier-dialog-body').innerHTML='<form id="bwcSupplierForm"><label>Supplier name<input name="name" required minlength="2" maxlength="120" value="'+E(initial)+'"></label><div class="supplier-grid"><label>Contact person (optional)<input name="contact" maxlength="250" value="'+E(s?.contact||'')+'"></label><label>Phone (optional)<input name="phone" maxlength="250" value="'+E(s?.phone||'')+'"></label></div><label>Address (optional)<input name="address" maxlength="500" value="'+E(s?.address||'')+'"></label><label class="supplier-check"><input name="priority" type="checkbox"'+(s?.priority?' checked':'')+'>Pin as a regular supplier</label><p class="supplier-note">Renaming keeps the old spelling as an alias. Original expense and PO records will not be rewritten.</p><p id="bwcSupplierEditError" class="supplier-error" role="status"></p><div class="supplier-dialog-actions"><button class="primary" type="submit">Save supplier</button></div></form>';
  $('bwcSupplierForm').onsubmit=async e=>{e.preventDefault();const f=new FormData(e.target),input={action:s?'edit':'add',name:f.get('name'),contact:f.get('contact'),phone:f.get('phone'),address:f.get('address'),priority:f.has('priority')};if(s){input.id=s.id;input.revision=s.revision;}
   const result=await action(input,$('bwcSupplierEditError'),e.submitter);if(result){if(origin&&$(origin)){$(origin).value=directory().all.get(result.id)?.name||input.name;$(origin).dispatchEvent(new Event('input',{bubbles:true}));$(origin).dispatchEvent(new Event('change',{bubbles:true}));}el.close();status('Supplier saved securely. Existing purchases are unchanged.');}
  };el.showModal();
 }
 function confirmChange(id,kind){if(!ready()||!snapshot.can_manage)return;const s=directory().all.get(id);if(!s)return;const el=dialog('bwcSupplierConfirm',kind==='unlink'?'Undo supplier name link':s.archived?'Restore supplier':'Archive supplier');
  el.querySelector('.supplier-dialog-body').innerHTML='<p><b>'+E(s.name)+'</b></p><p>'+(kind==='unlink'?'Separate this supplier’s original names in reports again.':'Archived suppliers are hidden from new-entry suggestions; historical purchases remain available. Restore makes the supplier selectable again.')+' No purchase, cash or inventory record will be deleted or rewritten.</p><p id="bwcSupplierConfirmError" class="supplier-error" role="status"></p><div class="supplier-dialog-actions"><button type="button" class="primary" id="bwcSupplierConfirmSave">Confirm '+(kind==='unlink'?'undo':s.archived?'restore':'archive')+'</button></div>';
  $('bwcSupplierConfirmSave').onclick=async e=>{const input={action:kind,id:s.id,revision:s.revision};if(kind==='archive')input.archived=!s.archived;const result=await action(input,$('bwcSupplierConfirmError'),e.target);if(result)el.close();};el.showModal();
 }
 function link(id){if(!ready()||!snapshot.can_manage)return;const d=directory(),s=d.all.get(id);if(!s)return;const el=dialog('bwcSupplierLink','Review supplier name link');
  el.querySelector('.supplier-dialog-body').innerHTML='<form id="bwcSupplierLinkForm"><p>Existing name: <b>'+E(s.name)+'</b></p><label>Link purchases to this master supplier<select name="target" required>'+options(d.masters.filter(t=>!t.archived&&t.id!==s.id),'',false)+'</select></label><p class="supplier-warning">Use only when both names are the same supplier. This changes report grouping, not the original receipt wording, dates, quantities or prices. Overall expense totals remain unchanged. The link can be undone.</p><label>Reason / evidence<input name="reason" required minlength="5" maxlength="300" placeholder="e.g., Same supplier verified on receipts"></label><label class="supplier-check"><input name="confirmed" type="checkbox" required>I checked the supplier names and confirm they are the same supplier.</label><p id="bwcSupplierLinkError" class="supplier-error" role="status"></p><div class="supplier-dialog-actions"><button type="submit" class="primary">Confirm supplier link</button></div></form>';
  $('bwcSupplierLinkForm').onsubmit=async e=>{e.preventDefault();const f=new FormData(e.target),t=d.all.get(f.get('target'));if(!t)return;const input={action:'link',id:s.id,revision:s.revision,target:t.id,target_revision:t.revision,confirmed:f.has('confirmed'),reason:f.get('reason')};const result=await action(input,$('bwcSupplierLinkError'),e.submitter);if(result)el.close();};el.showModal();
 }
 document.addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;
  if(b.hasAttribute('data-supplier-manage'))manager();if(b.hasAttribute('data-supplier-refresh')){load();if($('bwcSupplierReport')?.open)loadPurchases();}
  if(b.dataset.supplierClose&&!busy)$(b.dataset.supplierClose)?.close();
  if(b.dataset.supplierAdd)edit('',b.dataset.supplierAdd);if(b.dataset.supplierEdit)edit(b.dataset.supplierEdit);
  if(b.dataset.supplierArchive)confirmChange(b.dataset.supplierArchive,'archive');if(b.dataset.supplierUnlink)confirmChange(b.dataset.supplierUnlink,'unlink');if(b.dataset.supplierLink)link(b.dataset.supplierLink);
  if(b.dataset.supplierHistory){filters.supplier=directory().canonical(b.dataset.supplierHistory);closeDialogs();const nav=document.querySelector('[data-t="expenses"]');nav?.click();setTimeout(()=>{attach();if($('bwcSupplierReport')){$('bwcSupplierReport').open=true;renderReport();$('bwcSupplierReport').scrollIntoView({behavior:'smooth',block:'start'});}},120);}
  if(b.closest('[data-t="expenses"],[data-t="purchaseorders"]'))setTimeout(()=>{attach();load();},160);
 });
 document.addEventListener('change',e=>{const map={bwcSupplierFilter:'supplier',bwcSupplierMonth:'month',bwcSupplierYear:'year'};if(map[e.target.id]){filters[map[e.target.id]]=e.target.value;renderReport();}});
 document.addEventListener('toggle',e=>{if(e.target.id==='bwcSupplierReport'&&e.target.open)loadPurchases();},true);
 document.addEventListener('bwc:branch-ready',()=>{++version;++purchaseVersion;purchaseRows=null;purchaseScope='';purchaseLoading=false;purchaseError='';snapshot=null;scope='';loading=false;loadError='';filters.supplier='';closeDialogs();if($('bwcSupplierReport'))$('bwcSupplierReport').open=false;render();load();});
 document.addEventListener('bwc:expenses-loaded',()=>{if($('bwcSupplierReport')?.open)loadPurchases();load();});
 document.addEventListener('bwc:expense-table-rendered',()=>{attach();renderReport();});
 window.addEventListener('online',()=>{load();if($('bwcSupplierReport')?.open)loadPurchases();});
 new MutationObserver(()=>{if(!timer)timer=setTimeout(()=>{timer=0;attach();},100);}).observe(document.documentElement,{childList:true,subtree:true});
 function start(){attach();if(!client()||!context().business||!context().branch){setTimeout(start,500);return;}load();}
 start();
})();
