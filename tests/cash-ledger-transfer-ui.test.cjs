const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../cash-funds-online.js'),'utf8');

function fixture(owner=true,spend=true){
 const document={querySelector:()=>null,addEventListener(){},documentElement:{}};
 const sandbox={window:{},document,localStorage:{getItem:()=> 'branch-a'},MutationObserver:class{observe(){}},setTimeout(){},clearTimeout(){}};
 const injected=source.replace(' setTimeout(start,300);',' window.testFunds={namedBankRoute,ledgerActions,setState:s=>state=s};');
 vm.runInNewContext(injected,sandbox);
 const state={enabled:true,branch_id:'branch-a',owner,bank_visible:owner,accounts:[
  {id:'bank-a',name:'CIB',kind:'bank',balance:owner?100000:null,can_spend:owner&&spend},
  {id:'person-a',name:'QA Person <A>',kind:'person',balance:6501,can_spend:spend},
  {id:'person-b',name:'QA Person B',kind:'person',balance:3000,can_spend:spend},
  {id:'cih-a',kind:'cih',can_spend:spend},
  {id:'archived-a',kind:'person',archived:true,can_spend:spend}
 ]};
 const api=sandbox.window.testFunds;api.setState(state);return {api,state};
}
test('deposit and withdrawal routes are fixed to the selected name and branch bank',()=>{
 const {api}=fixture();
 const deposit=api.namedBankRoute('person-a','deposit'),withdraw=api.namedBankRoute('person-a','withdraw');
 assert.equal(deposit.from.id,'person-a');assert.equal(deposit.to.id,'bank-a');
 assert.equal(withdraw.from.id,'bank-a');assert.equal(withdraw.to.id,'person-a');
 assert.equal(api.namedBankRoute('person-b','deposit').from.id,'person-b');
});
test('staff can prepare a deposit without seeing a private bank balance, but not withdrawal',()=>{
 const {api,state}=fixture(false);
 assert.equal(api.namedBankRoute('person-a','deposit').from.balance,6501);
 assert.equal(api.namedBankRoute('person-a','deposit').to.balance,null);
 assert.throws(()=>api.namedBankRoute('person-a','withdraw'),/business owner/);
 const html=api.ledgerActions(state.accounts[1]);
 assert.match(html,/data-fund-deposit="person-a"/);assert.doesNotMatch(html,/data-fund-withdraw/);
 assert.match(html,/QA Person &lt;A&gt;/);
});
test('read-only staff and archived or other-kind accounts have no bank transfer actions',()=>{
 const {api,state}=fixture(false,false);
 const html=api.ledgerActions(state.accounts[1]);assert.doesNotMatch(html,/<button/);
 for(const a of [state.accounts[0],state.accounts[3],state.accounts[4]])assert.equal(api.ledgerActions(a),'');
 assert.throws(()=>api.namedBankRoute('person-a','deposit'),/edit access/);
 for(const id of ['cih-a','archived-a','missing'])assert.throws(()=>api.namedBankRoute(id,'deposit'),/no longer available/);
});
test('owner ledger actions use the selected name; disabled branch and invalid direction fail closed',()=>{
 const {api,state}=fixture();
 const html=api.ledgerActions(state.accounts[1]);
 assert.match(html,/data-fund-deposit="person-a"/);assert.match(html,/data-fund-withdraw="person-a"/);
 assert.doesNotMatch(html,/person-b/);
 assert.throws(()=>api.namedBankRoute('person-a','unknown'),/valid bank transfer/);
 state.branch_id='branch-b';assert.throws(()=>api.namedBankRoute('person-a','deposit'),/no longer available/);
});
