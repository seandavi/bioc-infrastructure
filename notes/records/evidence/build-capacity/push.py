"""Replay only the builds a commit (or a changed dependency) triggered."""
from sim import *
from analyze import P
ts=lambda s:P(s+'T00:00:00Z')
for a,b in(('2026-12-01','2026-12-21'),):
    for lab,w in(('push+revdep',{'push','revdep'}),):
        R=build('own',w,ts(a),ts(b))
        for N,M in((20,5),(40,5),(60,5),(60,20),(10**6,10**6)):
            z=sim(R,N,M);print(a,lab,(N,M),'runs',z['runs'],'h',z['hours'],'lat',z['latency_min'],'peak',z['peak'],z['macpeak'])
n=0;h=C.Counter()
for j in J:
    if ts('2026-12-01')<=runs[j[0]]['c']<ts('2026-12-21') and keep(j,'own'): h[j[5]]+=(j[2]-j[1])/3600
print('own matrix Dec h/day',{k:round(v/20,1) for k,v in h.items()})
