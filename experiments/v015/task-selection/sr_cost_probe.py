"""Evaluator timing and method counterexamples. No agent or SR solver is run."""
import csv
import io
import json
import platform
import subprocess
import sys
from pathlib import Path
import time
import urllib.request

import numpy as np
import scipy
from scipy.optimize import least_squares

ROOT = Path(__file__).resolve().parent
URL = 'https://raw.githubusercontent.com/florianBachinger/FeynmanEquations-Python/main/generate/src/FeynmanEquations.csv'
cache = ROOT / 'FeynmanEquations.csv'
if not cache.exists():
    with urllib.request.urlopen(URL, timeout=30) as response:
        cache.write_bytes(response.read())
rows = list(csv.DictReader(io.StringIO(cache.read_text('utf-8-sig'))))
rng = np.random.default_rng(73418)
names = ['I.6.2a', 'I.12.1', 'I.14.3', 'I.14.4', 'I.18.12', 'I.25.13']
functions = {
    'I.6.2a': lambda x: np.exp(-x[:, 0] ** 2 / 2) / np.sqrt(2 * np.pi),
    'I.12.1': lambda x: x[:, 0] * x[:, 1],
    'I.14.3': lambda x: x[:, 0] * x[:, 1] * x[:, 2],
    'I.14.4': lambda x: x[:, 0] * x[:, 1] ** 2 / 2,
    'I.18.12': lambda x: x[:, 0] * x[:, 1] * np.sin(x[:, 2]),
    'I.25.13': lambda x: x[:, 0] / x[:, 1],
}
records = []
for name in names:
    row = next(r for r in rows if r['Filename'] == name)
    dim = int(row['# variables'])
    lo = np.array([float(row[f'v{i}_low']) for i in range(1, dim + 1)])
    hi = np.array([float(row[f'v{i}_high']) for i in range(1, dim + 1)])
    x = rng.uniform(lo, hi, size=(4096, dim))
    target = functions[name](x)
    variance = max(float(np.var(target)), 1e-12)
    def score():
        prediction = functions[name](x)
        return float(np.mean((prediction - target) ** 2) / variance)
    score()
    elapsed = []
    for _ in range(500):
        start = time.perf_counter()
        value = score()
        elapsed.append((time.perf_counter() - start) * 1000)
    assert value == 0 and np.isfinite(target).all()
    records.append(dict(id=name, formula=row['Formula'], points=len(x),
                        median_ms=float(np.median(elapsed)), p95_ms=float(np.percentile(elapsed,95))))

# A small parameter fit with a known template, not symbolic structure discovery.
x = rng.uniform(-2,2,size=(512,2))
y = 1.7 * np.sin(0.9*x[:,0]) + 0.3*x[:,1]**2
times = []
for _ in range(30):
    start = time.perf_counter()
    fit = least_squares(lambda p: p[0]*np.sin(p[1]*x[:,0])+p[2]*x[:,1]**2-y,
                        x0=[1.0,1.0,1.0], max_nfev=50)
    times.append((time.perf_counter()-start)*1000)
assert np.mean(fit.fun**2)<1e-12

# Two separate hypotheses about research methods, independently of runtime wiring.
# 1. Training on the diagonal makes a false simplification indistinguishable.
u = rng.uniform(-2,2,512)
diagonal_error = float(np.mean((u*u-u**2)**2))
a,b = rng.uniform(-2,2,(2,512))
independent_error = float(np.mean((a*b-a**2)**2))
assert diagonal_error == 0 and independent_error > 0.1
# 2. A useful log-space multiplicative fit loses applicability on signed data.
positive = rng.uniform(0.2,2,(512,2))
yp = positive[:,0]*positive[:,1]
matrix = np.column_stack([np.ones(512),np.log(positive)])
coef = np.linalg.lstsq(matrix,np.log(yp),rcond=None)[0]
assert np.allclose(coef,[0,1,1])
signed = rng.uniform(-2,2,(512,2))
ys = signed[:,0]*signed[:,1]
valid_log = (signed>0).all(axis=1) & (ys>0)
out = dict(scope='CPU evaluator only; known formulas/templates; no agent; no search or provider timing',
           source=URL, environment=dict(os=platform.platform(),python=platform.python_version(),
           numpy=np.__version__,scipy=scipy.__version__), formula_scores=records,
           fixed_template_fit=dict(points=512,parameters=3,repeats=30,
           median_ms=float(np.median(times)),p95_ms=float(np.percentile(times,95)),
           nfev=int(fit.nfev)),
           method_counterexamples=dict(diagonal_mse=diagonal_error,independent_mse=independent_error,
           positive_log_coefficients=coef.tolist(),signed_log_eligible_fraction=float(np.mean(valid_log))))
subprocess_seconds = []
fit_code = ('import numpy as n; from scipy.optimize import least_squares; '
            'x=n.random.default_rng(42).uniform(-2,2,(512,2)); '
            'y=1.7*n.sin(.9*x[:,0])+.3*x[:,1]**2; '
            'r=least_squares(lambda p:p[0]*n.sin(p[1]*x[:,0])+p[2]*x[:,1]**2-y,[1,1,1],max_nfev=50); '
            'assert n.mean(r.fun**2)<1e-12')
for _ in range(7):
    start = time.perf_counter()
    subprocess.run([sys.executable, '-c', fit_code], check=True, capture_output=True)
    subprocess_seconds.append(time.perf_counter() - start)
out['subprocess_start_import_fit_seconds'] = subprocess_seconds
(ROOT/'results.json').write_text(json.dumps(out,indent=2),encoding='utf-8')
print(json.dumps(out,indent=2))
