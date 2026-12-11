const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.join(__dirname,'..'),source=fs.readFileSync(path.join(root,'expense-online.js'),'utf8');
function fixture(){
 const fields={},alerts=[],calls=[],storage={'bwc-active-branch':'tomas'},button={disabled:false,textContent:'Save all receipt items to Expenses'};
 const field=(id,value)=>fields[id]={value,insertAdjacentElement(_,node){fields[node.id]=node}};
 for(const [id,value] of Object.entries({receiptSupplier:'QA staff',receiptNumber:'QA-ONLY',receiptDate:'2026-12-05',receiptPayment:'Fund:person',exDescription:'QA salary',exAmount:'3300',exDate:'2026-12-05',exPayment:'Fund:person',exQty:'1'}))field(id,value);
 fields.expenseOnlineStatus={textContent:''};
 let respond=async()=>({error:{code:'P0001',message:'Insufficient funds in the selected payment source.'}}),serial=0;
 const document={getElementById:id=>id==='bwc-expenses-loading-style'?{}:fields[id]||null,addEventListener(){},dispatchEvent(){},head:{appendChild(){}},body:{contains:()=>true},
  createElement(){return {setAttribute(){},textContent:''}},querySelector:selector=>selector==='[data-receipt-save]'?button:null,
  querySelectorAll:selector=>selector==='#receiptItems tbody tr'?[{querySelectorAll:()=>['QA salary','Salaries & Wages','1','PHP 3,300.00','PHP 3,300.00'].map(textContent=>({textContent}))}]:[]};
 const window={BWCFunds:{enabled:()=>true,sourceName:()=> 'QA Person',sourceInfo:()=>({name:'QA Person',balance:100,opening_date:'2026-12-04'})}};
 const sandbox={window,document,localStorage:{getItem:k=>storage[k]||null},setTimeout(){},alert:s=>alerts.push(s),Event:class{},console,crypto:{randomUUID:()=>`request-${++serial}`}};
 vm.runInNewContext(source.replace(/\}\)\(\);\s*$/,'window.qa={expenseSaveProblem,updateExpenseSourceHints,saveReceipt,saveExpense,saveFundExpenses,setup(client){db=client;businessId="test-business";userId="test-user";}};})();'),sandbox);
 window.qa.setup({rpc:async(name,args)=>{calls.push({name,args:JSON.parse(JSON.stringify(args))});return respond(name,args)}});
 return {api:window.qa,fields,alerts,calls,button,window,setResponse:f=>respond=f};
}
test('insufficient balance says what to correct, not change the real date',()=>{
 const f=fixture(),text=f.api.expenseSaveProblem({message:'Insufficient funds in the selected payment source.'},'receipt',[{payment_method:'Fund:person',expense_date:'2026-12-05'}]);
 assert.match(text,/Receipt items were not saved/);assert.match(text,/QA Person/);assert.match(text,/2026-12-05/);assert.match(text,/missing actual cash-in or transfer/);assert.match(text,/Late encoding is allowed/);assert.match(text,/do not change the actual date/i);
});
test('opening-date and negative-day failures give distinct safe next steps',()=>{
 const {api}=fixture();assert.match(api.expenseSaveProblem({message:'Set an opening first and use a date on or after it.'},'single',[]),/already included in the opening balance/);
 assert.match(api.expenseSaveProblem({message:'This date would make the cash ledger negative. Review the actual payment date.'},'single',[]),/missing cash-in or transfer on its actual date/);
});
test('network and unknown errors never claim a save did not commit',()=>{
 const {api}=fixture();for(const message of ['Failed to fetch','upstream request timeout','Unknown error']){
  const text=api.expenseSaveProblem({message},'receipt',[]);assert.match(text,/could not be confirmed/);assert.match(text,/Check the Expenses list and cash ledger/);assert.doesNotMatch(text,/were not saved|was not saved/);
 }
});
test('receipt rejection preserves every input, releases button and reuses request on retry',async()=>{
 const f=fixture(),before=JSON.stringify(Object.fromEntries(Object.entries(f.fields).filter(([,x])=>'value' in x).map(([k,x])=>[k,x.value])));
 await f.api.saveReceipt();await f.api.saveReceipt();assert.equal(f.calls.length,2);assert.equal(f.calls[0].args.p_request,f.calls[1].args.p_request);
 assert.equal(f.calls[0].args.p_input[0].expense_date,'2026-12-05');assert.equal(f.calls[0].args.p_input[0].unit_amount,3300);
 assert.equal(JSON.stringify(Object.fromEntries(Object.entries(f.fields).filter(([,x])=>'value' in x).map(([k,x])=>[k,x.value]))),before);
 assert.equal(f.button.disabled,false);assert.match(f.alerts[0],/not enough recorded funds/);
});
test('thrown receipt/single requests keep form usable and retry identity unchanged',async()=>{
 const f=fixture();f.setResponse(async()=>{throw new Error('Failed to fetch')});
 await f.api.saveReceipt();await f.api.saveReceipt();assert.equal(f.button.disabled,false);assert.equal(f.calls[0].args.p_request,f.calls[1].args.p_request);
 await f.api.saveExpense();await f.api.saveExpense();assert.equal(f.calls[2].args.p_request,f.calls[3].args.p_request);assert.match(f.alerts[3],/could not be confirmed/);assert.equal(f.fields.exDate.value,'2026-12-05');
});
test('source hints distinguish zero, private and stale branch state without writing money',()=>{
 const f=fixture();f.api.updateExpenseSourceHints();assert.match(f.fields['receiptPayment-fund-balance'].textContent,/last loaded balance PHP 100.00/);
 f.window.BWCFunds.sourceInfo=()=>({name:'Petty Cash',balance:0,opening_date:'2026-12-04'});f.api.updateExpenseSourceHints();assert.match(f.fields['receiptPayment-fund-balance'].textContent,/PHP 0.00/);
 f.window.BWCFunds.sourceInfo=()=>({name:'CIB',balance:null,opening_date:null});f.api.updateExpenseSourceHints();assert.match(f.fields['receiptPayment-fund-balance'].textContent,/private/);assert.doesNotMatch(f.fields['receiptPayment-fund-balance'].textContent,/PHP 0/);
 f.window.BWCFunds.enabled=()=>false;f.api.updateExpenseSourceHints();assert.equal(f.fields['receiptPayment-fund-balance'].textContent,'');assert.equal(f.calls.length,0);
});
test('fund metadata never exposes hidden bank balances or another branch',()=>{
 const src=fs.readFileSync(path.join(root,'cash-funds-online.js'),'utf8'),storage={branch:'tomas'},box={window:{},document:{querySelector:()=>null,addEventListener(){},documentElement:{}},localStorage:{getItem:()=>storage.branch},MutationObserver:class{observe(){}},setTimeout(){},clearTimeout(){}};
 vm.runInNewContext(src.replace(' setTimeout(start,300);',' window.qaState=s=>state=s;'),box);
 const state={enabled:true,branch_id:'tomas',bank_visible:false,accounts:[{id:'bank',name:'CIB',kind:'bank',balance:12345,opening_date:'2026-12-04'},{id:'person',name:'QA',kind:'person',balance:100,opening_date:'2026-12-04',can_spend:true}]};box.window.qaState(state);
 const api=box.window.BWCFunds;assert.equal(api.sourceInfo('Fund:bank').balance,null);assert.equal(api.sourceInfo('Fund:bank').opening_date,null);assert.equal(api.sourceInfo('Fund:person').balance,100);
 storage.branch='rosa';assert.equal(api.sourceInfo('Fund:person'),null);
});

