"""Daily rebuild sets from real pushes: changed only, +direct dependents, +all downstream; vs full."""
import collections as C,datetime as d
from dag import deps,durs
from sim import runs
import numpy as np
def rev_closure(S,rev,depth):
    seen=set(S);f=set(S);k=0
    while f and k<depth: f={y for x in f for y in rev[x]}-seen;seen|=f;k+=1
    return seen
# self-check: a<-b<-c
r=C.defaultdict(list,{'a':['b'],'b':['c']});assert rev_closure({'a'},r,1)=={'a','b'} and rev_closure({'a'},r,99)=={'a','b','c'}
for u in('bioc','bioc-release'):
    D=deps(u);X=durs(u,'own');rev=C.defaultdict(list)
    for p,v in D.items():
        for x in v: rev[x].append(p)
    H={p:np.median([s+sum(q for q,_ in f) for s,f in X[p]])/3600 if X.get(p) else .5 for p in D}
    full=sum(H.values());cl={p:len(rev_closure({p},rev,99))-1 for p in D}
    print(u,'pkgs',len(D),'full h',round(full),'packages with no dependents',sum(v==0 for v in cl.values()),'top',sorted(cl.items(),key=lambda z:-z[1])[:8])
    for a,b in(('2026-08-01','2026-10-01'),('2026-12-01','2026-12-21')):
        day=C.defaultdict(set)
        for r in runs.values():
            t=r['created_at'][:10];p=r['display_title'].split(' ')[0]
            if r['repo']==u and r['why']=='push' and a<=t<b and p in D: day[t].add(p)
        n=(d.date.fromisoformat(b)-d.date.fromisoformat(a)).days
        days=[(d.date.fromisoformat(a)+d.timedelta(i)).isoformat() for i in range(n)]
        for lab,k in(('changed only',0),('+direct',1),('+all downstream',99)):
            S=[rev_closure(day[t],rev,k) for t in days];h=[sum(H[p] for p in s) for s in S]
            print(' ',a,lab,'pkgs/day p50/p90',np.percentile([len(s) for s in S],[50,90]).round(),'h/day mean',round(np.mean(h)),'p50/p90/max',np.percentile(h,[50,90,100]).round(),'share of full',round(np.mean(h)/full,2))
