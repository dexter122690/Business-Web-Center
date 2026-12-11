/* Online expense adapter. Keeps expense records in Supabase for the active business and branch. */
(function(){
  var db=null,businessId='',userId='',online=false,key='15m-recovery-expenses',editingExpenseId='',catalog=[],loadVersion=0,pendingExpenseDeletes={},savingReceipt=false;
  function activeBranchId(){return localStorage.getItem('bwc-active-branch')||'main'}
  function branchCacheKey(){return key+':'+(businessId||localStorage.getItem('bwc-active-business')||'pending')+':'+activeBranchId()}
  function setExpenseLoading(loading){var view=document.getElementById('expenses');if(!view)return;view.classList.toggle('bwc-expenses-loading',!!loading);view.setAttribute('aria-busy',loading?'true':'false')}
  function installLoadingStyle(){if(document.getElementById('bwc-expenses-loading-style'))return;var style=document.createElement('style');style.id='bwc-expenses-loading-style';style.textContent='#expenses.bwc-expenses-loading{visibility:hidden!important;pointer-events:none!important;min-height:360px}';document.head.appendChild(style)}
  function message(text){var box=document.getElementById('expenseOnlineStatus');if(!box){box=document.createElement('div');box.id='expenseOnlineStatus';box.className='notice';var view=document.getElementById('expenses');if(view)view.insertBefore(box,view.firstChild)}if(box)box.textContent=text}
  function clearExpenseBrowserCache(){var historyKey='15m-replica-data-snapshots',remove=[];for(var i=0;i<localStorage.length;i++){var name=localStorage.key(i);if(name&&name.indexOf(key+':')===0)remove.push(name)}remove.forEach(function(name){localStorage.removeItem(name)});try{var history=JSON.parse(localStorage.getItem(historyKey)||'[]');history=history.slice(-3);history.forEach(function(item){if(item&&item.state)delete item.state[key];if(item)item.signature=''});localStorage.setItem(historyKey,JSON.stringify(history))}catch(error){localStorage.removeItem(historyKey)}}
  function cache(rows){var current=rows||[],saved=JSON.stringify(current);window.__bwcOnlineExpenses=current;try{localStorage.setItem(key,saved);return true}catch(error){clearExpenseBrowserCache();try{localStorage.setItem(key,saved);return true}catch(retryError){console.warn('Expense browser cache unavailable:',retryError.message);return false}}}
  function map(row){return {id:'expense-'+row.id,remoteId:row.id,date:row.expense_date,supplier:row.supplier_name||'',receiptNumber:row.receipt_number||'',category:row.category,description:row.description,amount:Number(row.unit_amount||0),quantity:Number(row.quantity||1),payment:row.cash_fund_name||row.payment_method||'',paymentSource:row.payment_method||'',reference:row.reference_number||'',remarks:row.remarks||'',branchId:row.branch_id||'',invoiceWriteoffId:row.invoice_writeoff_id||''}}
  async function resolveBusiness(){
    var session=await db.auth.getSession(),user=session.data&&session.data.session&&session.data.session.user;if(!user)return null;userId=user.id;
    var memberships=await db.from('business_memberships').select('business_id,businesses!inner(id,name,status)').eq('user_id',user.id).eq('status','active');
    var saved=localStorage.getItem('bwc-active-business'),activeRows=(memberships.data||[]).filter(function(row){return row.businesses&&row.businesses.status==='active'}),active=activeRows.find(function(row){return row.business_id===saved})||activeRows[0];if(active){localStorage.setItem('bwc-active-business',active.business_id);localStorage.setItem('bwc-active-business-name',active.businesses.name);return active.business_id}
    var own=await db.from('businesses').select('id,name').eq('created_by',user.id).order('created_at',{ascending:true}).limit(2);if(own.data&&own.data.length===1){localStorage.setItem('bwc-active-business',own.data[0].id);localStorage.setItem('bwc-active-business-name',own.data[0].name);return own.data[0].id}
    return null;
  }
  function publishLoadState(status,error){window.__bwcExpenseLoadState={status:status,businessId:businessId||localStorage.getItem('bwc-active-business')||'',branchId:activeBranchId(),error:error||''};document.dispatchEvent(new Event('bwc:expense-load-state'))}
  async function readExpenseRows(client,business,branch,isCurrent){
    var rows=[],seen=new Set(),expected=null,pageSize=500,offset=0;
    while(true){
      if(!isCurrent())return null;
      var result=await client.from('expenses').select('*',{count:'exact'}).eq('business_id',business).eq('branch_id',branch)
        .order('expense_date',{ascending:false}).order('created_at',{ascending:false}).order('id',{ascending:false}).range(offset,offset+pageSize-1);
      if(!isCurrent())return null;
      if(result.error)throw result.error;
      if(!Number.isInteger(result.count)||result.count<0)throw new Error('The complete expense count could not be verified. Please retry.');
      if(expected===null)expected=result.count;
      if(result.count!==expected)throw new Error('Expenses changed while loading. Please retry to get a complete list.');
      var page=result.data||[];
      page.forEach(function(row){if(!row.id||seen.has(row.id))throw new Error('Expenses changed while loading. Please retry.');seen.add(row.id);rows.push(row)});
      if(rows.length===expected)return rows;
      if(!page.length||rows.length>expected)throw new Error('The complete expense list could not be loaded. Please retry.');
      // Advance by the actual response length, even if the server uses a lower page limit.
      offset+=page.length;
    }
  }
  async function loadRemote(){
    var version=++loadVersion,branchId=activeBranchId(),requestedBusiness=businessId;
    function current(){return version===loadVersion&&branchId===activeBranchId()&&requestedBusiness===(localStorage.getItem('bwc-active-business')||'')}
    setExpenseLoading(true);publishLoadState('loading');
    try{
      if(!requestedBusiness||requestedBusiness!==(localStorage.getItem('bwc-active-business')||''))throw new Error('The business changed. Please reload the workspace.');
      var rows=await readExpenseRows(db,requestedBusiness,branchId,current);
      if(rows===null||!current())return;
      cache(rows.map(map));
      /* Loading or filtering must never create, change, or remove cash. */
      publishLoadState('ready');
      message('Online expense records are active for '+(localStorage.getItem('bwc-active-business-name')||'this business')+'.');
      document.dispatchEvent(new Event('bwc:expenses-loaded'));
      setTimeout(function(){if(!current())return;ensureFields();setupSkuPickers();enhanceTable();decorateExpenseTable();setExpenseLoading(false)},320);
    }catch(error){
      if(version===loadVersion){publishLoadState('error',error&&error.message||'Please retry.');message('Online expenses could not load: '+(error&&error.message||'Please retry.'));}
    }finally{if(version===loadVersion)setTimeout(function(){if(version===loadVersion)setExpenseLoading(false)},900)}
  }
  function value(id){var el=document.getElementById(id);return el?el.value.trim():''}
  function normalize(v){return String(v||'').trim().toLowerCase()}
  function setCategory(select,value){if(!select||!value)return;var found=Array.prototype.some.call(select.options,function(option){return option.value===value});if(!found){var option=document.createElement('option');option.value=value;option.textContent=value;select.appendChild(option)}select.value=value}
  function setupSkuPicker(inputId,categoryId,listId){var input=document.getElementById(inputId);if(!input)return;var list=document.getElementById(listId);if(!list){list=document.createElement('datalist');list.id=listId;document.body.appendChild(list)}list.innerHTML='';var labels={};catalog.forEach(function(item){var label=item.sku+' - '+item.item_name+(item.unit?' ('+item.unit+')':'');labels[label]=item;var option=document.createElement('option');option.value=label;list.appendChild(option)});input.setAttribute('list',listId);input.setAttribute('autocomplete','off');input.setAttribute('placeholder',catalog.length?'Type SKU or item name, e.g. PTN-THIN':input.getAttribute('placeholder')||'Item / description');if(input.dataset.skuPicker==='1')return;input.dataset.skuPicker='1';var category=document.getElementById(categoryId);function match(typed){return labels[typed]||catalog.find(function(item){return normalize(item.sku)===normalize(typed)||normalize(item.item_name)===normalize(typed)})}function choose(){var item=match(input.value);if(!item)return;input.value=item.item_name;input.dataset.sku=item.sku;input.dataset.catalogName=item.item_name;setCategory(category,item.category)}input.addEventListener('change',choose);input.addEventListener('input',function(){var item=match(input.value);if(item&&normalize(input.value)===normalize(item.item_name)){input.dataset.sku=item.sku;input.dataset.catalogName=item.item_name;setCategory(category,item.category)}else if(input.dataset.sku&&normalize(input.value)!==normalize(input.dataset.catalogName)){delete input.dataset.sku;delete input.dataset.catalogName}})}
  function setupSkuPickers(){setupSkuPicker('receiptItemDescription','receiptItemCategory','expenseReceiptSkuOptions');setupSkuPicker('exDescription','exType','expenseQuickSkuOptions');setupSkuPicker('expenseEditDescription','expenseEditCategory','expenseEditSkuOptions')}
  function activeBranch(){return localStorage.getItem('bwc-active-branch')||''}
  function cashAccount(payment){var text=String(payment||'').replace(/\s+/g,' ').trim().toLowerCase();return text==='cib'?'CIB':text==='petty cash'?'Petty Cash':''}
  async function recordCashOut(payment,date,amount,source,reference,notes){var account=cashAccount(payment),branchId=activeBranch();if(!account)return true;if(!branchId||!db||!businessId)return false;var payload={cash_account:account,direction:'Out',amount:Number(amount||0),transaction_date:date||new Date().toISOString().slice(0,10),reference_number:reference||null,notes:notes||null},found=await db.from('cash_transactions').select('id,amount,cash_account,direction,transaction_date,reference_number,notes').eq('business_id',businessId).eq('branch_id',branchId).eq('source_key',source).limit(1);if(found.error)return false;if(found.data&&found.data.length){var current=found.data[0];if(Number(current.amount||0)!==payload.amount||current.cash_account!==payload.cash_account||current.direction!==payload.direction||current.transaction_date!==payload.transaction_date||String(current.reference_number||'')!==String(payload.reference_number||'')||String(current.notes||'')!==String(payload.notes||'')){var corrected=await db.from('cash_transactions').update(payload).eq('id',current.id).eq('business_id',businessId).eq('branch_id',branchId);if(corrected.error){console.warn('Cash control correction failed',corrected.error.message);return false}document.dispatchEvent(new Event('bwc:cash-updated'))}return true}var result=await db.from('cash_transactions').insert(Object.assign({business_id:businessId,branch_id:branchId,source_key:source,created_by:userId},payload));if(result.error){console.warn('Cash movement could not be saved',result.error.message);return false}document.dispatchEvent(new Event('bwc:cash-updated'));return true}
  function expenseDatabaseId(row){var id=row&&row.remoteId||row&&row.id||'';id=String(id||'');return id.indexOf('expense-')===0?id.slice(8):id}
  function cashSourceForExpense(row){var receiptNo=String(row.receipt_number||row.receiptNumber||'').trim(),remarks=String(row.remarks||''),id=expenseDatabaseId(row);if(remarks==='Manual receipt line entry'&&id)return 'receipt-line:'+id;if(remarks==='Manual multi-item receipt entry'&&receiptNo&&receiptNo!=='0')return 'receipt:'+(row.supplier_name||row.supplier||'')+'|'+receiptNo+'|'+(row.expense_date||row.date||'');if(/^Petty Cash expense with receipt$/i.test(remarks))return 'petty-expense:'+id;if(/^CIB expense with receipt$/i.test(remarks))return 'cib-expense:'+id;return 'expense:'+id}
  function cashSourceCandidates(row){var sources=[],canonical=cashSourceForExpense(row);if(canonical)sources.push(canonical);var id=expenseDatabaseId(row),displayId=String(row&&row.id||''),receiptNo=String(row.receipt_number||row.receiptNumber||'').trim(),date=row.expense_date||row.date||'',supplier=row.supplier_name||row.supplier||'',remarks=String(row.remarks||'');if(id){['expense:','receipt-line:','petty-expense:','cib-expense:'].forEach(function(prefix){[id,displayId].forEach(function(value){if(!value)return;var key=prefix+value;if(sources.indexOf(key)<0)sources.push(key)})});if((remarks==='Manual multi-item receipt entry'||remarks==='Manual receipt line entry')&&receiptNo&&receiptNo!=='0'){var legacyReceipt='receipt:'+supplier+'|'+receiptNo+'|'+date;if(sources.indexOf(legacyReceipt)<0)sources.push(legacyReceipt)}}return sources}
  /* A manual receipt has one cash-out shared by all its item lines. When one
     line is removed, recalculate that shared cash-out immediately; when the
     last line is removed, remove the cash-out so the fund is restored. */
  async function syncReceiptCashAfterChange(item){
    var source=cashSourceForExpense(item||{});if(source.indexOf('receipt:')!==0)return true;
    var supplier=item.supplier_name||item.supplier||'',receipt=item.receipt_number||item.receiptNumber||'',date=item.expense_date||item.date||'',branchId=activeBranch();
    if(!supplier||!receipt||!date||!branchId)return false;
    var found=await db.from('expenses').select('quantity,unit_amount,payment_method,remarks').eq('business_id',businessId).eq('branch_id',branchId).eq('supplier_name',supplier).eq('receipt_number',receipt).eq('expense_date',date);
    if(found.error){alert('The remaining receipt items could not be checked. '+found.error.message);return false}
    var lines=(found.data||[]).filter(function(row){return row.remarks==='Manual multi-item receipt entry'}),cashLines=lines.filter(function(row){return !!cashAccount(row.payment_method)}),accounts={};
    cashLines.forEach(function(row){accounts[cashAccount(row.payment_method)]=true});
    var accountNames=Object.keys(accounts),payment=accountNames[0],total=cashLines.reduce(function(sum,row){return sum+Number(row.quantity||1)*Number(row.unit_amount||0)},0);
    if(accountNames.length>1){console.warn('Receipt has more than one cash account; cash movement was not changed.');return false}
    if(!cashLines.length)return removeCashSource(source);
    return recordCashOut(payment,date,total,source,receipt,'Receipt expense payment');
  }
  async function removeCashSource(source){var branchId=activeBranch();if(!source||!branchId)return true;var sources=Array.isArray(source)?source:[source],result=await db.from('cash_transactions').delete().eq('business_id',businessId).eq('branch_id',branchId).in('source_key',sources);if(result.error){alert('The linked cash movement could not be removed: '+result.error.message);return false}document.dispatchEvent(new Event('bwc:cash-updated'));return true}
  async function syncMissingReceiptCashMovements(rows){var branchId=activeBranch();if(!branchId||!rows.length)return;var candidates={},desired={},receipts={},receiptAlternatives={};rows.forEach(function(row){var source,amount=Number(row.quantity||1)*Number(row.unit_amount||0),receiptNo=String(row.receipt_number||'').trim(),isReceipt=row.remarks==='Manual multi-item receipt entry'&&receiptNo&&receiptNo!=='0';if(isReceipt){source=cashSourceForExpense(row);candidates[source]=true;if(!receipts[source])receipts[source]={date:row.expense_date,total:0,reference:receiptNo,accounts:{}};var account=cashAccount(row.payment_method);if(account){receipts[source].accounts[account]=true;receipts[source].payment=account;receipts[source].total+=amount}return}source=cashSourceForExpense(row);candidates[source]=true;if(cashAccount(row.payment_method)){desired[source]={payment:row.payment_method,date:row.expense_date,total:amount,reference:row.reference_number||row.receipt_number,notes:row.description||'Expense payment'};if(receiptNo&&receiptNo!=='0')receiptAlternatives[source]='receipt:'+(row.supplier_name||row.supplier||'')+'|'+receiptNo+'|'+(row.expense_date||row.date||'')}});Object.keys(receipts).forEach(function(source){var item=receipts[source];if(Object.keys(item.accounts).length===1)desired[source]={payment:item.payment,date:item.date,total:item.total,reference:item.reference,notes:'Receipt expense payment'}});Object.keys(receiptAlternatives).forEach(function(source){candidates[receiptAlternatives[source]]=true});Object.keys(desired).forEach(function(source){candidates[source]=true});var sources=Object.keys(candidates);if(!sources.length)return;var existing=await db.from('cash_transactions').select('id,source_key,amount,cash_account,direction,transaction_date,reference_number,notes').eq('business_id',businessId).eq('branch_id',branchId).in('source_key',sources);if(existing.error)return;var saved={};(existing.data||[]).forEach(function(row){saved[row.source_key]=row});var missing=[],updates=[],removals=[];sources.forEach(function(source){var item=desired[source],current=saved[source],receiptSource=receiptAlternatives[source],receiptRecord=receiptSource&&saved[receiptSource];if(receiptRecord&&item&&receiptRecord.direction==='Out'&&receiptRecord.cash_account===cashAccount(item.payment)&&receiptRecord.transaction_date===item.date&&Number(receiptRecord.amount||0)===Number(item.total)){if(current)removals.push(current.id);return}if(!item){if(current)removals.push(current.id);return}var payload={cash_account:cashAccount(item.payment),direction:'Out',amount:item.total,transaction_date:item.date,reference_number:item.reference||null,notes:item.notes||null};if(!current){missing.push(Object.assign({business_id:businessId,branch_id:branchId,source_key:source,created_by:userId},payload));return}if(Number(current.amount||0)!==Number(item.total)||current.cash_account!==payload.cash_account||current.direction!==payload.direction||current.transaction_date!==payload.transaction_date||String(current.reference_number||'')!==String(payload.reference_number||'')||String(current.notes||'')!==String(payload.notes||''))updates.push({id:current.id,payload:payload})});var changed=false;if(missing.length){var added=await db.from('cash_transactions').insert(missing);if(added.error){message('Cash records need a refresh: '+added.error.message);return}changed=true}for(var i=0;i<updates.length;i++){var updated=await db.from('cash_transactions').update(updates[i].payload).eq('id',updates[i].id).eq('business_id',businessId).eq('branch_id',branchId);if(updated.error){message('Cash records need a refresh: '+updated.error.message);return}changed=true}if(removals.length){var removed=await db.from('cash_transactions').delete().eq('business_id',businessId).eq('branch_id',branchId).in('id',removals);if(removed.error){message('Cash records need a refresh: '+removed.error.message);return}changed=true}if(changed)document.dispatchEvent(new Event('bwc:cash-updated'))}
  function ensureFields(){var description=document.getElementById('exDescription');if(!description||document.getElementById('exSupplier'))return;var label=description.closest('label');if(!label)return;label.insertAdjacentHTML('beforebegin','<label>Supplier name<input id="exSupplier" placeholder="Optional"></label><label>Receipt number<input id="exReceipt" placeholder="Optional"></label>')}
  function visibleExpenses(){var rows=Array.isArray(window.__bwcOnlineExpenses)?window.__bwcOnlineExpenses:[];if(!rows.length)try{rows=JSON.parse(localStorage.getItem(key)||'[]')}catch(e){}var month=(document.getElementById('exMonth')||{}).value||'',year=(document.getElementById('exYear')||{}).value||'';return rows.filter(function(item){var date=new Date(item.date+'T00:00:00');return(!month||date.getMonth()===Number(month))&&(!year||String(date.getFullYear())===String(year))})}
  function isLinked(item){var reference=String(item&&item.reference||''),receipt=String(item&&item.receiptNumber||''),payment=String(item&&item.payment||'');return /^(CIB expense|Petty Cash expense)$/i.test(reference)||/^PAYSLIP/i.test(reference)||/^PAYSLIP/i.test(receipt)||/^(CIB|Petty Cash)$/i.test(payment)}
  function refreshExpenseScreen(options){document.dispatchEvent(new CustomEvent('bwc:expense-records-changed',{detail:options||{}}));setTimeout(decorateExpenseTable,180)}
  function decorateExpenseTable(){
    var table=document.querySelector('#expenseReceiptTable table,#exTable table');if(!table||table.dataset.onlineExpenseActions)return;
    var shown=visibleExpenses(),byId=new Map();allExpenses().forEach(function(item){byId.set(String(item.remoteId||item.id||''),item)});
    var heading=table.querySelector('thead tr');if(!heading)return;
    var actionHead=document.createElement('th');actionHead.textContent='Action';heading.appendChild(actionHead);
    Array.prototype.forEach.call(table.querySelectorAll('tbody tr'),function(row,index){
      // Filtered rows must use their stable record ID, never their new display position.
      var recordId=row.getAttribute('data-expense-record-id'),item=recordId!==null?byId.get(recordId):(table.dataset.expenseCategoryView?null:shown[index]),cell=document.createElement('td');
      if(!item||!item.remoteId){cell.textContent='-'}
      else if(item.invoiceWriteoffId){cell.innerHTML='<small>Protected audit record</small>'}
      else{
        var actions=document.createElement('div');actions.className='actions';
        ['Edit','Void'].forEach(function(label){var button=document.createElement('button');button.type='button';button.className='secondary';button.textContent=label;button.setAttribute(label==='Edit'?'data-edit-expense':'data-delete-expense',item.remoteId);actions.appendChild(button)});
        cell.appendChild(actions);
      }
      row.appendChild(cell);
    });
    table.dataset.onlineExpenseActions='1';
  }
  function editorInput(id,label,type){return '<label>'+label+'<input id="'+id+'" type="'+(type||'text')+'"></label>'}
  function renderEditor(item){var old=document.getElementById('expenseOnlineEditor');if(old)old.remove();var table=document.getElementById('expenseReceiptTable');if(!table)return;var categorySelect=document.getElementById('receiptItemCategory'),categories=categorySelect?categorySelect.innerHTML:'<option>Other</option>';var card=document.createElement('div');card.id='expenseOnlineEditor';card.className='card';card.style.marginBottom='14px';card.innerHTML='<div class="k">Edit expense</div><h2>Correct recorded expense</h2><p class="muted">Changes update this expense and Dashboard reporting for the selected branch.</p><div class="formgrid">'+editorInput('expenseEditDate','Date *','date')+editorInput('expenseEditSupplier','Supplier name')+editorInput('expenseEditReceipt','Receipt number')+editorInput('expenseEditDescription','Item / service *')+'<label>Category<select id="expenseEditCategory">'+categories+'</select></label>'+editorInput('expenseEditQuantity','Quantity *','number')+editorInput('expenseEditAmount','Unit amount (PHP) *','number')+'<label>Mode of payment<select id="expenseEditPayment"><option>Cash</option><option>CIB</option><option>Petty Cash</option><option>Authorized Manager</option><option>Bank transfer</option><option>GCash</option><option>Maya</option><option>Check</option></select></label></div><label style="display:block;margin-top:12px">Reference / note<input id="expenseEditReference"></label><div class="actions" style="margin-top:14px"><button type="button" class="primary" data-save-expense-edit="1">Save changes</button><button type="button" class="secondary" data-cancel-expense-edit="1">Cancel</button></div>';table.closest('.card').insertAdjacentElement('beforebegin',card);var set=function(id,val){var el=document.getElementById(id);if(el)el.value=val==null?'':val};set('expenseEditDate',item.date);set('expenseEditSupplier',item.supplier);set('expenseEditReceipt',item.receiptNumber);set('expenseEditDescription',item.description);set('expenseEditCategory',item.category||'Other');set('expenseEditQuantity',item.quantity||1);set('expenseEditAmount',item.amount||0);set('expenseEditPayment',item.paymentSource||item.payment||'Cash');if(window.BWCFunds&&window.BWCFunds.enabled()){var source=document.getElementById('expenseEditPayment');source.innerHTML=window.BWCFunds.options(item.paymentSource||item.payment||'',true);}set('expenseEditReference',item.reference);setupSkuPickers();card.scrollIntoView({behavior:'smooth',block:'nearest'})}
  function allExpenses(){var rows=Array.isArray(window.__bwcOnlineExpenses)?window.__bwcOnlineExpenses:null;if(!rows)try{rows=JSON.parse(localStorage.getItem(key)||'[]')}catch(error){rows=[]}return (rows||[]).filter(function(row){return !row.branchId||row.branchId===activeBranchId()})}
  async function findExpense(id){
    var item=allExpenses().find(function(row){return String(row.remoteId)===String(id)});
    if(item)return item;
    if(!db||!businessId||!id)return null;
    var query=db.from('expenses').select('*').eq('id',id).eq('business_id',businessId),branchId=activeBranch();
    if(branchId)query=query.eq('branch_id',branchId);
    var result=await query.maybeSingle();
    if(result.error||!result.data)return null;
    item=map(result.data);var rows=allExpenses();rows.unshift(item);cache(rows);return item
  }
  async function startEdit(id){
    var item=await findExpense(id);
    if(!item){alert('This expense record could not be found for the selected branch. Please refresh Expenses and try again.');return false}
    editingExpenseId=item.remoteId;
    var tab=document.querySelector('[data-t="expenses"]');if(tab&&!document.getElementById('expenses').classList.contains('active'))tab.click();
    setTimeout(function(){renderEditor(item)},120);
    return true
  }
  function closeEditor(){editingExpenseId='';var card=document.getElementById('expenseOnlineEditor');if(card)card.remove()}
  async function saveEdit(){if(!editingExpenseId)return;var original=await findExpense(editingExpenseId),date=value('expenseEditDate'),description=value('expenseEditDescription'),quantity=Number(value('expenseEditQuantity'))||0,amount=Number(value('expenseEditAmount'))||0;if(!date||!description||quantity<1||amount<0){alert('Enter the date, item / service, a quantity of at least 1, and the unit amount.');return}if(original&&original.remarks==='Manual multi-item receipt entry'){alert('This is a legacy shared receipt. It is protected from financial edits because changing one item could change another item’s cash record. Record a documented cash adjustment instead.');return}var branchId=localStorage.getItem('bwc-active-branch'),payload={expense_date:date,supplier_name:value('expenseEditSupplier')||null,receipt_number:value('expenseEditReceipt')||null,description:description,category:value('expenseEditCategory')||'Other',quantity:quantity,unit_amount:amount,payment_method:value('expenseEditPayment')||null,reference_number:value('expenseEditReference')||null};message('Saving expense and linked cash securely...');var result=await db.rpc('update_expense_with_cash',{p_expense_id:editingExpenseId,p_business_id:businessId,p_branch_id:branchId,p_expense_date:payload.expense_date,p_supplier_name:payload.supplier_name,p_receipt_number:payload.receipt_number,p_description:payload.description,p_category:payload.category,p_quantity:payload.quantity,p_unit_amount:payload.unit_amount,p_payment_method:payload.payment_method,p_reference_number:payload.reference_number});if(result.error){alert('The expense was not changed: '+result.error.message);return}closeEditor();await loadRemote();refreshExpenseScreen();alert('Expense and linked cash movement were updated.')}
  function voidExpensePanel(id,item){
    if(document.getElementById('expenseVoidPanel'))return;
    var isFund=String((item||{}).paymentSource||'').indexOf('Fund:')===0,payment=isFund?String(item.payment||'Selected fund').replace(/[&<>]/g,''):cashAccount((item||{}).payment||((item||{}).payment_method)),total=Number((item||{}).quantity||1)*Number((item||{}).amount||0),card=document.createElement('div'),description=String((item||{}).description||'this expense').replace(/[&<>]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;'}[c]});
    card.id='expenseVoidPanel';card.style.cssText='position:fixed;z-index:9999;left:50%;top:50%;transform:translate(-50%,-50%);max-width:500px;width:calc(100% - 32px);padding:22px;background:#fff;border:1px solid #e4c8bd;border-radius:14px;box-shadow:0 18px 46px rgba(0,0,0,.22);font-family:inherit';
    card.innerHTML='<h3 style="margin:0 0 10px">Void expense record</h3><p style="margin:0 0 8px"><strong>'+description+'</strong> — '+total.toLocaleString('en-PH',{style:'currency',currency:'PHP'})+'</p><p style="margin:0 0 18px">'+(payment?'This expense is linked to '+payment+'. Choose how its cash movement must be handled.':'This is an Authorized Manager expense. It has no CIB or Petty Cash movement to reverse.')+'</p><div data-void-choices></div><div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px"><button type="button" data-void-cancel>Cancel</button></div>';
    document.body.appendChild(card);var choices=card.querySelector('[data-void-choices]');
    if(isFund){choices.innerHTML='<button type="button" data-void-reverse>Void and restore '+payment+'</button><p>The amount will be returned to this fund. Use this only when the payment is cancelled or refunded, not when cash remains spent.</p>';choices.querySelector('[data-void-reverse]').onclick=function(){card.remove();deleteExpense(id,'REVERSE','')};
    }else if(payment){choices.innerHTML='<button type="button" data-void-reverse style="background:#ff4d1a;color:#fff;border:0;border-radius:7px;padding:9px 14px;font-weight:700">Void and reverse '+payment+'</button> <button type="button" data-void-keep>Void record; keep cash spent</button><div data-void-reason style="display:none;margin-top:12px"><label>Reason cash remains spent <input data-void-reason-input type="text" style="width:100%;margin-top:5px" maxlength="300"></label><button type="button" data-void-keep-save style="margin-top:8px">Confirm void; keep cash</button></div>';
      choices.querySelector('[data-void-reverse]').onclick=function(){card.remove();deleteExpense(id,'REVERSE','')};
      choices.querySelector('[data-void-keep]').onclick=function(){card.querySelector('[data-void-reason]').style.display='block'};
      choices.querySelector('[data-void-keep-save]').onclick=function(){var reason=card.querySelector('[data-void-reason-input]').value.trim();if(!reason){alert('Enter why the cash remains spent.');return}card.remove();deleteExpense(id,'KEEP',reason)};
    }else{choices.innerHTML='<button type="button" data-void-reverse style="background:#ff4d1a;color:#fff;border:0;border-radius:7px;padding:9px 14px;font-weight:700">Void expense</button><p style="margin:10px 0 0;font-size:12px">The record leaves the active expense list and remains in the protected audit history.</p>';choices.querySelector('[data-void-reverse]').onclick=function(){card.remove();deleteExpense(id,'REVERSE','')}}
    card.querySelector('[data-void-cancel]').onclick=function(){card.remove()};
  }
  async function deleteExpense(id,decision,keepReason){
    if(!id||pendingExpenseDeletes[id])return;
    var item=await findExpense(id);
    if(!decision){voidExpensePanel(id,item);return}
    if(['REVERSE','KEEP'].indexOf(decision)<0)return;if(decision==='KEEP'&&!String(keepReason||'').trim()){alert('Enter why the cash remains spent.');return}
    pendingExpenseDeletes[id]=true;
    Array.prototype.forEach.call(document.querySelectorAll('[data-delete-expense]'),function(button){if(button.dataset.deleteExpense===String(id)){button.disabled=true;button.textContent='Voiding…';var row=button.closest('tr');if(row)row.style.opacity='.45'}});
    try{
      var branchId=localStorage.getItem('bwc-active-branch'),result=await db.rpc('void_expense_with_cash',{p_expense_id:id,p_business_id:businessId,p_branch_id:branchId,p_cash_action:decision,p_keep_cash_reason:String(keepReason||'').trim()});
      if(result.error){alert('The expense was not changed: '+result.error.message);return}
      await loadRemote();refreshExpenseScreen();
      alert(decision==='REVERSE'?(String((item||{}).paymentSource||'').indexOf('Fund:')===0||cashAccount((item||{}).payment||'')?'Expense voided. Its linked cash movement and Dashboard totals were updated.':'Expense voided. Dashboard totals were updated. No CIB or Petty Cash movement was linked.'):'Expense voided. The recorded cash remains, with your reason saved in the protected audit history.');
    }finally{delete pendingExpenseDeletes[id]}
  }
  async function startReceiptEdit(source){
    var bits=String(source||'').replace(/^receipt:/,'').split('|'),supplier=bits[0]||'',receipt=bits[1]||'',date=bits.slice(2).join('|'),matches=allExpenses().filter(function(row){return String(row.supplier||'')===supplier&&String(row.receiptNumber||'')===receipt&&String(row.date||'')===date});
    if(!matches.length){await loadRemote();matches=allExpenses().filter(function(row){return String(row.supplier||'')===supplier&&String(row.receiptNumber||'')===receipt&&String(row.date||'')===date})}
    if(!matches.length){alert('This receipt could not be found for the selected branch. Please refresh Expenses and try again.');return false}
    message('Receipt has '+matches.length+' item line'+(matches.length===1?'':'s')+'. The first item is open for editing; save it, then use the Edit button on the next receipt line if needed.');
    return startEdit(matches[0].remoteId)
  }
  /* Cash Controls uses these actions for matching expense records. */
  window.__expenseOnlineActions={edit:function(id){return startEdit(id)},remove:function(id){return deleteExpense(id)},editReceipt:function(source){return startReceiptEdit(source)}};
  function enhanceTable(){var table=document.querySelector('#exTable table');if(!table||table.dataset.receiptColumns)return;var rows=[];try{rows=JSON.parse(localStorage.getItem(key)||'[]')}catch(e){}var month=(document.getElementById('exMonth')||{}).value||'',year=(document.getElementById('exYear')||{}).value||'',shown=rows.filter(function(item){var date=new Date(item.date+'T00:00:00');return(!month||date.getMonth()===Number(month))&&(!year||String(date.getFullYear())===String(year))});var heading=table.querySelector('thead tr');if(!heading)return;var supplierHead=document.createElement('th');supplierHead.textContent='Supplier';var receiptHead=document.createElement('th');receiptHead.textContent='Receipt no.';heading.insertBefore(receiptHead,heading.children[1]);heading.insertBefore(supplierHead,heading.children[1]);Array.prototype.forEach.call(table.querySelectorAll('tbody tr'),function(row,index){var item=shown[index]||{},supplier=document.createElement('td'),receipt=document.createElement('td');supplier.textContent=item.supplier||'-';receipt.textContent=item.receiptNumber||'-';row.insertBefore(receipt,row.children[1]);row.insertBefore(supplier,row.children[1])});table.dataset.receiptColumns='1'}
  var fundExpenseRequests={},savingFundExpense=false;
  function expenseSaveProblem(error,kind,payload){
    var detail=String(error&&error.message||'No server confirmation was received.'),first=(payload||[])[0]||{},funds=window.BWCFunds;
    var source=funds&&funds.enabled()&&funds.sourceName?funds.sourceName(first.payment_method):first.payment_method;
    if(!source||/^Fund:/.test(source))source='selected payment source';
    var context='Payment source: '+source+'.'+(first.expense_date?' Actual expense date: '+first.expense_date+'.':'');
    var advice,known=true;
    if(/Insufficient funds/i.test(detail))advice='There are not enough recorded funds in this payment source. Record any missing actual cash-in or transfer first, or choose the source that really paid. Late encoding is allowed; do not change the actual date just to make it save.';
    else if(/opening first|before.*opening/i.test(detail))advice='This date is before the payment source opening. Keep the actual expense date. Ask the owner to review whether the payment was already included in the opening balance before recording it, so cash is not deducted twice.';
    else if(/ledger negative/i.test(detail))advice='Late encoding is allowed, but this payment would make a recorded daily balance negative. Check for a missing cash-in or transfer on its actual date. Do not move the expense to another date just to make it save.';
    else if(/choose.*payment source|choose an active payment source|source is not available|owner can record a bank cash out|Expenses edit access/i.test(detail))advice=detail;
    else {known=false;advice=detail+' Check the Expenses list and cash ledger before retrying. Do not create another copy. If retrying, keep the same inputs so the same online request can be checked.';}
    return (known?(kind==='receipt'?'Receipt items were not saved.':'Expense was not saved.'):'The save could not be confirmed.')+'\n\n'+context+'\n\n'+advice+'\n\nYour inputs are still here.';
  }
  function showExpenseSaveProblem(error,kind,payload){var text=expenseSaveProblem(error,kind,payload);message(text);alert(text)}
  function updateExpenseSourceHints(){
    ['receiptPayment','exPayment','expenseEditPayment'].forEach(function(id){
      var field=document.getElementById(id);if(!field)return;var hint=document.getElementById(id+'-fund-balance'),funds=window.BWCFunds;
      if(!funds||!funds.enabled()||!funds.sourceInfo){if(hint)hint.textContent='';return}
      if(!hint){hint=document.createElement('div');hint.id=id+'-fund-balance';hint.className='fund-hint';hint.setAttribute('aria-live','polite');field.insertAdjacentElement('afterend',hint)}
      var info=funds.sourceInfo(field.value),text='Choose the source that actually paid. Keep the actual expense date, even when encoding late.';
      if(info){text=info.name+': '+(info.balance==null?'balance is private.':'last loaded balance PHP '+info.balance.toLocaleString('en-PH',{minimumFractionDigits:2,maximumFractionDigits:2})+'.');if(info.opening_date)text+=' Opening date: '+info.opening_date+'.';text+=info.allow_negative_expenses===true?' Owner-approved: expenses may make this fund negative, including historical balances. Keep the actual expense date and reconcile missing cash-in records; this does not add cash.':' Keep the actual date when encoding late; the server checks available funds.';if(info.balance!=null&&info.balance<0)text+=' Warning: the recorded balance is negative.';}
      hint.textContent=text;
    });
  }
  async function saveFundExpenses(kind,payload){var signature=JSON.stringify([activeBranch(),payload]),request=fundExpenseRequests[kind];if(!request||request.signature!==signature)request=fundExpenseRequests[kind]={signature:signature,id:crypto.randomUUID()};return db.rpc('bwc_funds_record_expenses',{p_branch:activeBranch(),p_request:request.id,p_input:payload})}
  async function saveExpense(){
    var description=value('exDescription'),amount=Number(value('exAmount'))||0;if(!description||!amount){alert('Enter an expense description and amount.');return}
    message('Saving expense securely...');
    var payload={business_id:businessId,branch_id:localStorage.getItem('bwc-active-branch'),expense_date:value('exDate'),supplier_name:value('exSupplier')||null,receipt_number:value('exReceipt')||null,category:value('exType'),description:description,quantity:Number(value('exQty'))||1,unit_amount:amount,payment_method:value('exPayment')||null,reference_number:value('exReference')||null,remarks:value('exRemarks')||null,created_by:userId};
    var result;try{if(window.BWCFunds&&window.BWCFunds.enabled()){if(savingFundExpense)return;savingFundExpense=true;try{result=await saveFundExpenses('single',[payload]);if(!result.error)result.data=result.data[0];}finally{savingFundExpense=false}}else result=await db.from('expenses').insert(payload).select('id').single();}catch(error){showExpenseSaveProblem(error,'single',[payload]);return}if(result.error){showExpenseSaveProblem(result.error,'single',[payload]);return}
    var total=amount*(Number(value('exQty'))||1),cashSaved=await recordCashOut(value('exPayment'),value('exDate'),total,'expense:'+String((result.data&&result.data.id)||Date.now()),value('exReference'),description);await loadRemote();refreshExpenseScreen();alert(cashSaved?'Expense recorded securely and connected to Dashboard reporting.':'Expense recorded, but its CIB / Petty Cash movement needs to be saved again.');
  }
  function money(text){return Number(String(text||'').replace(/[^0-9.-]/g,''))||0}
  function receiptLines(){var rows=document.querySelectorAll('#receiptItems tbody tr'),lines=[];Array.prototype.forEach.call(rows,function(row){var cells=row.querySelectorAll('td');if(cells.length<5)return;var quantity=Number(cells[2].textContent)||0,amount=money(cells[3].textContent);if(cells[0].textContent.trim()&&quantity>0&&amount>0)lines.push({description:cells[0].textContent.trim(),category:cells[1].textContent.trim()||'Other',quantity:quantity,amount:amount})});return lines}
  async function saveReceipt(){
    if(savingReceipt)return;
    var supplier=value('receiptSupplier'),receipt=value('receiptNumber'),lines=receiptLines();if(!supplier||!receipt||!lines.length){alert('Enter supplier name, receipt number, and at least one receipt item.');return}
    savingReceipt=true;var saveButton=document.querySelector('[data-receipt-save]');if(saveButton){saveButton.disabled=true;saveButton.textContent='Saving receipt…'}
    try{
      message('Saving receipt items securely...');
      var date=value('receiptDate'),payment=value('receiptPayment'),payload=lines.map(function(line){return {business_id:businessId,branch_id:localStorage.getItem('bwc-active-branch'),expense_date:date,supplier_name:supplier,receipt_number:receipt,category:line.category,description:line.description,quantity:line.quantity,unit_amount:line.amount,payment_method:payment||null,reference_number:receipt,remarks:'Manual receipt line entry',created_by:userId}});
      var result;try{result=window.BWCFunds&&window.BWCFunds.enabled()?await saveFundExpenses('receipt',payload):await db.from('expenses').insert(payload).select('id,quantity,unit_amount,description');}catch(error){showExpenseSaveProblem(error,'receipt',payload);return}if(result.error){showExpenseSaveProblem(result.error,'receipt',payload);return}
      var cashSaved=true;for(var i=0;i<(result.data||[]).length;i++){var savedLine=result.data[i],saved=await recordCashOut(payment,date,Number(savedLine.quantity||1)*Number(savedLine.unit_amount||0),'receipt-line:'+savedLine.id,receipt,savedLine.description);if(!saved)cashSaved=false}await loadRemote();refreshExpenseScreen({clearReceiptDraft:true});alert(cashSaved?'All receipt items were saved securely to Expenses and Dashboard reporting.':'Receipt items were saved, but its CIB / Petty Cash movement needs to be saved again.');
    }finally{savingReceipt=false;if(saveButton&&document.body.contains(saveButton)){saveButton.disabled=false;saveButton.textContent='Save all receipt items to Expenses'}}
  }
  document.addEventListener('click',function(event){if(event.target.closest('[data-t="expenses"]'))setTimeout(function(){ensureFields();setupSkuPickers();enhanceTable();decorateExpenseTable()},360);var edit=event.target.closest('[data-edit-expense]');if(edit&&online){event.preventDefault();event.stopImmediatePropagation();startEdit(edit.dataset.editExpense);return}var save=event.target.closest('[data-save-expense-edit]');if(save&&online){event.preventDefault();event.stopImmediatePropagation();saveEdit();return}var cancel=event.target.closest('[data-cancel-expense-edit]');if(cancel){event.preventDefault();closeEditor();return}var remove=event.target.closest('[data-delete-expense]');if(remove&&online){event.preventDefault();event.stopImmediatePropagation();deleteExpense(remove.dataset.deleteExpense);return}var receiptSave=event.target.closest('[data-receipt-save]');if(receiptSave&&online){event.preventDefault();event.stopImmediatePropagation();saveReceipt();return}var add=event.target.closest('[data-exp-add]');if(!add||!online)return;event.preventDefault();event.stopImmediatePropagation();saveExpense()},true);
async function start(){var config=window.BUSINESS_WEB_CENTER_SUPABASE||{};if(!window.supabase||!config.url||!config.publishableKey){setTimeout(start,300);return}db=window.getBusinessSupabaseClient&&window.getBusinessSupabaseClient();if(!db){setTimeout(start,300);return}businessId=await resolveBusiness();if(!businessId){message('Online expenses are ready, but this account has no selected active business yet.');setExpenseLoading(false);return}var catalogResult=await db.from('inventory_sku_catalog').select('sku,item_name,category,unit,aliases').eq('active',true).order('item_name');catalog=catalogResult.error?[]:(catalogResult.data||[]);online=true;loadRemote()}
  document.addEventListener('bwc:expenses-loaded',function(){setTimeout(function(){setupSkuPickers();decorateExpenseTable();updateExpenseSourceHints()},140)});
  document.addEventListener('bwc:funds-ready',updateExpenseSourceHints);
  document.addEventListener('bwc:po-corrected',function(event){var scope=event.detail||{};if(online&&scope.business===businessId&&scope.branch===activeBranchId())loadRemote()});
  document.addEventListener('bwc:branch-ready',updateExpenseSourceHints);
  document.addEventListener('change',function(event){if(event.target&&['receiptPayment','exPayment','expenseEditPayment'].indexOf(event.target.id)>=0)updateExpenseSourceHints()});
  document.addEventListener('change',function(event){if(event.target&&['exMonth','exYear'].indexOf(event.target.id)>=0)setTimeout(decorateExpenseTable,120)});
  document.addEventListener('bwc:branch-ready',function(){if(online){closeEditor();setExpenseLoading(true);loadRemote()}});
  installLoadingStyle();
  document.addEventListener('bwc:expense-table-rendered',decorateExpenseTable);
  document.addEventListener('click',function(event){if(event.target.closest('[data-retry-expenses]')&&online)loadRemote()});
  publishLoadState('loading');
  setExpenseLoading(true);
  setTimeout(start,650);
})();
