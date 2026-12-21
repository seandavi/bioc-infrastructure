"""Observed run latency against the replay, in quiet weeks and in rebuild waves."""
from sim import *
from analyze import P
ts=lambda s:P(s+'T00:00:00Z')
def obs(a,b):
    L=[]
    for rid,js in byrun.items():
        r=runs[rid]
        if ts(a)<=r['c']<ts(b) and r['run_attempt']==1: L.append((max(j[2] for j in js)-r['c'])/60)
    return [round(float(v),1) for v in np.percentile(L,[50,90,95,99,100])]
for lab,a,b in(('ordinary Dec 1-21','2026-12-01','2026-12-21'),('ordinary Aug-Sep','2026-08-01','2026-10-01'),('release Oct 28-Nov 4','2026-10-28','2026-11-04'),('wave Nov 23-29','2026-11-23','2026-11-29')):
    print('\n##',lab,'OBSERVED latency p50/90/95/99/max',obs(a,b))
    for mx,caps in(('full',((500,50),)),('own',((20,5),(40,5),(60,5),(60,10),(60,20),(100,20),(200,20),(200,50),(500,50)))):
        R=build(mx,None,ts(a),ts(b))
        for N,M in caps:
            z=sim(R,N,M);print(mx,(N,M),'lat',z['latency_min'],'wait',z['wait_min'],'macwait',z['macwait_min'],'hours',z['hours'],flush=True)
    z=sim(build('own',None,ts(a),ts(b)),10**6,10**6);print('own unlimited lat',z['latency_min'],'peak',z['peak'],z['macpeak'])
