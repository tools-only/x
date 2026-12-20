import assert from 'node:assert/strict';
import {appendFileSync,mkdtempSync,readFileSync,existsSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {installPiHost} from '../packages/cognitive-harness/src/kernel/host_pi.ts';

function host(){
 const root=mkdtempSync(join(tmpdir(),'pin-scope-probe-'));
 const tools=new Map<string,any>(),commands=new Map<string,any>(),hooks=new Map<string,any>();
 installPiHost({registerTool:(x:any)=>tools.set(x.name,x),registerCommand:(n:string,x:any)=>commands.set(n,x),on:(n:string,f:any)=>hooks.set(n,f)} as any,{root,prime:[true,true,true,true],evolutionEnabled:true,submission:{name:'submit_candidate',detailsKey:'candidate'},adapter:{domainId:'pin_scope_probe',describe:()=>({taskPrompt:'public probe',nativeTools:[{name:'submit_candidate'}],unitName:'unit',budgets:{},defaultEvolution:{mode:'on_events',onEvents:['invalid'],maxRounds:4}}),onInput:(raw:any)=>[{unitId:raw.iteration,actor:'system',kind:'input',payload:raw}],onReceipt:(raw:any)=>[{unitId:raw.iteration,actor:'system',kind:'receipt',payload:raw}],closeUnit:(raw:any)=>({unitId:raw.iteration,valid:false,done:false,failures:1,provenance:'evaluator',summary:'settled'})} as any});
 const sync=async(event:any)=>{appendFileSync(join(root,'public-events.jsonl'),JSON.stringify(event)+String.fromCharCode(10));await commands.get('_cognitive_sync').handler(String(event.sequence));return JSON.parse(readFileSync(join(root,'sync-'+event.sequence+'.json'),'utf8'));};
 return {root,tools,commands,hooks,sync};
}

for(const delayed of [true,false])test(delayed?'old A receipt rejected after new B input without consuming pin':'normal B receipt resolves current pin',async()=>{
 const h=host();
 await h.sync({sequence:1,type:'input',task:{iteration:1}});
 const a=await h.tools.get('submit_candidate').execute('A',{action:{answer:'A'}});
 const receiptA={iteration:1,action_id:a.details.action_id,status:'rejected',valid:false,episode_complete:true};
 assert.notEqual((await h.sync({sequence:2,type:'receipt',receipt:receiptA})).ok,false);
 await h.commands.get('_cognitive_adapt').handler('',{model:{id:'scripted',provider:'mock'},thinkingLevel:'off',modelRegistry:{streamSimple:()=>({result:async()=>({role:'assistant',stopReason:'toolUse',usage:{},content:[{type:'toolCall',id:'finish',name:'finish_evolution',arguments:{decision:'no_change',note:'probe',next_experiment:{hypothesis:'check next public input',test:'public experiment',expected:'record receipt',ttl:2}}}]})})}});
 const pinPath=join(h.root,'pinned-experiment.json');const original=JSON.parse(readFileSync(pinPath,'utf8'));
 assert.equal(original.id,'exp@2');assert.equal(original.age,0);
 await h.sync({sequence:3,type:'input',task:{iteration:2}});
 let outcome:any,result:any,b:any;
 if(delayed){
  result=await h.sync({sequence:4,type:'receipt',receipt:receiptA});
  assert.equal(result.ok,false);assert.match(result.error,/does not match a submitted proposal/);
  assert.deepEqual(JSON.parse(readFileSync(pinPath,'utf8')),original);
  assert.equal(existsSync(join(h.root,'experiment-outcomes.jsonl')),false);
 }else{
  b=await h.tools.get('submit_candidate').execute('B',{action:{answer:'B'}});
  result=await h.sync({sequence:4,type:'receipt',receipt:{iteration:2,action_id:b.details.action_id,status:'rejected',valid:false,episode_complete:true}});
  assert.notEqual(result.ok,false);assert.equal(existsSync(pinPath),false);
  outcome=JSON.parse(readFileSync(join(h.root,'experiment-outcomes.jsonl'),'utf8').trim());
  assert.equal(outcome.id,original.id);assert.equal(outcome.status,'resolved');
 }
 const report={root:h.root,scenario:delayed?'A settled then pin then B then duplicate A':'A settled then pin then B then B receipt',original_pin:original,receipt_action_id:delayed?receiptA.action_id:b.details.action_id,sync_result:result,outcome:outcome??null};
 writeFileSync(join(h.root,'probe-result.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
 await h.hooks.get('session_shutdown')({});
});
