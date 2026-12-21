"""Measure r-universe's Bioconductor builds: volume, job times, concurrency, queueing. Other scripts import runs and J."""
import json,re,sys,collections as C,datetime as d,statistics as st
import numpy as np
P=lambda s:int(d.datetime.fromisoformat(s.replace('Z','+00:00')).timestamp()) if s else None
runs={}
for l in open('data/runs.ndjson'):
    r=json.loads(l); t=r['display_title']
    r['c']=P(r['created_at'])
    r['why']=('push' if r['event']=='push' else 'monthly' if 'monthly rebuild' in t else 'revdep' if 'revdep of' in t else 'other rebuild')
    runs[r['id']]=r
def cls(n):
    s=n.split(' / ')[-1]
    s=re.sub(r'^Build (R-|source)',lambda m:{'R-':'R-','source':'Source'}[m[1]],s)
    if s.startswith('Source'): return 'source','x','linux'
    if 'Bioconductor Checks' in s: return 'bioccheck','x','linux'
    m=re.match(r'R-(\w+) for (\w+) ?(\w*)',s)
    if m:
        o=m[2].lower(); return o,m[1],{'linux':'linux','wasm':'linux','webassembly':'linux','macos':'macos','windows':'windows'}.get(o,'?')
    return 'overhead',s,'linux'
J=[];un=C.Counter();seen=set();ndup=0
for l in open('data/jobs.ndjson'):
    j=json.loads(l)
    # CANCELLED jobs mostly never got a runner: their startedAt is when they were queued
    if j['conclusion'] in('SKIPPED','CANCELLED') or not j['startedAt'] or not j['completedAt']: continue
    a,b=P(j['startedAt']),P(j['completedAt'])
    if b<=a: continue
    key=(j['run'],j['name'],a,b)
    if key in seen: ndup+=1;continue   # rerun-failed-jobs copies the jobs that had passed
    seen.add(key)
    k,rv,osn=cls(j['name']); un[(k,rv,osn)]+=1
    # packages without compiled code get one job per platform and no arch in its name: arm64 on macOS
    arch='arm64' if 'arm64' in j['name'] or (osn=='macos' and 'x86_64' not in j['name']) else 'x86_64'
    J.append((j['run'],a,b,k,rv,osn,arch,j['conclusion'],j['databaseId']))
if __name__=='__main__':
    print('dups',ndup,'runs',len(runs),'jobs',len(J)); 
    for k,v in un.most_common(24): print(k,v)
    byrun=C.defaultdict(list)
    for j in J: byrun[j[0]].append(j)
    print('runs with jobs',len(byrun))
    mon=lambda t:d.datetime.fromtimestamp(t,d.timezone.utc).strftime('%Y-%m')
    print('\nruns by month/universe/why')
    c=C.Counter((mon(r['c']),r['repo'],r['why']) for r in runs.values())
    for m in sorted({k[0] for k in c}): print(m,{f'{u}:{w}':c[(m,u,w)] for u in('bioc','bioc-release') for w in('push','monthly','revdep','other rebuild')})
    day=lambda t:d.datetime.fromtimestamp(t,d.timezone.utc).strftime('%Y-%m-%d')
    pd=C.Counter(day(r['c']) for r in runs.values()); v=sorted(pd.values())
    print('runs/day pct',np.percentile(v,[10,50,75,90,95,99,100])); print('top days',pd.most_common(15))
    print('\njob hours by month & os');h=C.Counter()
    for j in J:h[(mon(j[1]),j[5])]+=(j[2]-j[1])/3600
    for m in sorted({k[0] for k in h}): print(m,{o:round(h[(m,o)]) for o in('linux','windows','macos')})
    print('\njob minutes by kind: n, median, mean, p95, total h')
    g=C.defaultdict(list)
    for j in J:g[(j[3],j[4] if j[3]!='overhead' else '',j[6])].append((j[2]-j[1])/60)
    for k,x in sorted(g.items(),key=lambda z:-sum(z[1])): print(k,len(x),*[round(float(y),1) for y in(np.median(x),np.mean(x),np.percentile(x,95),sum(x)/60)])
    t0=min(j[1] for j in J)//60;t1=max(j[2] for j in J)//60+2
    def conc(sel):
        x=np.zeros(t1-t0+1)
        for j in J:
            if sel(j): x[j[1]//60-t0]+=1; x[j[2]//60-t0]-=1
        return np.cumsum(x)
    print('\nconcurrency per-minute percentiles: mean,p50,p75,p90,p95,p99,p99.9,max')
    S={'all':lambda j:1,'linux':lambda j:j[5]=='linux','linux-arm':lambda j:j[5]=='linux' and j[6]=='arm64','windows':lambda j:j[5]=='windows','macos':lambda j:j[5]=='macos','bioc':lambda j:runs[j[0]]['repo']=='bioc','bioc-release':lambda j:runs[j[0]]['repo']=='bioc-release'}
    X={}
    for n,f in S.items():
        x=X[n]=conc(f); print(n,round(x.mean(),1),np.percentile(x,[50,75,90,95,99,99.9]).round(),x.max())
    a=X['all'];dd=C.defaultdict(list)
    print('\nminutes at all>=N:',{n:int((a>=n).sum()) for n in(20,40,60,100,200,300,400,500)}, 'of',len(a))
    print('mac>=N',{n:int((X['macos']>=n).sum()) for n in(5,10,20,30,40,50)})
    pk=C.defaultdict(float);pm=C.defaultdict(float)
    for i,y in enumerate(a): k=day((t0+i)*60);pk[k]=max(pk[k],y);pm[k]=max(pm[k],X['macos'][i])
    print('daily peak pct',np.percentile(list(pk.values()),[10,50,75,90,95,100]),'mac',np.percentile(list(pm.values()),[10,50,75,90,95,100]))
    print('top peak days',sorted(pk.items(),key=lambda z:-z[1])[:12]);print('top mac days',sorted(pm.items(),key=lambda z:-z[1])[:12])
    print('hour-of-day mean', [round(float(np.mean([a[i] for i in range(((h*60)-t0)%1440,len(a),1440)])),0) for h in range(24)])
    print('\nstart lag after source finishes (s) p50 p90 p95 p99, by os/arch, first-attempt; & run latency')
    L=C.defaultdict(list);RL=[];RS=[]
    for rid,js in byrun.items():
        if runs[rid]['run_attempt']!=1 or runs[rid]['created_at']<'2026-10-01': continue
        s=[j for j in js if j[3]=='source']
        if len(s)!=1: continue
        RS.append(s[0][1]-runs[rid]['c'])
        for j in js:
            if j[3] in('linux','windows','macos','wasm','bioccheck'): L[(j[5],j[6] if j[5]!='macos' else '')].append(j[1]-s[0][2])
        RL.append(max(j[2] for j in js)-runs[rid]['c'])
    for k,x in L.items(): print(k,np.percentile(x,[50,90,95,99,100]).round())
    print('source start - created',np.percentile(RS,[50,90,95,99]),'run latency min',(np.percentile(RL,[50,75,90,95,99])/60).round(1))
    pkgs={(r['repo'],r['display_title'].split(' ')[0]) for r in runs.values()};print('distinct',len(pkgs))
    jr=[len(x) for x in byrun.values()];print('jobs/run',np.mean(jr),np.median(jr))
