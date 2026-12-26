import warnings; warnings.filterwarnings("ignore")
import sys; sys.path.insert(0,__import__("os").environ["BUILDER"]+"/scripts")
import api_impact as a,pickle,collections as C,re,json
from pathlib import Path
from concurrent.futures import ProcessPoolExecutor,ThreadPoolExecutor
def rd(x):
    try: return a.read(x)
    except Exception as e: return repr(e)[:150]
B="https://cran.r-project.org/src/contrib"
def get(pv):
    p,v=pv; f=Path("cr")/f"{p}_{v}.tar.gz"
    if not f.exists():
        for u in (f"{B}/{p}_{v}.tar.gz",f"{B}/Archive/{p}/{p}_{v}.tar.gz"):
            try: d=a.fetch(u)
            except Exception: d=None
            if d: f.write_bytes(d); break
        else: return None
    return f
if __name__=="__main__":
    recs=pickle.load(open("recs.pkl","rb")); cr=dict(re.findall(r"(?m)^Package: (\S+)\nVersion: (\S+)",open("cran.txt").read()))
    n=C.Counter(d for r in recs.values() for d in a.dependencies(r,(*a.HARD,"Suggests")) if d in cr)
    ps=[p for p,k in n.items() if k>=10]
    def tl(p):
        try: return p,json.loads(a.fetch(f"https://crandb.r-pkg.org/{p}/all"))["timeline"]
        except Exception as e: return p,None
    with ThreadPoolExecutor(8) as ex: T=dict(ex.map(tl,ps))
    ups=[]
    for p,t in T.items():
        if not t: continue
        x=sorted((d,v) for v,d in t.items() if v!="archived")
        ups+= [(p,v0,v1,d1) for (d0,v0),(d1,v1) in zip(x,x[1:]) if d1>="2026-08-08"]
    need={(p,v) for p,a0,b,_ in ups for v in(a0,b)}
    print("packages",len(ps),"no timeline",sum(t is None for t in T.values()),"updates",len(ups),"files",len(need),flush=True)
    with ThreadPoolExecutor(12) as ex: F=dict(zip(need,ex.map(get,need)))
    ok=[k for k in need if F[k]]
    with ProcessPoolExecutor(16) as pool: D=dict(zip(ok,pool.map(rd,[F[k] for k in ok])))
    print("fetched",len(ok),"unreadable",[(k,v) for k,v in D.items() if isinstance(v,str)][:4],flush=True)
    data=pickle.load(open("all.pkl","rb")); hist=pickle.load(open("want.pkl","rb"))[2]
    cur={p:data[(p,h[-1][1])] for p,h in hist.items() if isinstance(data.get((p,h[-1][1])),dict)}
    by,act,up=pickle.load(open("up.pkl","rb"))
    for p in act: cur.setdefault(p,up[(p,by[p][-1][0],by[p][-1][2])])
    tot=C.Counter(); res=[]
    for p,v0,v1,d in sorted(ups,key=lambda u:u[3]):
        x,y=D.get((p,v0)),D.get((p,v1))
        if not isinstance(x,dict) or not isinstance(y,dict): tot["unread"]+=1; continue
        ch=a.compare(x,y); tot["removed an export"]+=bool(ch["removed"]); tot["headers"]+=ch["headers"]; tot["args"]+=bool(ch["arguments"])
        hit={}
        for q,z in cur.items():
            r=recs.get(q)
            if r and p in a.dependencies(r,(*a.HARD,"Suggests")):
                f=a.findings(p,ch,z,r,lambda o:cur.get(o,{}).get("exports",set())); f={k:v for k,v in f.items() if k in("import","use","internal")}
                if f: hit[q]=f
        if hit: tot["flags a package"]+=1; res.append((p,v0,v1,d,n[p],hit)); print(d[:10],p,v0,"->",v1,"deps",n[p],"flagged",len(hit),{k:v for k,v in list(hit.items())[:5]})
    print(dict(tot)); pickle.dump((ups,res),open("cranres.pkl","wb"))
