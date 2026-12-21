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
  const portfolio = () => config.portfolio_file ? JSON.parse(readFileSync(config.portfolio_file,'utf8')) : undefined;
  const adapter: DomainAdapter = {
    domainId: 'v015_symbolic_regression',
    objectiveContext: () => ({ task:config.task_prompt, workspace:config.workspace, current_input_file:config.workspace+'/current.json', public_data_root:config.public_root, candidate_portfolio:portfolio() }),
    reviewBrief: () => {
      const candidates = portfolio();
      return { candidate_portfolio:candidates, control_valid_domains:{
        ...(candidates ? {parentSelection:['root','best','diverse','latest','keep_draft',...candidates.candidates.map((row:any)=>row.candidate_id)]} : {}),
        unitTurnBudget:{min:1,max:48,default:24,scope:'Next unit tool-call allowance; global request and wall budgets still apply.'},
      }};
    },
    describe: () => ({ taskPrompt: config.task_prompt, nativeTools: [{name:'submit_candidate'}], unitName:'regression problem', budgets:{},
      wiredControlKeys: ['phase','verifyBeforeSubmit','unitTurnBudget',...(config.portfolio_file ? ['parentSelection'] : [])] }),
    onInput: (raw: any) => [{unitId:raw.iteration, actor:'system', kind:'input', payload:raw.task}],
    onReceipt: (raw: any) => [{unitId:raw.iteration, actor:'system', kind:'receipt', provenance:'evaluator', payload:raw}],
    closeUnit: (raw: any) => ({unitId:raw.iteration, valid:raw.valid === true, score:raw.score, done:false, failures:raw.valid ? 0 : 1, provenance:'evaluator', summary:raw.summary, artifactHash:raw.sha256}),
  };
  installPiHost(wrapped, {
    root:config.root, adapter, prime:[true,true,true,true],
    reviewPrompt:'Review the actual task evidence and your current components. Improve or retain them as you judge useful. Do not claim an experiment was executed without a receipt. Finish using finish_evolution.',
    reviewPrompts:{
      engineering_l1_l3: 'Review task-specific engineering reuse and objective evidence (L1-L3). Identify recurring execution work or interface failures across the available method trajectory, including creation, repeated inline computation and debugging. A cheap cached final round does not establish that earlier execution work was reusable. Evaluate the remaining opportunities to recover implementation cost. Existing components can be retained, revised or retired; executable tools can replace repeated computation when useful. Publication and exposure are not execution. Distinguish submitted explanations from observed calls and outcomes. Finish using finish_evolution; no_change is valid.',
      strategy_l4_l5: 'Review the problem-solving method and how it is investigated and revised (L4-L5), across the available task trajectory. Distinguish a reusable decision or experiment procedure from a solution to one input. Evaluate the current method across its cumulative investigation, execution, debugging and review costs, together with remaining opportunities. A solved instance or cheap cached final round alone does not establish an efficient reusable method. Examine actual evidence for the current method and its limits; scores from independent tasks are not a progress delta. If investigation would help, consult with readonly_verify can investigate a bounded question in isolation; selected tools carry their current source to the researcher. You decide whether the returned evidence warrants adoption. Method knowledge can live in skills or memory; executable tools and orchestration can implement computation or control the next task preparation. Choose the representation that does useful work. Inspect the existing component identity and version when evaluating or revising it, so subsequent calls and feedback can be related to that method. A published description is not an executed method, and a resolved experiment is not proof of its hypothesis. Use observed actions and receipts to judge execution and counterevidence. Retention, reasonable non-use and no_change are valid. Finish using finish_evolution.',
    },
    evolutionEnabled:true, seedMethodSkill:false, experimentAudit:true, experimentRunId:config.run_id,
    validateControls: controls => {
      if (controls.parentSelection === undefined) return;
      const modes=['root','best','diverse','latest','keep_draft'];
      if (!config.portfolio_file || typeof controls.parentSelection !== 'string'
          || (!modes.includes(controls.parentSelection) && !portfolio()?.candidates.some((row:any)=>row.candidate_id===controls.parentSelection)))
        throw Error('parentSelection requires candidate rounds and root, best, diverse, latest, keep_draft, or a current candidate_id');
    },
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
    workspacePolicy:{workspaceRoot:config.workspace, readonlyPaths:[config.public_root], denyPaths:config.deny_paths, enableWorkTool:false, enablePythonTool:true, pythonCwd:config.workspace, pythonCommand:config.python_command, researchPythonCommand:config.research_python_command, pythonTimeoutMs:10000, maxToolCallsPerUnit:24, minToolCallsPerUnit:1},
    submission:{name:'submit_candidate', detailsKey:'candidate',
      description:config.portfolio_file ? 'Submit an expression for the current candidate round. Feedback and remaining rounds follow. Optional parent_id declares an existing candidate in this problem; omission starts an unlinked candidate.' : 'Submit an expression and optional p0..p3 constants for the current regression problem. One submission closes this problem; the next problem and feedback follow.',
      parameters:Type.Object({expression:Type.String(), parameters:Type.Optional(Type.Record(Type.String(),Type.Number())), ...(config.portfolio_file ? {parent_id:Type.Optional(Type.String())} : {}),decision:Type.Optional(Type.String({description:'Optional public account of what was tested or why a pinned experiment was superseded.'}))}),
      prepareSubmission:(args) => {
        if(typeof args.expression !== 'string') return {ok:false, error:'expression is required'};
        if(args.parent_id !== undefined && !portfolio()?.candidates.some((row:any)=>row.candidate_id===args.parent_id)) return {ok:false,error:'parent_id must identify an existing candidate in the current problem'};
        const action = {expression:args.expression, parameters:args.parameters ?? {}};
        return {ok:true, action:{...action,...(typeof args.decision==='string'?{decision:args.decision}:{}),...(args.parent_id !== undefined?{parent_id:args.parent_id}:{})}, artifactSha256:createHash('sha256').update(JSON.stringify(action)).digest('hex')};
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
