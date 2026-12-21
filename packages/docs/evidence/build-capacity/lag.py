"""How long jobs wait for a runner, per platform, and run latency with and without macOS."""
from sim import *
from analyze import P
ts=lambda s:P(s+'T00:00:00Z')
pp=lambda x:[round(float(v),1) for v in np.percentile(x,[25,50,75,90,95])]
for a,b in(('2026-08-01','2026-10-01'),('2026-12-01','2026-12-21')):
    L=C.defaultdict(list);A=[];B=[];Sx=[];Sd=[]
    for rid,js in byrun.items():
        r=runs[rid]
        if not(ts(a)<=r['c']<ts(b)) or r['run_attempt']!=1: continue
        s=[j for j in js if j[3]=='source']
        if not s: continue
        for j in js:
            if j[3] in('linux','windows','macos'): L[j[3]].append((j[1]-s[0][2])/60)
        A.append((max(j[2] for j in js)-r['c'])/60);B.append((max(j[2] for j in js if j[3] not in('macos','overhead'))-r['c'])/60);Sx.append((s[0][1]-r['c'])/60)
    print(a,'n',len(A),'\n latency all',pp(A),'without macOS',pp(B),'\n source start lag',pp(Sx),{k:pp(v) for k,v in L.items()})
# do macOS queue waits happen while Bioconductor itself is far below 50 macs?
lo=ts('2026-12-01')//60;hi=ts('2026-12-21')//60;x=np.zeros(hi-lo+500)
for j in J:
    if j[5]=='macos' and lo<=j[1]//60<hi: x[j[1]//60-lo]+=1;x[j[2]//60-lo]-=1
x=np.cumsum(x);w=[]
for rid,js in byrun.items():
    s=[j for j in js if j[3]=='source']
    if len(s)!=1 or runs[rid]['run_attempt']!=1: continue
    for j in js:
        if j[5]=='macos' and lo<=s[0][2]//60<hi and j[1]-s[0][2]>600: w.append(x[j[1]//60-lo])
print('Dec macOS jobs that waited >10 min',len(w),'; Bioconductor macOS jobs running when they started p50/90',np.percentile(w,[50,90]))
