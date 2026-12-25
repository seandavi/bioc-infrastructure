"""Full rebuild in dependency order: package waits for in-universe hard deps. Durations = median over successful first attempts."""
import sys,re,heapq,collections as C
from sim import byrun,runs,keep
import numpy as np
def deps(u):
    D={}
    for b in open(f'data/PACKAGES-{u}').read().split('\n\n'):
        b=re.sub(r'\n[ \t]+',' ',b);f=dict(l.split(':',1) for l in b.split('\n') if ':' in l)
        if 'Package' in f: D[f['Package'].strip()]={re.sub(r'[ (].*','',x.strip()) for k in('Depends','Imports','LinkingTo') for x in f.get(k,'').split(',') if x.strip()}
    return {p:{x for x in v if x in D} for p,v in D.items()}
def durs(u,mx):
    S=C.defaultdict(list);B=C.defaultdict(list)
    for rid,js in byrun.items():
        r=runs[rid]
        if r['repo']!=u: continue
        p=r['display_title'].split(' ')[0];js=[j for j in js if keep(j,mx) and j[1]-r['c']<6*3600]
        s=[j[2]-j[1] for j in js if j[3]=='source']
        if s: S[p].append((s[0],[(j[2]-j[1],j[5]=='macos') for j in js if j[3]!='source']))
    return S
def full(u,mx,N,M):
    D=deps(u);S=durs(u,mx);X={}
    allsrc=np.median([a for v in S.values() for a,_ in v])
    for p in D:
        v=sorted(S.get(p,[]),key=lambda z:z[0]+sum(q for q,_ in z[1]));X[p]=v[len(v)//2] if v else (allsrc,[(allsrc,False)]*5)
    rev=C.defaultdict(list);need={p:len(D[p]) for p in D}
    for p,v in D.items():
        for x in v: rev[x].append(p)
    lvl={}
    def L(p,seen=()):
        if p not in lvl: lvl[p]=1+max([L(x,seen+(p,)) for x in D[p] if x not in seen] or [0])
        return lvl[p]
    sys.setrecursionlimit(9999);[L(p) for p in D]
    ph={}  # priority: longest downstream chain first
    def H(p):
        if p not in ph: ph[p]=0;ph[p]=X[p][0]+max([d for d,_ in X[p][1]] or [0])+max([H(x) for x in rev[p]] or [0])
        return ph[p]
    [H(p) for p in D]
    q=[];qm=[];n=0;ev=[];run=mac=0;pend={};t=0;done=0
    def rel(p):
        nonlocal n;pend[p]=1+len(X[p][1]);heapq.heappush(q,(-ph[p],n,p,X[p][0],False,True));n+=1
    for p in D:
        if not need[p]: rel(p)
    curve=[]
    while True:
        while run<N and (q or (qm and mac<M)):
            um=qm and mac<M and (not q or qm[0]<q[0]);_,_,p,dur,m,src=heapq.heappop(qm if um else q)
            run+=1;mac+=m;heapq.heappush(ev,(t+dur,n,p,m,src));n+=1
        curve.append((t,run))
        if not ev: break
        t,_,p,m,src=heapq.heappop(ev);run-=1;mac-=m;pend[p]-=1
        if src:
            for d,mm in X[p][1]: heapq.heappush(qm if mm else q,(-ph[p],n,p,d,mm,False));n+=1
        if not pend[p]:
            done+=1
            for x in rev[p]:
                need[x]-=1
                if not need[x]: rel(x)
    tot=sum(X[p][0]+sum(d for d,_ in X[p][1]) for p in D)/3600
    return dict(pkgs=len(D),done=done,levels=max(lvl.values()),job_hours=round(tot),mac_hours=round(sum(d for p in D for d,m in X[p][1] if m)/3600),critical_h=round(max(ph.values())/3600,1),makespan_h=round(t/3600,1),peak=max(r for _,r in curve))
if __name__=='__main__':
    for u in('bioc','bioc-release'):
        for mx in('full','own'):
            for N,M in((60,5),(60,20),(100,20),(200,20),(200,50),(500,50),(10**6,10**6)): print(u,mx,N,M,full(u,mx,N,M),flush=True)