test('expense-only approval is visible without suggesting an invented cash-in or date change',()=>{
 const f=fixture();f.window.BWCFunds.sourceInfo=()=>({name:'Harry',balance:-5086,opening_date:'2026-11-26',allow_negative_expenses:true});
 f.api.updateExpenseSourceHints();const text=f.fields['receiptPayment-fund-balance'].textContent;
 assert.match(text,/Owner-approved/);assert.match(text,/including historical balances/);assert.match(text,/Keep the actual expense date/);assert.match(text,/does not add cash/);assert.match(text,/recorded balance is negative/);assert.doesNotMatch(text,/server checks available funds/);
 f.window.BWCFunds.sourceInfo=()=>({name:'Dexter',balance:100});f.api.updateExpenseSourceHints();assert.doesNotMatch(f.fields['receiptPayment-fund-balance'].textContent,/Owner-approved/);
});
test('published and offline expense scripts share the new version',()=>{
 const index=fs.readFileSync(path.join(root,'index.html'),'utf8'),sw=fs.readFileSync(path.join(root,'sw.js'),'utf8');
 for(const name of ['expense-online','cash-funds-online']){const asset=index.match(new RegExp(name+'\\.js\\?v=[^"\']+'))[0];assert.ok(sw.includes(asset));}
});
