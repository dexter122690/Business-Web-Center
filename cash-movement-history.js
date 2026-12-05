/* Read-only per-fund history. Corrections are explicit owner-only audit entries. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else api.mount(root)})(typeof window!=='undefined'?window:this,function(){
 'use strict';
 const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const visibleAccounts=state=>(state?.accounts||[]).filter(a=>a.kind!=='bank'||state.bank_visible);
 const money=n=>'PHP '+Number(n||0).toLocaleString('en-PH',{minimumFractionDigits:2,maximumFractionDigits:2});
 function mount(win){
  const doc=win.document,$=s=>doc.querySelector(s),branch=()=>win.localStorage.getItem('bwc-active-branch')||'';
  let state=null,rows=[],generation=0,historyTicket=0,filter={account:'',from:'',to:'',offset:0},timer=0;
  const today=()=>new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Manila'});
  async function rpc(name,args){const db=win.getBusinessSupabaseClient?.();if(!db)throw Error('Connect online to view cash records.');const r=await db.rpc(name,args);if(r.error)throw Error(r.error.message);return r.data;}
  function reset(){generation++;historyTicket++;state=null;rows=[];filter={account:'',from:'',to:'',offset:0};$('#bwcCashHistory')?.remove();doc.querySelectorAll('[data-cash-correction-dialog]').forEach(d=>d.close());}
  function shell(){
   if(!state?.enabled||state.branch_id!==branch()||!$('#expenses'))return;
   let panel=$('#bwcCashHistory');if(panel)return panel;
   panel=doc.createElement('section');panel.id='bwcCashHistory';panel.className='card cash-history';
   panel.innerHTML='<div class="fund-heading"><div><div class="k">Cash movement history</div><h2>Cash in & cash out</h2></div><div class="fund-actions"><button type="button" data-history-petty-in>Add to Petty Cash</button><button type="button" data-history-petty-out>Return from Petty Cash</button></div></div><p>Choose one fund to see its receipts, expenses and transfers. Running balances include earlier records; transfers are not counted as new expenses.</p><div class="cash-history-filters"><label>Cash fund<select id="cashHistoryAccount"></select></label><label>From date<input id="cashHistoryFrom" type="date"></label><label>To date<input id="cashHistoryTo" type="date"></label><button type="button" data-history-refresh>Apply / Refresh</button><button type="button" data-history-clear>All dates</button></div><div data-history-result aria-live="polite"></div><p data-history-error class="fund-error" role="alert"></p><p class="fund-hint">Recorded purchases stay in Expenses. Only connected transfers have an owner correction action; older cash records remain read-only here.</p>';
   const anchor=$('#bwcFundExpenses');if(anchor)anchor.after(panel);else $('#expenses').prepend(panel);
   panel.querySelector('[data-history-petty-in]').hidden=!state.can_transfer;panel.querySelector('[data-history-petty-out]').hidden=!state.can_transfer;
   return panel;
  }
  function controls(panel){
   const accounts=visibleAccounts(state);if(!accounts.some(a=>a.id===filter.account))filter.account=accounts.find(a=>a.kind==='cih')?.id||accounts[0]?.id||'';
   $('#cashHistoryAccount').innerHTML=accounts.map(a=>'<option value="'+esc(a.id)+'" '+(a.id===filter.account?'selected':'')+'>'+esc(a.name)+(a.archived?' · archived':'')+'</option>').join('');
   $('#cashHistoryFrom').value=filter.from;$('#cashHistoryTo').value=filter.to;
   panel.querySelector('[data-history-petty-in]').hidden=!state.can_transfer;panel.querySelector('[data-history-petty-out]').hidden=!state.can_transfer;
  }
  async function history(){
   const panel=shell();if(!panel)return;const b=branch(),ticket=++historyTicket,current={...filter};rows=[];
   const result=panel.querySelector('[data-history-result]'),error=panel.querySelector('[data-history-error]');error.textContent='';result.textContent='Loading cash history…';
   if(!current.account){result.textContent='No cash funds available.';return;}
   try{
    const data=await rpc('bwc_funds_movement_history',{p_branch:b,p_account:current.account,p_from:current.from||null,p_to:current.to||null,p_offset:current.offset});
    if(ticket!==historyTicket||b!==branch()||!panel.isConnected||!state?.enabled||!visibleAccounts(state).some(a=>a.id===current.account))return;
    rows=data.rows||[];const summary=[['Opening before range',data.opening],['Cash in — selected range',data.cash_in],['Cash out — selected range',data.cash_out],['Closing at range end',data.closing]];
    result.innerHTML='<div class="cash-history-totals">'+summary.map(([label,n])=>'<div><span>'+label+'</span><strong>'+money(n)+'</strong></div>').join('')+'</div><div class="fund-sheet-wrap"><table class="fund-sheet"><caption>'+esc(data.account.name)+' · cash movement history</caption><thead><tr>'+['Date','Movement / route','Reference','Cash in','Cash out','Running balance','Status / action'].map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr><td>'+esc(r.date)+'</td><td><b>'+esc(r.type)+'</b><br>'+esc(r.description)+'</td><td>'+esc(r.reference)+'</td><td class="num cash-positive">'+(r.amount>0?money(r.amount):'—')+'</td><td class="num">'+(r.amount<0?money(-r.amount):'—')+'</td><td class="num">'+money(r.balance)+'</td><td>'+esc(r.status)+(r.correction_reason?'<small class="cash-correction-reason">'+esc(r.correction_reason)+'</small>':'')+(r.can_correct?'<button type="button" data-history-correct="'+esc(r.id)+'">Reverse / Correct</button>':'')+'</td></tr>').join('')+(rows.length?'':'<tr><td colspan="7">No cash movements in this date range.</td></tr>')+'</tbody></table></div><div class="fund-actions"><button type="button" data-history-prev '+(current.offset===0?'disabled':'')+'>Previous</button><span>'+ (data.total?current.offset+1:0)+'–'+(current.offset+rows.length)+' of '+data.total+' records</span><button type="button" data-history-next '+(current.offset+rows.length>=data.total?'disabled':'')+'>Next</button></div>';
   }catch(e){if(ticket===historyTicket&&panel.isConnected){result.textContent='Cash history could not be loaded. No records were changed.';error.textContent=e.message;}}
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
   else if('historyRefresh'in d){filter={account:$('#cashHistoryAccount').value,from:$('#cashHistoryFrom').value,to:$('#cashHistoryTo').value,offset:0};history();}
   else if('historyClear'in d){filter.from=filter.to='';filter.offset=0;controls(shell());history();}
   else if('historyPrev'in d||'historyNext'in d){filter.offset=Math.max(0,filter.offset+('historyNext'in d?100:-100));history();}
   else if(d.historyCorrect){const row=rows.find(r=>r.id===d.historyCorrect);if(row)correction(row);}
  });
  doc.addEventListener('input',e=>{if(e.target.id==='cashHistoryFrom'){filter.from=e.target.value;filter.offset=0;}if(e.target.id==='cashHistoryTo'){filter.to=e.target.value;filter.offset=0;}});
  doc.addEventListener('change',e=>{if(e.target.id==='cashHistoryAccount'){filter.account=e.target.value;filter.offset=0;history();}});
  doc.addEventListener('bwc:funds-ready',()=>load());doc.addEventListener('bwc:branch-ready',reset);
  new win.MutationObserver(()=>{if(!timer&&state?.enabled&&$('#expenses')&&!$('#bwcCashHistory'))timer=win.setTimeout(()=>{timer=0;const p=shell();if(p){controls(p);history();}},100)}).observe(doc.documentElement,{childList:true,subtree:true});
  function start(){const db=win.getBusinessSupabaseClient?.();if(!db||!branch()){win.setTimeout(start,500);return;}db.auth?.onAuthStateChange?.(event=>{if(event==='SIGNED_OUT'||event==='USER_UPDATED')reset()});load();}
  start();return {reset};
 }
 return {visibleAccounts,esc,mount};
});
