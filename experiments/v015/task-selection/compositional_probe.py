import json, itertools, tempfile, time
from pathlib import Path
import numpy as np
from experiments.v015.symbolic_regression.task import prepare_assets
results=[]
with tempfile.TemporaryDirectory() as temp:
 for tier in ('hard','compositional'):
  manifest=prepare_assets(Path(temp)/tier,seed=73418,count=6,tier=tier)
  for i,item in enumerate(manifest['instances']):
   tr=np.loadtxt(Path(item['public_dir'])/'train.csv',delimiter=',',skiprows=1)
   va=np.loadtxt(Path(item['public_dir'])/'validation.csv',delimiter=',',skiprows=1)
   degree=[p for p in itertools.product(range(4),repeat=tr.shape[1]-1) if sum(p)<=3]
   def basis(x):
    cols=[np.prod(x**np.array(p),axis=1) for p in degree]
    for k in range(x.shape[1]): cols.extend([np.sin(x[:,k]),np.cos(x[:,k]),np.exp(-x[:,k]**2)])
    for a,b in itertools.combinations(range(x.shape[1]),2):cols.extend([np.sin(x[:,a]*x[:,b]),np.cos(x[:,a]*x[:,b])])
    return np.column_stack(cols)
   started=time.perf_counter()
   a=basis(tr[:,:-1]);av=basis(va[:,:-1])
   c=np.linalg.lstsq(a,tr[:,-1],rcond=None)[0]
   nmse=float(np.mean((av@c-va[:,-1])**2)/np.var(va[:,-1]))
   results.append({'tier':tier,'index':i,'id':item['id'],'validation_nmse':nmse,'columns':a.shape[1],'elapsed_seconds':time.perf_counter()-started})
result={'seed':73418,'description':'Developer-only fixed generic cubic and trigonometric basis; not Agent behavior, not a universal hardness test; no hidden evaluation used to fit or select. All six instances retained.','rows':results}
out=Path('experiments/v015/task-selection/compositional-probe.json')
out.write_text(json.dumps(result,indent=2))
print(json.dumps(result,indent=2))
