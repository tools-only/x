"""Read-only evidence reconstruction. Semantic adoption stays unknown."""
from __future__ import annotations
import argparse
import csv
import hashlib
import json
from pathlib import Path

def read_rows(path):
    if not path.exists(): return []
    return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines() if line.strip()]

def audit(manifest_path:Path,out:Path):
    manifest=json.loads(manifest_path.read_text(encoding='utf-8')); out.mkdir(parents=True,exist_ok=True)
    rows=[]; summaries=[]; timelines=[]
    for run in sorted((manifest_path.parent/'runs').glob('*')):
        public=read_rows(run/'harness_pi/public-events.jsonl')
        process=read_rows(run/'harness_pi/process-evidence.jsonl')
        requests=read_rows(run/'harness_pi/task-requests.jsonl')
        reviews=read_rows(run/'harness_pi/adapt-requests.jsonl')
        for event in public:
            if event.get('type')!='input': continue
            sequence=event['sequence']
            linked=[{'ref':f'{run.name}/harness_pi/process-evidence.jsonl:{i+1}','event':p} for i,p in enumerate(process) if p.get('input_sequence')==sequence]
            next_sequence=next((p['sequence'] for p in public if p.get('type')=='input' and p['sequence']>sequence),None)
            timeline=[]
            for file,events,identity in (
                ('public-events.jsonl',public,'sequence'),
                ('process-evidence.jsonl',process,'sequence'),
                ('task-requests.jsonl',requests,'input_sequence'),
                ('adapt-requests.jsonl',reviews,'boundary_sequence'),
            ):
                for index,item in enumerate(events,1):
                    value=item.get(identity)
                    if not isinstance(value,int) or value<sequence or (next_sequence is not None and value>=next_sequence): continue
                    timeline.append({'source':file,'line':index,'sequence':value,
                        'event_type':item.get('type','task_request' if file=='task-requests.jsonl' else 'adapt_request'),
                        **{key:item[key] for key in ('timestamp','process_instance','component','version','hash','workflow_call','op_index','phase','tool','tool_version','tool_hash','ok','request_sequence','round','pass','reflect_track','review_state','submission_call_id') if key in item}})
            timelines.append({'run':run.name,'input_sequence':sequence,'events':timeline,
                'missing_identity_policy':'Events without exact boundary identity are not attached. Cross-file event order remains unknown without shared identity.',
                'semantic_verdict':'unknown'})
            rows.append({'run':run.name,'opportunity':f'{run.name}-input-{sequence}','input_sequence':sequence,
                'opportunity_status':'candidate_requires_independent_review','evidence':linked,
                'verdict':{key:'unknown' for key in ('O','D','P','X','T','F','R','X2')},
                'reason':'Mechanical association only; no semantic adoption or causality classification.'})
        costs=json.loads((run/'cost.json').read_text()) if (run/'cost.json').exists() else {}
        meta=json.loads((run/'run_meta.json').read_text()) if (run/'run_meta.json').exists() else {}
        summaries.append({'run':run.name,'status':meta.get('status','started_unknown'),'calls':costs.get('calls'),'reserved_upper_bound_usd':costs.get('reserved_upper_bound_usd'),'actual_billed_usd':costs.get('actual_billed_usd'),'inputs':sum(e.get('type')=='input' for e in public)})
    observed={row['run'] for row in summaries}
    for planned in manifest.get('order',[]):
        if planned not in observed:
            summaries.append({'run':planned,'status':'not_run','calls':None,'reserved_upper_bound_usd':None,'actual_billed_usd':None,'inputs':0})
    with (out/'opportunities.jsonl').open('w',encoding='utf-8') as stream:
        for row in rows: stream.write(json.dumps(row,ensure_ascii=False)+'\n')
    (out/'lifecycle-timeline.jsonl').write_text(chr(10).join(json.dumps(row,ensure_ascii=False) for row in timelines)+chr(10),encoding='utf-8')
    with (out/'pairs.csv').open('w',encoding='utf-8',newline='') as stream:
        writer=csv.DictWriter(stream,fieldnames=['run','status','calls','reserved_upper_bound_usd','actual_billed_usd','inputs']); writer.writeheader(); writer.writerows(summaries)
    (out/'audit.md').write_text(f'# V0.1.5 mechanical audit\n\nBatch: {manifest["batch_id"]}\n\n{len(summaries)} runs; {len(rows)} candidate input opportunities.\n\nAll O/D/P/X/T/F/R/X2 semantic verdicts remain unknown pending independent review. No input is silently removed for no publication, failure, or non-use. Reservations are conservative bounds, never billed amounts. B/C comparison requires verified allocation, common input/tool hashes, and downstream action review; this report does not infer those from names or scores.\n',encoding='utf-8')
    return rows

if __name__=='__main__':
    parser=argparse.ArgumentParser(); parser.add_argument('--manifest',type=Path,required=True); parser.add_argument('--out',type=Path,required=True); args=parser.parse_args(); audit(args.manifest,args.out)
