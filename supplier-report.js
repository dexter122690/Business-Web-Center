/* Read-only calculations over the verified online expense list. No demo data. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.BWCSupplierReport=api;})(typeof window==='undefined'?this:window,function(){
 'use strict';
 const key=v=>String(v??'').trim().replace(/\s+/g,' ').toLowerCase();
 const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const money=v=>'PHP '+Number(v).toLocaleString('en-PH',{minimumFractionDigits:2,maximumFractionDigits:2});
 function directory(snapshot){const all=new Map((snapshot.suppliers||[]).map(s=>[s.id,s]));const names=new Map((snapshot.aliases||[]).map(a=>[a.name_key,a.supplier_id]));
  function canonical(id){const seen=new Set();while(all.get(id)?.merged_into){if(seen.has(id))throw Error('Invalid supplier association.');seen.add(id);id=all.get(id).merged_into;}return id;}
  function find(name){const id=names.get(key(name));return all.get(canonical(id))||null;}
  return {all,names,canonical,find,masters:[...all.values()].filter(s=>!s.merged_into).sort((a,b)=>Number(!!b.priority)-Number(!!a.priority)||a.name.localeCompare(b.name))};
 }
 // Read separately so refreshing a report never rebuilds the expense-entry form.
 // RLS remains enforced. Count and ID checks reject truncated/changing pages.
 async function readPurchases(client,business,branch,isCurrent){
  const rows=[],seen=new Set();let expected=null,offset=0;
  while(isCurrent()){
   const result=await client.from('expenses').select('id,business_id,branch_id,expense_date,supplier_name,receipt_number,category,description,quantity,unit_amount,created_at',{count:'exact'})
    .eq('business_id',business).eq('branch_id',branch).order('expense_date',{ascending:false}).order('created_at',{ascending:false}).order('id',{ascending:false}).range(offset,offset+499);
   if(!isCurrent())return null;if(result.error)throw result.error;
   if(!Number.isInteger(result.count)||result.count<0||!Array.isArray(result.data))throw Error('The complete purchase count could not be verified. Refresh the report.');
   if(expected===null)expected=result.count;
   if(expected!==result.count)throw Error('Purchases changed while loading. Refresh the report.');
   for(const r of result.data){if(!r.id||seen.has(r.id)||r.business_id!==business||r.branch_id!==branch)throw Error('The purchase list could not be verified. Refresh the report.');seen.add(r.id);
    rows.push({id:r.id,branchId:r.branch_id,date:r.expense_date,supplier:r.supplier_name||'',receiptNumber:r.receipt_number||'',category:r.category,description:r.description,quantity:Number(r.quantity),amount:Number(r.unit_amount)});
   }
   if(rows.length===expected)return rows;
   if(!result.data.length||rows.length>expected)throw Error('The complete purchase list could not be loaded. Refresh the report.');
   offset+=result.data.length;
  }
  return null;
 }
 function model(rows,snapshot,filter){const d=directory(snapshot),groups=new Map(),seen=new Set();let units=0;const selected=[];
  for(const r of rows){if(r.branchId!==filter.branch)continue;const date=String(r.date||'');if(!/^\d{4}-\d{2}-\d{2}$/.test(date))continue;
   if(filter.year&&date.slice(0,4)!==filter.year||filter.month&&date.slice(5,7)!==filter.month)continue;
   const supplier=d.find(r.supplier);if(filter.supplier==='__unassigned'&&supplier||filter.supplier&&filter.supplier!=='__unassigned'&&supplier?.id!==d.canonical(filter.supplier))continue;
   const id=r.remoteId||r.id;if(!id||seen.has(id))throw Error('The complete purchase list could not be verified. Refresh Expenses.');seen.add(id);
   const qty=Number(r.quantity),amount=Number(r.amount);if(!Number.isFinite(qty)||qty<=0||!Number.isFinite(amount)||amount<0)throw Error('A purchase has an invalid amount or quantity. Review its expense record.');
   // DB quantity and unit_amount both have two decimals. Preserve four-decimal
   // products until the final display; do not reprice or round each source line.
   const lineUnits=Math.round(qty*100)*Math.round(amount*100);units+=lineUnits;selected.push(r);
   const unit=String(r.unit||'Package not specified'),gkey=JSON.stringify([key(r.description),key(unit)]);
   if(!groups.has(gkey))groups.set(gkey,{item:r.description||'(No description)',unit,quantityHundredths:0,amountUnits:0,prices:[],rows:[]});
   const g=groups.get(gkey);g.quantityHundredths+=Math.round(qty*100);g.amountUnits+=lineUnits;g.prices.push(amount);g.rows.push(r);
  }
  return {rows:selected,total:units/10000,groups:[...groups.values()].sort((a,b)=>a.item.localeCompare(b.item))};
 }
 function rowsHtml(rows,snapshot){const d=directory(snapshot);return '<div class="supplier-table-scroll"><table><thead><tr><th>Date</th><th>Original supplier / receipt</th><th>Item / category</th><th>Qty</th><th>Unit amount</th><th>Total</th></tr></thead><tbody>'+rows.map(r=>'<tr><td>'+esc(r.date)+'</td><td>'+esc(r.supplier||'—')+'<small>'+esc(r.receiptNumber||'No receipt number')+'</small><small>Master: '+esc(d.find(r.supplier)?.name||'Unassigned')+'</small></td><td>'+esc(r.description)+'<small>'+esc(r.category)+'</small></td><td>'+esc(r.quantity)+'</td><td>'+money(r.amount)+'</td><td>'+money(Math.round(Number(r.quantity)*100)*Math.round(Number(r.amount)*100)/10000)+'</td></tr>').join('')+'</tbody></table></div>';}
 function groupsHtml(m,snapshot){return m.groups.map(g=>'<details class="supplier-item"><summary><span><b>'+esc(g.item)+'</b><small>'+esc(g.unit)+' · '+g.rows.length+' purchase line(s)</small></span><span><small>Recorded quantity</small><b>'+Number((g.quantityHundredths/100).toFixed(2))+'</b></span><span><small>Saved unit amount</small><b>'+money(Math.min(...g.prices))+(Math.min(...g.prices)===Math.max(...g.prices)?'':' – '+money(Math.max(...g.prices)))+'</b></span><span><small>Total</small><b>'+money(g.amountUnits/10000)+'</b></span></summary>'+rowsHtml(g.rows,snapshot)+'</details>').join('');}
 function candidates(snapshot){const list=directory(snapshot).masters.filter(s=>!s.archived),pairs=[];for(let i=0;i<list.length;i++)for(let j=i+1;j<list.length;j++){
  const a=key(list[i].name).replace(/[^a-z0-9]/g,''),b=key(list[j].name).replace(/[^a-z0-9]/g,'');
  if(a.length>=4&&a===b)pairs.push([list[i],list[j]]);
 }return pairs;}
 return {key,esc,money,directory,model,rowsHtml,groupsHtml,candidates,readPurchases};
});
