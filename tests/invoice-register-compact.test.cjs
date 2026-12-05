const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const compact=require('../invoice-register-compact.js');
const read=n=>fs.readFileSync(path.join(__dirname,'..',n),'utf8');

// Minimal DOM fixture: node identity and action callbacks must survive reparenting.
function fixture(){
 class Element{
  constructor(tag){this.tagName=tag;this.children=[];this.attributes={};this.textContent='';this.open=false;}
  append(...nodes){for(const node of nodes){if(node.parentElement)node.parentElement.children.splice(node.parentElement.children.indexOf(node),1);this.children.push(node);node.parentElement=this;}}
  before(node){const parent=this.parentElement;parent.children.splice(parent.children.indexOf(this),0,node);node.parentElement=parent;}
  contains(node){return this===node||this.children.some(child=>child.contains(node));}
  setAttribute(k,v){this.attributes[k]=v;}
  querySelector(s){return this.querySelectorAll(s)[0]||null;}
  querySelectorAll(s){const found=[];for(const node of this.children){if((s[0]==='#'&&node.id===s.slice(1))||(s[0]==='.'&&node.className?.split(' ').includes(s.slice(1)))||(s==='tbody tr'&&node.tagName==='tr'&&node.parentElement.tagName==='tbody'))found.push(node);found.push(...node.querySelectorAll(s));}return found;}
 }
 const html=new Element('html'),root=new Element('section');root.id='invoices';html.append(root);
 const form=new Element('div');form.className='invoice-grid';form.value='Unsaved client';root.append(form);
 const heading=new Element('div');heading.className='heading';heading.value='December 2026';root.append(heading);
 const table=new Element('div');table.id='invoiceTable';root.append(table);
 const tbody=new Element('tbody');table.append(tbody);const row=new Element('tr');row.id='invoice-42';row.onclick=()=>42;tbody.append(row);
 const listeners={},timers=[];let observer;
 const doc={documentElement:html,getElementById:id=>html.querySelector('#'+id),createElement:tag=>new Element(tag),addEventListener:(name,fn)=>{(listeners[name]??=[]).push(fn)}};
 const win={document:doc,setTimeout:fn=>{timers.push(fn);return timers.length},MutationObserver:class{constructor(fn){observer=fn}observe(){}}};
 return {win,root,form,heading,table,tbody,row,Element,emit:name=>(listeners[name]||[]).forEach(fn=>fn()),mutate:()=>observer(),flush:()=>{while(timers.length)timers.shift()();}};
}
test('register opens only on request, reuses all nodes and keeps filters and draft outside',()=>{
 const f=fixture(),api=compact.mount(f.win),fold=f.win.document.getElementById('invoiceRecordsFold');
 assert.equal(fold.open,false);assert.equal(f.root.children.length,3);assert.equal(f.form.parentElement,f.root);assert.equal(f.heading.parentElement,f.root);
 assert.ok(fold.contains(f.table));assert.equal(f.tbody.children[0],f.row);assert.equal(f.row.onclick(),42);
 assert.equal(f.form.value,'Unsaved client');assert.equal(f.heading.value,'December 2026');
 assert.equal(f.win.document.getElementById('invoiceRecordsCount').textContent,'1 invoice in this view');
 fold.open=true;api.arrange();api.arrange();assert.equal(fold.open,true);assert.equal(f.root.querySelectorAll('#invoiceRecordsFold').length,1);
 assert.equal(f.table.attributes.tabindex,'0');assert.equal(f.table.attributes.role,'region');
});
test('filtered renders update count, preserve expanded state and keep every record accessible',()=>{
 const f=fixture();compact.mount(f.win);const fold=f.win.document.getElementById('invoiceRecordsFold');fold.open=true;
 for(let i=0;i<24;i++)f.tbody.append(new f.Element('tr'));
 f.mutate();f.flush();assert.equal(f.win.document.getElementById('invoiceRecordsCount').textContent,'25 invoices in this view');assert.equal(fold.open,true);assert.equal(f.tbody.children.length,25);
 f.tbody.children=[];f.emit('bwc:invoices-loaded');f.flush();assert.equal(f.win.document.getElementById('invoiceRecordsCount').textContent,'0 invoices in this view');assert.equal(fold.open,true);
 f.emit('bwc:invoice-saved');f.flush();assert.equal(fold.open,true);
});
test('branch and business changes collapse the list without clearing filters or unsaved entries',()=>{
 const f=fixture();compact.mount(f.win);const fold=f.win.document.getElementById('invoiceRecordsFold');
 for(const name of ['bwc:branch-ready','bwc:business-ready']){fold.open=true;f.emit(name);f.flush();assert.equal(fold.open,false);assert.equal(f.form.value,'Unsaved client');assert.equal(f.heading.value,'December 2026');assert.equal(f.row.onclick(),42);}
});
test('presentation assets are cache-versioned, responsive, scoped and cannot write records',()=>{
 const js=read('invoice-register-compact.js'),css=read('invoice-register-compact.css'),html=read('index.html'),sw=read('sw.js');
 assert.doesNotMatch(js,/\.rpc\(|fetch\(|\.from\(|localStorage|innerHTML|remove\(|deleteInvoice\(|createInvoice\(|editInvoice\(/);
 assert.match(js,/createElement\('details'\)/);assert.match(js,/body.append\(table\)/);
 assert.match(css,/max-height:480px/);assert.match(css,/overflow:auto/);assert.match(css,/position:sticky/);assert.match(css,/:focus-visible/);assert.match(css,/@media\(max-width:720px\)/);
 for(const file of ['invoice-register-compact.js','invoice-register-compact.css']){assert.ok(html.includes(file+'?v=20261205-register'));assert.ok(sw.includes(file+'?v=20261205-register'));}
 const cacheVersion=sw.match(/bwc-invoice-offline-v(\d+)-/)[1],reportedVersion=sw.match(/ready:checks.every\(Boolean\),version:(\d+)/)[1];assert.equal(cacheVersion,reportedVersion);assert.ok(Number(cacheVersion)>=73);
});
