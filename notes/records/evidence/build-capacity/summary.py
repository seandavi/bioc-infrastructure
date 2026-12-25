"""Per-window volume, list-price cost, concurrency, and what a one-R-version matrix keeps."""
from analyze import *
import math
# steady window: Dec 1-21, and by cause since the title says why (Nov 9+)
byrun=C.defaultdict(list)
for j in J: byrun[j[0]].append(j)
ts=lambda s:P(s+'T00:00:00Z')
rate={'linux':.006,'windows':.010,'macos':.062}
def summ(a,b):
    js=[j for j in J if ts(a)<=runs[j[0]]['c']<ts(b)];days=(ts(b)-ts(a))/86400
    cost=C.Counter()
    for j in js: cost[j[5]]+=math.ceil((j[2]-j[1])/60)*(.005 if j[5]=='linux' and j[6]=='arm64' else rate[j[5]])
    n=C.Counter(runs[r]['why'] for r in {j[0] for j in js})
    print(a,b,'runs/day',round(sum(n.values())/days,1),dict(n),'job-h/day',round(sum(j[2]-j[1] for j in js)/3600/days,1),'list$ /30d',{k:round(v/days*30) for k,v in cost.items()},round(sum(cost.values())/days*30))
summ('2026-08-01','2026-10-01');summ('2026-12-01','2026-12-21');summ('2026-06-01','2026-12-21');summ('2026-11-01','2026-12-01')
t0=ts('2026-12-01')//60
def pc(a,b,sel):
    lo,hi=ts(a)//60,ts(b)//60;x=np.zeros(hi-lo+2)
    for j in J:
        if sel(j):
            s,e=max(j[1]//60,lo),min(j[2]//60,hi)
            if e>s: x[s-lo]+=1;x[e-lo]-=1
    return np.cumsum(x)[:hi-lo]
for a,b in(('2026-12-01','2026-12-21'),('2026-08-01','2026-10-01'),('2026-10-28','2026-11-04'),('2026-11-23','2026-11-29')):
    for n,f in(('all',lambda j:1),('mac',lambda j:j[5]=='macos')):
        x=pc(a,b,f);print(a,b,n,'mean',round(x.mean(),1),'p50/90/95/99/max',np.percentile(x,[50,90,95,99,100]).round())
# share of job hours a tailored matrix drops
from sim import keep
tot=sum(j[2]-j[1] for j in J)
for m in('own','lean'): print(m,'keeps',round(sum(j[2]-j[1] for j in J if keep(j,m))/tot,3),'mac',round(sum(j[2]-j[1] for j in J if keep(j,m) and j[5]=='macos')/sum(j[2]-j[1] for j in J if j[5]=='macos'),3))
# long jobs, unique pushes
x=[(j[2]-j[1])/60 for j in J];print('job min p99, max',np.percentile(x,[99,99.9,100]))
print('run hrs share by why since 11-09',{w:round(sum(j[2]-j[1] for j in J if runs[j[0]]['why']==w and runs[j[0]]['c']>=ts('2026-11-30'))/3600) for w in('push','monthly','revdep','other rebuild')})
pp=C.Counter(d.datetime.fromtimestamp(r['c'],d.timezone.utc).strftime('%Y-%m-%d') for r in runs.values() if r['why']=='push')
v=[pp.get((d.date(2026,8,1)+d.timedelta(days=i)).isoformat(),0) for i in range(142)];print('push/day since Aug p50 p90 p95 max',np.percentile(v,[50,90,95,100]),pp.most_common(6))
print('compiled share of runs',np.mean([any(j[3]=='linux' and j[6]=='arm64' for j in js) for js in byrun.values()]))
