import warnings; warnings.filterwarnings("ignore")
import sys; sys.path.insert(0,__import__("os").environ["BUILDER"]+"/scripts")
import duckdb,pickle,subprocess,api_impact as a,collections as C,time
from pathlib import Path
from concurrent.futures import ProcessPoolExecutor,ThreadPoolExecutor
def fetch(job):
    p,shas=job; g=Path("dep")/f"{p}.git"; done=[]
    if not g.exists(): subprocess.run(["git","init","-q","--bare",str(g)])
    for s in shas:
        f=Path("src")/s/f"{p}_x.tar.gz"
        if not f.exists():
            f.parent.mkdir(exist_ok=True)
            r=subprocess.run(["git","-C",str(g),"fetch","-q","--depth=1","--filter=blob:limit=1m",f"https://github.com/bioc/{p}",s],stderr=subprocess.DEVNULL,timeout=300)
            if r.returncode: continue
            for paths in (["DESCRIPTION","NAMESPACE","R","inst/include"],["DESCRIPTION","NAMESPACE","R"],["DESCRIPTION","NAMESPACE"]):
                if subprocess.run(["git","-C",str(g),"archive","--format=tar.gz",f"--prefix={p}/","-o",str(f.resolve()),s,*paths],stderr=subprocess.DEVNULL).returncode==0: break
            else: f.unlink(missing_ok=True); continue
        done.append((p,s,f))
    return done
def rd(x):
    try: return a.read(x)
    except Exception as e: return repr(e)[:200]
if __name__=="__main__":
    c=duckdb.connect()
    sha="coalesce(json_extract_string(record,'$._commit.id'),json_extract_string(record,'$.RemoteSha'))"
    hist=C.defaultdict(list); fields={}
    # every distinct commit of every package, by first sight
    for p,v,s,t,dp,im,li,su in c.sql(f"""select package,any_value(version),{sha} s,min(obs_ts)::varchar t,any_value(json_extract_string(record,'$._dependencies')),1,1,1
      from 'changes.parquet' where universe='bioc' and not coalesce(removed,false) and record is not null group by 1,3 order by t""").fetchall():
        hist[p].append((t,s,v)); fields[(p,s)]=dp
    trans=[o for o in pickle.load(open("trans.pkl","rb")) if o[5] and (o[5]["removed"] or o[5]["arguments"] or o[5]["headers"])]
    names={o[0] for o in trans if o[5]["removed"]}          # packages with at least one removal: all of their transitions
    trans=[o for o in trans if o[0] in names]
    import json
    def deps(p,s,on):
        for d in json.loads(fields[(p,s)] or "[]"):
            if d["package"]==on: return d["role"]
    want=[]; need=C.defaultdict(set)
    for o in trans:
        for p in hist:
            if p==o[0]: continue
            before=[h for h in hist[p] if h[0]<o[4]]
            if not before: continue
            t,s,v=before[-1]; role=deps(p,s,o[0])
            if role in("Depends","Imports","LinkingTo","Suggests"): want.append((o[0],o[3],p,s,v,role)); need[p].add(s)
    print("transitions",len(trans),"pairs",len(want),"repos",len(need),"commits",sum(map(len,need.values())),flush=True)
    pickle.dump((trans,want,dict(hist)),open("want.pkl","wb"))
    t=time.time()
    with ThreadPoolExecutor(12) as ex: got=[x for l in ex.map(fetch,need.items()) for x in l]
    print("fetched",len(got),round(time.time()-t),"s",flush=True)
    with ProcessPoolExecutor(16) as pool: data={(p,s):r for (p,s,_),r in zip(got,pool.map(rd,[f for *_,f in got],chunksize=4))}
    bad=[k for k,v in data.items() if isinstance(v,str)]; print("unread",len(bad),bad[:5])
    pickle.dump(data,open("dep.pkl","wb")); print("done")
