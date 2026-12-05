/* Read-only per-fund history. Corrections are explicit owner-only audit entries. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else api.mount(root)})(typeof window!=='undefined'?window:this,function(){
 'use strict';
 const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const visibleAccounts=state=>(state?.accounts||[]).filter(a=>a.kind!=='bank'||state.bank_visible);
 const money=n=>'PHP '+Number(n||0).toLocaleString('en-PH',{minimumFractionDigits:2,maximumFractionDigits:2});
 const months=['January','February','March','April','May','June','July','August','September','October','November','December'];
 function monthRange(year,month){
  const y=Number(year),m=Number(month);if(!Number.isInteger(y)||y<1900||y>9999||!Number.isInteger(m)||m<0||m>11)throw Error('Choose a valid month and year.');
  const prefix=String(y).padStart(4,'0')+'-'+String(m+1).padStart(2,'0');
  return {from:prefix+'-01',to:prefix+'-'+new Date(Date.UTC(y,m+1,0)).getUTCDate(),label:months[m]+' '+y};
 }
 function currentPeriod(now=new Date()){
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit'}).formatToParts(now);
  return {year:Number(parts.find(p=>p.type==='year').value),month:Number(parts.find(p=>p.type==='month').value)-1};
 }
 function directionRows(rows,direction){return rows.filter(r=>direction==='in'?Number(r.amount)>0:Number(r.amount)<0);}
 function movementHtml(r){return '<li class="cash-compact-row"><div class="cash-compact-line"><time>'+esc(r.date)+'</time><strong>'+money(Math.abs(Number(r.amount)))+'</strong></div><p>'+esc(r.description||r.type)+'</p>'+(r.reference?'<small>Ref: '+esc(r.reference)+'</small>':'')+'<small>Running balance: '+money(r.balance)+'</small>'+(r.status!=='Recorded'?'<span class="cash-record-status">'+esc(r.status)+'</span>':'')+(r.correction_reason?'<small>'+esc(r.correction_reason)+'</small>':'')+(r.can_correct?'<button type="button" data-history-correct="'+esc(r.id)+'">Reverse / Correct</button>':'')+'</li>';}
 function mount(win){
  const doc=win.document,$=s=>doc.querySelector(s),branch=()=>win.localStorage.getItem('bwc-active-branch')||'';
  const initial=()=>({account:'',...currentPeriod()});
  let state=null,rows=[],generation=0,historyTicket=0,filter=initial(),timer=0,report=null,limits={in:8,out:8},moreBusy=false;
  const today=()=>new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Manila'});
  async function rpc(name,args){const db=win.getBusinessSupabaseClient?.();if(!db)throw Error('Connect online to view cash records.');const r=await db.rpc(name,args);if(r.error)throw Error(r.error.message);return r.data;}
  function reset(){generation++;historyTicket++;state=null;rows=[];report=null;filter=initial();$('#bwcCashHistory')?.remove();doc.querySelectorAll('[data-cash-correction-dialog]').forEach(d=>d.close());}
  function shell(){
   if(!state?.enabled||state.branch_id!==branch()||!$('#expenses'))return;
   let panel=$('#bwcCashHistory');if(panel)return panel;
   panel=doc.createElement('section');panel.id='bwcCashHistory';panel.className='card cash-history';
   panel.innerHTML='<div class="k">Cash movement history</div><h2 data-history-title>Cash In / Cash Out</h2><div class="cash-history-filters"><label>Cash fund<select id="cashHistoryAccount"></select></label><label>Cash month<select id="cashHistoryMonth">'+months.map((m,i)=>'<option value="'+i+'">'+m+'</option>').join('')+'</select></label><label>Cash year<select id="cashHistoryYear"></select></label><button type="button" data-history-refresh>Refresh</button></div><div data-history-overview aria-live="polite"></div><details id="cashHistoryDetails" class="expense-fold"><summary><span class="fold-show">Show cash records</span><span class="fold-hide">Hide cash records</span><small data-history-count></small></summary><div data-history-result></div><p class="fund-hint">Transfers are not new expenses. Only connected transfers have an owner correction action; older cash records remain read-only.</p></details><div class="fund-actions"><button type="button" data-history-petty-in>Add to Petty Cash</button><button type="button" data-history-petty-out>Return from Petty Cash</button></div><p data-history-error class="fund-error" role="alert"></p>';
   const anchor=$('#bwcFundExpenses');if(anchor)anchor.after(panel);else $('#expenses').append(panel);
   panel.querySelector('[data-history-petty-in]').hidden=!state.can_transfer;panel.querySelector('[data-history-petty-out]').hidden=!state.can_transfer;
   return panel;
  }
  function controls(panel){
   const accounts=visibleAccounts(state);if(!accounts.some(a=>a.id===filter.account))filter.account=accounts.find(a=>a.kind==='petty')?.id||accounts[0]?.id||'';
   $('#cashHistoryAccount').innerHTML=accounts.map(a=>'<option value="'+esc(a.id)+'" '+(a.id===filter.account?'selected':'')+'>'+esc(a.name)+(a.archived?' · archived':'')+'</option>').join('');
   const selected=accounts.find(a=>a.id===filter.account);panel.querySelector('[data-history-title]').textContent=(selected?.name||'Cash fund')+' — Cash In / Cash Out';
   $('#cashHistoryMonth').value=String(filter.month);
   const maxYear=Math.max(currentPeriod().year+1,filter.year);$('#cashHistoryYear').innerHTML=Array.from({length:maxYear-1899},(_,i)=>maxYear-i).map(y=>'<option '+(y===filter.year?'selected ':'')+'value="'+y+'">'+y+'</option>').join('');
   const petty=state.can_transfer&&selected?.kind==='petty'&&!selected.archived;
   panel.querySelector('[data-history-petty-in]').hidden=!petty;panel.querySelector('[data-history-petty-out]').hidden=!petty;
  }
  function renderReport(){
   const panel=$('#bwcCashHistory');if(!panel||!report)return;
   const period=monthRange(filter.year,filter.month),a=visibleAccounts(state).find(a=>a.id===filter.account);
   panel.querySelector('[data-history-overview]').innerHTML='<div class="cash-history-totals"><div><span>Current balance · all dates</span><strong>'+money(a?.balance)+'</strong></div><div class="cash-total-in"><span>Cash In · '+esc(period.label)+'</span><strong>'+money(report.cash_in)+'</strong></div><div class="cash-total-out"><span>Cash Out · '+esc(period.label)+'</span><strong>'+money(report.cash_out)+'</strong></div></div>';
   panel.querySelector('[data-history-count]').textContent=period.label+' · '+report.total+' records';
   panel.querySelector('[data-history-result]').innerHTML='<p class="cash-month-balances">Month opening: <b>'+money(report.opening)+'</b><span>Month closing: <b>'+money(report.closing)+'</b></span></p><div class="cash-compact-columns">'+['in','out'].map(direction=>{
    const items=directionRows(rows,direction),title=direction==='in'?'Cash In':'Cash Out',shown=items.slice(0,limits[direction]);
    return '<section class="cash-compact-list cash-list-'+direction+'"><h3>'+title+'</h3><ul>'+shown.map(movementHtml).join('')+'</ul>'+(!shown.length?'<p class="cash-empty">'+(rows.length<report.total?'No '+title.toLowerCase()+' in the loaded records. Use Show more to check earlier entries.':'No '+title.toLowerCase()+' this month.')+'</p>':'')+((items.length>limits[direction]||rows.length<report.total)?'<button type="button" data-history-more="'+direction+'" '+(moreBusy?'disabled':'')+'>Show more '+title+'</button>':'')+'</section>';
   }).join('')+'</div>';
  }
  async function history(){
   const panel=shell();if(!panel)return;controls(panel);const b=branch(),ticket=++historyTicket,current={...filter},period=monthRange(current.year,current.month);rows=[];report=null;limits={in:8,out:8};moreBusy=false;
   const result=panel.querySelector('[data-history-result]'),error=panel.querySelector('[data-history-error]');error.textContent='';result.textContent='Loading cash history…';panel.querySelector('[data-history-overview]').textContent='Loading monthly totals…';panel.querySelector('[data-history-count]').textContent=period.label;
   if(!current.account){result.textContent='No cash funds available.';return;}
   try{
    const data=await rpc('bwc_funds_movement_history',{p_branch:b,p_account:current.account,p_from:period.from,p_to:period.to,p_offset:0});
    if(ticket!==historyTicket||b!==branch()||!panel.isConnected||!state?.enabled||!visibleAccounts(state).some(a=>a.id===current.account))return;
    report=data;rows=data.rows||[];renderReport();
   }catch(e){if(ticket===historyTicket&&panel.isConnected){panel.querySelector('[data-history-overview]').textContent='Monthly totals unavailable.';result.textContent='Cash history could not be loaded. No records were changed.';error.textContent=e.message;}}
  }
  async function more(direction){
   if(moreBusy||!report)return;const ticket=historyTicket,b=branch(),current={...filter},period=monthRange(current.year,current.month);moreBusy=true;const target=limits[direction]+8;renderReport();
   try{
    while(directionRows(rows,direction).length<target&&rows.length<report.total){
     const next=await rpc('bwc_funds_movement_history',{p_branch:b,p_account:current.account,p_from:period.from,p_to:period.to,p_offset:rows.length});
     if(ticket!==historyTicket||b!==branch())return;
     if(['total','cash_in','cash_out','opening','closing'].some(k=>next[k]!==report[k])||!next.rows?.length||next.rows.some(r=>rows.some(old=>old.id===r.id)))throw Error('Cash history changed. Refresh before showing more records.');
     rows.push(...next.rows);
    }
    if(ticket===historyTicket)limits[direction]=target;
   }catch(e){if(ticket===historyTicket&&$('#bwcCashHistory'))$('#bwcCashHistory [data-history-error]').textContent=e.message;}
   finally{if(ticket===historyTicket){moreBusy=false;renderReport();}}
  }
  async function load(){
   const b=branch(),ticket=++generation;if(!b)return;
   try{const s=await rpc('bwc_funds_snapshot',{p_branch:b});if(ticket!==generation||b!==branch())return;
    if((state?.owner&&!s.owner)||(state?.bank_visible&&!s.bank_visible))doc.querySelectorAll('[data-cash-correction-dialog]').forEach(d=>d.close());
    state=s;if(!s.enabled){$('#bwcCashHistory')?.remove();return;}const panel=shell();if(panel){controls(panel);await history();}
   }catch(e){if(ticket===generation){reset();}}
  }
  function correction(row){
   if(!state?.owner||!row.can_correct||!row.transfer)return;const b=branch(),t=row.transfer;
   const active=state.accounts.filter(a=>!a.archived),opts=selected=>active.map(a=>'<option value="'+esc(a.id)+'" '+(a.id===selected?'selected':'')+'>'+esc(a.name)+'</option>').join('');
   const d=doc.createElement('dialog');d.className='fund-dialog';d.dataset.cashCorrectionDialog='1';
   d.innerHTML='<header><h2>Correct an encoded transfer</h2><button type="button" data-correction-close>Close</button></header><div class="fund-body"><p><b>Original:</b> '+esc(row.description)+'<br>'+esc(t.date)+' · '+money(t.amount)+' · '+esc(t.reference)+'</p><div class="fund-note">Use only for an encoding mistake. The original stays in history. This adds linked reversing entries; it does not move actual cash. If money was actually returned, use a normal transfer instead.</div><form><label>Correction action<select name="mode"><option value="reverse">Reverse incorrect record only</option><option value="replace">Reverse and enter correct transfer</option></select></label><label>Correction effective date<input name="date" type="date" min="'+esc(t.date)+'" max="'+today()+'" value="'+today()+'" required></label><fieldset data-correction-replacement hidden disabled><legend>Correct replacement transfer</legend><div class="formgrid"><label>From<select name="from">'+opts(t.from)+'</select></label><label>To<select name="to">'+opts(t.to)+'</select></label><label>Correct amount (PHP)<input name="amount" type="number" min=".01" step=".01" value="'+esc(t.amount)+'" required></label></div><label>Unique correction reference<input name="reference" maxlength="200" minlength="3" required value="'+esc(String(t.reference||'Transfer').slice(0,170)+' / correction')+'"></label><p>Reversal and replacement are posted together on the correction effective date.</p></fieldset><label>Reason / evidence<textarea name="reason" minlength="5" maxlength="500" required rows="3"></textarea></label><label class="fund-check"><input type="checkbox" name="confirmed" required>I verified the original record and actual funds. This corrects an encoding error, not an actual cash return.</label><div class="fund-actions"><button type="submit" class="primary">Approve & save correction</button></div></form><p class="fund-error" role="alert"></p></div>';
   doc.body.appendChild(d);d.querySelector('[data-correction-close]').onclick=()=>d.close();d.addEventListener('close',()=>d.remove());d.showModal();
   const form=d.querySelector('form'),mode=form.elements.mode,fields=d.querySelector('fieldset');mode.onchange=()=>{fields.hidden=fields.disabled=mode.value!=='replace'};let request=null;
   form.onsubmit=async e=>{e.preventDefault();const submit=form.querySelector('[type=submit]'),error=d.querySelector('.fund-error');if(submit.disabled)return;error.textContent='';
    try{if(b!==branch()||!state?.owner)throw Error('Reopen this correction in the original branch as its owner.');const x=Object.fromEntries(new FormData(form));const input={original:row.transfer_id,mode:x.mode,date:x.date,reason:x.reason.trim(),confirmed:!!x.confirmed};if(x.mode==='replace')input.replacement={from:x.from,to:x.to,amount:x.amount,reference:x.reference.trim()};
     const signature=JSON.stringify(input);if(!request||request.signature!==signature)request={id:crypto.randomUUID(),signature};submit.disabled=true;
     await rpc('bwc_funds_correct_transfer',{p_branch:b,p_request:request.id,p_input:input});d.close();await win.BWCFunds?.refresh();await load();doc.dispatchEvent(new Event('bwc:cash-updated'));
    }catch(ex){error.textContent=ex.message+' No partial correction is saved. If confirmation was delayed, retry with the same inputs to check the same request.';}finally{submit.disabled=false;}
   };
  }
  doc.addEventListener('click',e=>{const button=e.target.closest('button');if(!button)return;const d=button.dataset;
   if('historyPettyIn'in d||'historyPettyOut'in d){const petty=state?.accounts.find(a=>a.kind==='petty'&&!a.archived);if(petty)win.BWCFunds?.openTransfer('historyPettyOut'in d?{from:petty.id}:{to:petty.id});}
   else if('historyRefresh'in d){load();}
   else if(d.historyMore){more(d.historyMore);}
   else if(d.historyCorrect){const row=rows.find(r=>r.id===d.historyCorrect);if(row)correction(row);}
  });
  doc.addEventListener('change',e=>{if(['cashHistoryAccount','cashHistoryMonth','cashHistoryYear'].includes(e.target.id)){filter={account:$('#cashHistoryAccount').value,month:Number($('#cashHistoryMonth').value),year:Number($('#cashHistoryYear').value)};history();}});
  doc.addEventListener('bwc:funds-ready',()=>load());doc.addEventListener('bwc:branch-ready',reset);
  new win.MutationObserver(()=>{if(!timer&&state?.enabled&&$('#expenses')&&!$('#bwcCashHistory'))timer=win.setTimeout(()=>{timer=0;const p=shell();if(p){controls(p);history();}},100)}).observe(doc.documentElement,{childList:true,subtree:true});
  function start(){const db=win.getBusinessSupabaseClient?.();if(!db||!branch()){win.setTimeout(start,500);return;}db.auth?.onAuthStateChange?.(event=>{if(event==='SIGNED_OUT'||event==='USER_UPDATED')reset()});load();}
  start();return {reset};
 }
 return {visibleAccounts,esc,monthRange,currentPeriod,directionRows,movementHtml,mount};
});
