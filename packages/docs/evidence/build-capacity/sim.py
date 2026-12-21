"""Replay real arrivals and job durations through a runner pool with (total, macOS) caps."""
import sys,heapq,collections as C,datetime as d
from analyze import runs,J
import numpy as np
from collections import deque
byrun=C.defaultdict(list)
for j in J: byrun[j[0]].append(j)
def keep(j,mx):
    repo=runs[j[0]]['repo'];k,rv,o,arch=j[3],j[4],j[5],j[6]
    if mx=='full': return True
    if k in('source','bioccheck'): return True
    if k=='overhead': return False
    if k=='wasm': return False
    want='devel' if repo=='bioc' else 'release'
    if k=='macos': want='release'   # r-universe has no macOS R-devel job; its release job is the proxy
    if rv!=want: return False
    if mx=='lean' and k=='windows' and arch=='arm64': return False
    return True
def build(mx,whys=None,since=None,until=None):
    """-> list of (arrival, source_dur|None, [(dur,ismac)])"""
    out=[]
    for rid,js in byrun.items():
        r=runs[rid]
        if whys and r['why'] not in whys: continue
        if since and not(since<=r['c']<until): continue
        js=[j for j in js if keep(j,mx)]
        first=[j for j in js if j[1]-r['c']<6*3600]; late=[j for j in js if j[1]-r['c']>=6*3600]
        s=[j for j in first if j[3]=='source']
        sd=sum(j[2]-j[1] for j in s[:1]) or None
        out.append((r['c'],sd,[(j[2]-j[1],j[5]=='macos') for j in first if j[3]!='source']))
        for j in late: out.append((j[1],None,[(j[2]-j[1],j[5]=='macos')]))
    return sorted(out,key=lambda x:x[0])
def sim(R,N,M):
    ev=[];n=0
    for i,(t,s,f) in enumerate(R): heapq.heappush(ev,(t,n,'arr',i));n+=1
    q=deque();qm=deque();run=mac=0;pend=[len(f)+(1 if s else 0) for _,s,f in R];end=[0]*len(R);W=[];WM=[];peak=pm=0;area=0
    def add(i,dur,m,t): (qm if m else q).append((t,i,dur,m,False))
    while ev:
        t=ev[0][0]
        while ev and ev[0][0]==t:
            _,_,k,x=heapq.heappop(ev)
            if k=='arr':
                _,s,f=R[x]
                if s: q.append((t,x,s,False,True))
                else:
                    for dur,m in f: add(x,dur,m,t)
            else:
                i,m,src=x;run-=1;mac-=m;pend[i]-=1;end[i]=t
                if src:
                    for dur,mm in R[i][2]: add(i,dur,mm,t)
        while run<N and (q or (qm and mac<M)):
            useM=qm and mac<M and (not q or qm[0][0]<=q[0][0])
            tt,i,dur,m,src=(qm if useM else q).popleft()
            run+=1;mac+=m;(WM if m else W).append(t-tt);area+=dur
            heapq.heappush(ev,(t+dur,n,'end',(i,m,src)));n+=1
        peak=max(peak,run);pm=max(pm,mac)
    lat=[(end[i]-R[i][0])/60 for i in range(len(R)) if end[i]]
    p=lambda x,*q:[round(float(v),1) for v in np.percentile(x,q)] if x else []
    return dict(runs=len(R),jobs=len(W)+len(WM),hours=round(area/3600),peak=peak,macpeak=pm,wait_min=[round(v/60,1) for v in p(W,50,90,95,99)],macwait_min=[round(v/60,1) for v in p(WM,50,90,95,99)],latency_min=p(lat,50,90,95,99,100))
if __name__=='__main__':
    # self-check: 3 one-minute jobs, one slot -> waits 0,60,120
    z=sim([(0,None,[(60,False)]*3)],1,1); assert z['latency_min'][-1]==3.0 and z['peak']==1
    z=sim([(0,60,[(60,True)]*2+[(60,False)])],10,1); assert z['latency_min'][-1]==3.0 and z['peak']==2,z
    INF=10**6
    for label,mx,whys in(('as r-universe today','full',None),('own matrix (1 R per Bioc, no wasm)','own',None),('own, no Windows arm64','lean',None),('own, no monthly rebuilds','own',{'push','revdep','other rebuild'})):
        R=build(mx,whys);print('\n##',label)
        for N,M in((20,5),(60,5),(60,20),(100,10),(100,20),(200,20),(200,50),(500,50),(INF,INF)): print((N,M) if N<INF else 'unlimited',sim(R,N,M),flush=True)
