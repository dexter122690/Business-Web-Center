/* Compact staff job orders: read-only saved payroll data, no uploads or new records. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.PayrollJobOrder=api;})(typeof window!=='undefined'?window:this,function(){
 'use strict';
 const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const peso=n=>'₱'+(n/100).toLocaleString('en-PH',{minimumFractionDigits:2,maximumFractionDigits:2});
 function cents(v){if(v==null||v===''||!Number.isFinite(Number(v))||Number(v)<0||Number(v)>999999999)throw Error('Confirm the agreed labor before printing this job order.');return Math.round(Number(v)*100);}
 function model({row,employee,period,branch='',company='Business Web Center',items,dirty=false,preparedOn,preparedBy='',instructions=''}){
  if(dirty)throw Error('Save table or undo unsaved changes before printing the job order.');
  if(!row?.job?.id)throw Error('Save the unit first before printing its job order.');
  const j=row.job;if(j.contractPending||j.pricingSetup&&!j.agreedWorkItems)throw Error('Confirm the agreed labor before printing this job order.');
  const lines=(items||row.agreementItems||j.agreedWorkItems||[{description:j.work||'Agreed labor (not itemized)',amount:j.contract}]).map(i=>({description:String(i.description||'').trim(),amount:cents(i.amount)}));
  if(!lines.length||lines.some(i=>!i.description))throw Error('Complete the job-order descriptions first.');
  const total=cents(j.contract);if(lines.reduce((s,i)=>s+i.amount,0)!==total)throw Error('Job-order prices do not match the saved agreed labor. Review the agreement first.');
  return {unit:String(j.unit||'—'),year:String(j.year||'—'),invoice:String(j.invoice||'—'),plate:String(j.plate||'—'),color:String(j.color||'—'),employee:String(employee?.name||'—'),position:String(employee?.position||''),branch:String(branch),company:String(company),period:{start:period?.start||'',end:period?.end||''},preparedOn:String(preparedOn||''),preparedBy:String(preparedBy).slice(0,120),instructions:String(instructions).slice(0,1000),lines,total};
 }
 function paper(m){return `<article class="jo-paper" aria-label="Compact single-unit job order"><header class="jo-head"><strong>${esc(m.company||'Business Web Center')}</strong><span>${esc(m.branch)}</span><h1>JOB ORDER</h1><small>STAFF WORK ASSIGNMENT</small></header>
 <div class="jo-strip-body"><section class="jo-unit"><strong class="jo-unit-name">${esc(m.unit)} · ${esc(m.year)}</strong><dl class="jo-vehicle"><div><dt>Plate</dt><dd>${esc(m.plate)}</dd></div><div><dt>Invoice</dt><dd>${esc(m.invoice)}</dd></div><div><dt>Color</dt><dd>${esc(m.color)}</dd></div><div><dt>Staff</dt><dd>${esc(m.employee)}</dd></div><div><dt>Prepared</dt><dd>${esc(m.preparedOn||'________________')}</dd></div></dl></section>
 <section class="jo-job-list"><table class="jo-work"><thead><tr><th scope="col">JOB / WORK TO BE DONE</th><th scope="col">AGREED LABOR</th></tr></thead><tbody>${m.lines.map((i,n)=>`<tr><td><span class="jo-line-number">${n+1}.</span> ${esc(i.description)}</td><td>${peso(i.amount)}</td></tr>`).join('')}</tbody></table>${m.instructions?`<p class="jo-instructions"><b>Notes:</b> ${esc(m.instructions)}</p>`:''}</section>
 <section class="jo-approval"><div class="jo-total"><span>TOTAL AGREED LABOR</span><strong>${peso(m.total)}</strong></div><div class="jo-signatures"><div><strong>${esc(m.preparedBy||'\u00a0')}</strong><span>Prepared / approved by</span></div><div><strong>\u00a0</strong><span>Accepted by · Staff signature / date</span></div></div></section></div>
 <footer class="jo-footer">Pirma = pagsang-ayon sa trabaho at labor; hindi katibayan ng bayad o release. <span>Cutoff ref: ${esc(m.period.start)}–${esc(m.period.end)}</span></footer></article>`;}

 function documentHtml(m,baseUrl){
  const base=new URL('.',baseUrl);if(!['https:','http:'].includes(base.protocol))throw Error('Open Payroll inside BWC before printing.');
  const css=new URL('job-order.css?v=20261205-strip',base).href;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; script-src 'unsafe-inline'; base-uri 'self'"><base href="${esc(base.href)}"><title>Job Order · ${esc(m.unit)} · ${esc(m.plate)}</title><link rel="stylesheet" href="${esc(css)}"></head><body class="jo-print-page"><nav class="jo-print-toolbar"><span>Compact job order · Short bond / Letter</span><button type="button" onclick="window.print()">Print</button></nav><p class="jo-print-hint">Portrait · Scale 100% · Turn off browser headers and footers. About ⅛ of a sheet for a short job list; extra work or long notes extend the strip. Read-only: no payment, unit release, or new record.</p><main id="joPrintContent">${paper(m)}</main></body></html>`;
 }
 function open(input){
  const doc=window.document,source={...input,preparedOn:new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Manila'})};let current=model(source);
  const old=doc.getElementById('jobOrderDraftDialog');if(old)old.remove();
  const dialog=doc.createElement('dialog');dialog.id='jobOrderDraftDialog';dialog.className='jo-dialog';dialog.setAttribute('aria-labelledby','joPreviewTitle');doc.body.append(dialog);
  dialog.innerHTML='<div class="jo-toolbar"><div><h2 id="joPreviewTitle">Job order preview</h2><p>Compact crosswise strip · agreed labor, not weekly salary</p></div><button type="button" data-jo-close aria-label="Close job order preview">Close</button></div><div class="jo-options"><label>Prepared / approved by<input id="joPreparedBy" maxlength="120" placeholder="Name (optional)"></label><label>Work instructions / remarks<textarea id="joInstructions" maxlength="1000" rows="2" placeholder="Optional instructions for this unit"></textarea></label><p>These details appear on this print copy only. Long text extends the strip; no payroll records are changed.</p></div><div id="joPaperPreview">'+paper(current)+'</div><div class="jo-actions"><span role="status">No record or PDF is uploaded. Saved payroll and payslips stay unchanged.</span><button type="button" id="joOpenPrint">Open print copy</button></div>';
  const update=()=>{current=model({...source,preparedBy:dialog.querySelector('#joPreparedBy').value,instructions:dialog.querySelector('#joInstructions').value});dialog.querySelector('#joPaperPreview').innerHTML=paper(current);};
  dialog.querySelector('#joPreparedBy').oninput=update;dialog.querySelector('#joInstructions').oninput=update;
  dialog.querySelector('[data-jo-close]').onclick=()=>dialog.close();dialog.onclose=()=>dialog.remove();
  dialog.querySelector('#joOpenPrint').onclick=()=>{
   const frame=doc.createElement('iframe');frame.className='jo-print-frame';frame.title='Printable job order';frame.srcdoc=documentHtml(current,doc.baseURI);
   dialog.querySelector('.jo-options').remove();dialog.querySelector('#joPaperPreview').replaceWith(frame);dialog.querySelector('.jo-actions').remove();
   dialog.querySelector('#joPreviewTitle').textContent='Print job order';
  };
  dialog.showModal();
 }
 function mountButtons(){
  // Anchors remain usable inside a released/read-only fieldset. They never submit it.
  window.document.querySelectorAll('#painterWorksheet [data-painter-row],[data-retained-job],[data-fully-paid-job]').forEach(row=>{
   const id=row.dataset.painterRow||row.dataset.retainedJob||row.dataset.fullyPaidJob;
   if(!id||row.querySelector('[data-print-job-order]'))return;
   const link=window.document.createElement('a');link.href='#';link.role='button';link.className='jo-row-button';link.dataset.printJobOrder=id;link.textContent='Print Job Order';
   link.onkeydown=event=>{if(event.key===' '){event.preventDefault();link.click();}};
   (row.querySelector('td')||row).append(link);
  });
 }
 return {model,paper,documentHtml,open,mountButtons};
});

