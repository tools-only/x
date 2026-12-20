import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Type } from '@sinclair/typebox';
import { installPiHost } from '../../packages/cognitive-harness/src/kernel/host_pi.ts';
import type { DomainAdapter } from '../../packages/cognitive-harness/src/kernel/domain_adapter.ts';

export default function(pi: any) {
  const config = JSON.parse(readFileSync(process.env.FRONTIER_PI_CONFIG!, 'utf8'));
  const toolDefinitions = new Map<string, any>();
  const original = pi.registerTool.bind(pi);
  const wrapped = {...pi, registerTool:(tool:any) => {toolDefinitions.set(tool.name,tool); original(tool);}};
  const adapter: DomainAdapter = {
    domainId: 'v015_symbolic_regression',
    objectiveContext: () => ({ task:config.task_prompt, workspace:config.workspace, current_input_file:config.workspace+'/current.json', public_data_root:config.public_root }),
    describe: () => ({ taskPrompt: config.task_prompt, nativeTools: [{name:'submit_candidate'}], unitName:'regression problem', budgets:{} }),
    onInput: (raw: any) => [{unitId:raw.iteration, actor:'system', kind:'input', payload:raw.task}],
    onReceipt: (raw: any) => [{unitId:raw.iteration, actor:'system', kind:'receipt', provenance:'evaluator', payload:raw}],
    closeUnit: (raw: any) => ({unitId:raw.iteration, valid:raw.valid === true, score:raw.score, done:false, failures:raw.valid ? 0 : 1, provenance:'evaluator', summary:raw.summary, artifactHash:raw.sha256}),
  };
  installPiHost(wrapped, {
    root:config.root, adapter, prime:[true,true,true,true],
    reviewPrompt:'Review the actual task evidence and your current components. Improve or retain them as you judge useful. Do not claim an experiment was executed without a receipt. Finish using finish_evolution.',
    evolutionEnabled:true, seedMethodSkill:false, experimentAudit:true, experimentRunId:config.run_id,
    consultPolicy:{allowTransient:true,maxPerUnit:4,enableReadonlyVerify:true,maxVerifyRounds:4,allowDuringAdapt:true},
    defaultEvolution:config.evolution_schedule ?? {mode:'on_events', onEvents:['invalid','no_progress','milestone'], minNoProgressStreak:2, milestoneEveryN:4, strategyEveryN:8, maxRounds:4},
    controlBudgets:{maxModelCalls:config.max_model_calls, maxWallMs:config.max_wall_seconds*1000},
    publicBudget:()=>{
      try {
        const value=JSON.parse(readFileSync(config.budget_state,'utf8'));
        if(value.source!=='proxy_admission') return null;
        // Count snapshots change at every admission/release. Time continues to
        // elapse even when no transport event occurs between model turns.
        if(typeof value.wallSecondsRemaining==='number') value.wallSecondsRemaining=Math.max(0,value.wallSecondsRemaining-Math.max(0,Date.now()-value.sampledAt)/1000);
        return value;
      } catch { return null; }
    },
    workspacePolicy:{workspaceRoot:config.workspace, readonlyPaths:[config.public_root], denyPaths:config.deny_paths, enableWorkTool:false, enablePythonTool:true, pythonCwd:config.workspace, pythonCommand:config.python_command, researchPythonCommand:config.research_python_command, pythonTimeoutMs:10000, maxToolCallsPerUnit:24},
    submission:{name:'submit_candidate', detailsKey:'candidate',
      description:'Submit an expression and optional p0..p3 constants for the current regression problem. One submission closes this problem; the next problem and feedback follow.',
      parameters:Type.Object({expression:Type.String(), parameters:Type.Optional(Type.Record(Type.String(),Type.Number())),decision:Type.Optional(Type.String({description:'Optional public account of what was tested or why a pinned experiment was superseded.'}))}),
      prepareSubmission:(args) => {
        if(typeof args.expression !== 'string') return {ok:false, error:'expression is required'};
        const action = {expression:args.expression, parameters:args.parameters ?? {}};
        return {ok:true, action:{...action,...(typeof args.decision==='string'?{decision:args.decision}:{})}, artifactSha256:createHash('sha256').update(JSON.stringify(action)).digest('hex')};
      }},
    queryMarker:'## Current regression task',
  });
  pi.registerCommand('_v015_initialize',{description:'Publish frozen service tools and optional controlled components before the first input.',handler:async (_args:any,ctx:any)=>{
    const reflect=toolDefinitions.get('reflect_component');
    const read=toolDefinitions.get('read_component');
    const records=[];
    for(const [index,component] of config.initial_components.entries()){
      const result=await reflect.execute(`initialize-${index}`,component,undefined,undefined,ctx);
      if(result.isError) throw Error(JSON.stringify(result));
      const active=await read.execute(`initialize-read-${index}`,{kind:component.kind,name:component.name},undefined,undefined,ctx);
      if(active.isError) throw Error(JSON.stringify(active));
      records.push({origin:'controlled initialization; not autonomous discovery',component,result,active});
    }
    const {writeFileSync}=await import('node:fs');
    writeFileSync(config.initialization_record,JSON.stringify(records,null,2));
    return {ok:true,count:records.length};
  }});
}
