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
    rows=[]; summaries=[]
    for run in sorted((manifest_path.parent/'runs').glob('*')):
        public=read_rows(run/'harness_pi/public-events.jsonl')
        process=read_rows(run/'harness_pi/process-evidence.jsonl')
        for event in public:
            if event.get('type')!='input': continue
            sequence=event['sequence']
            linked=[{'ref':f'{run.name}/harness_pi/process-evidence.jsonl:{i+1}','event':p} for i,p in enumerate(process) if p.get('input_sequence')==sequence]
            rows.append({'run':run.name,'opportunity':f'{run.name}-input-{sequence}','input_sequence':sequence,
                'opportunity_status':'candidate_requires_independent_review','evidence':linked,
                'verdict':{key:'unknown' for key in ('O','D','P','X','T','F','R','X2')},
                'reason':'Mechanical association only; no semantic adoption or causality classification.'})
        costs=json.loads((run/'cost.json').read_text()) if (run/'cost.json').exists() else {}
        summaries.append({'run':run.name,'calls':costs.get('calls'),'reserved_upper_bound_usd':costs.get('reserved_upper_bound_usd'),'actual_billed_usd':costs.get('actual_billed_usd'),'inputs':sum(e.get('type')=='input' for e in public)})
    with (out/'opportunities.jsonl').open('w',encoding='utf-8') as stream:
        for row in rows: stream.write(json.dumps(row,ensure_ascii=False)+'\n')
    with (out/'pairs.csv').open('w',encoding='utf-8',newline='') as stream:
        writer=csv.DictWriter(stream,fieldnames=['run','calls','reserved_upper_bound_usd','actual_billed_usd','inputs']); writer.writeheader(); writer.writerows(summaries)
    (out/'audit.md').write_text(f'# V0.1.5 mechanical audit\n\nBatch: {manifest["batch_id"]}\n\n{len(summaries)} runs; {len(rows)} candidate input opportunities.\n\nAll O/D/P/X/T/F/R/X2 semantic verdicts remain unknown pending independent review. No input is silently removed for no publication, failure, or non-use. Reservations are conservative bounds, never billed amounts. B/C comparison requires verified allocation, common input/tool hashes, and downstream action review; this report does not infer those from names or scores.\n',encoding='utf-8')
    return rows

if __name__=='__main__':
    parser=argparse.ArgumentParser(); parser.add_argument('--manifest',type=Path,required=True); parser.add_argument('--out',type=Path,required=True); args=parser.parse_args(); audit(args.manifest,args.out)
