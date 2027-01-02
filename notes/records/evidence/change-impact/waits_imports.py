"""What every candidate of a Bioconductor version imports by name, and its dependencies: imports-<version>.json.

Usage: waits_imports.py BUILDER/scripts VERSION OUT, in an environment with scip-r."""
import sys,tempfile,json,tarfile,urllib.request,collections,time
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor,ProcessPoolExecutor
sys.path.insert(0,sys.argv[1])
import api_impact as api
bioc=sys.argv[2]; repo=api.CANDIDATES.format(bioc); recs=api.packages(repo)
def ns(p):
    v=recs[p]['Version']; u=f'{repo}/{p}_{v}.tar.gz'
    for i in range(3):
        try:
            with urllib.request.urlopen(urllib.request.Request(u,headers={'User-Agent':'bioc-package-builder'}),timeout=120) as r, tarfile.open(fileobj=r,mode='r|gz') as t:
                for m in t:
                    if m.name==f'{p}/NAMESPACE': return p,t.extractfile(m).read()
            return p,b''
        except Exception as e: err=e; time.sleep(2**i)
    return p,err
N={}
with ThreadPoolExecutor(16) as ex:
    for p,b in ex.map(ns,recs):
        if isinstance(b,bytes): N[p]={q:sorted(x) for q,x in api.namespace(b)['imports'].items()}
json.dump({'imports':N,'version':{p:r['Version'] for p,r in recs.items()},'hard':{p:sorted(api.dependencies(r,api.HARD)) for p,r in recs.items()},'soft':{p:sorted(api.dependencies(r,('Suggests',))) for p,r in recs.items()}},open(sys.argv[3],'w'))
print(len(N))
