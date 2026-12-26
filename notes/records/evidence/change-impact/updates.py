import sys; sys.path.insert(0,__import__("os").environ["BUILDER"]+"/scripts")
import duckdb,json,pickle,api_impact as a,collections as C,hashlib
from pathlib import Path
from concurrent.futures import ProcessPoolExecutor,ThreadPoolExecutor
import warnings; warnings.filterwarnings("ignore")
import subprocess
def clone(p):
    d=Path("git")/f"{p}.git"
    if not d.exists(): subprocess.run(["git","clone","-q","--bare","--filter=blob:limit=2m",f"https://git.bioconductor.org/packages/{p}",str(d)],timeout=600,stderr=subprocess.DEVNULL)
    return d
def src(item):
    p,v,sha=item; f=Path("src")/sha/f"{p}_{v}.tar.gz"
    if not f.exists():
        f.parent.mkdir(exist_ok=True)
        # NAMESPACE, DESCRIPTION, R and headers are all that is read
        for paths in (["DESCRIPTION","NAMESPACE","R","inst/include"],["DESCRIPTION","NAMESPACE","R"],["DESCRIPTION","NAMESPACE"]):
            r=subprocess.run(["git","-C",f"git/{p}.git","archive","--format=tar.gz",f"--prefix={p}/","-o",str(f.resolve()),sha,*paths],stderr=subprocess.DEVNULL)
            if r.returncode==0: return f
        f.unlink(missing_ok=True); return None
    return f
def rd(f):
    try: return a.read(f)
    except Exception as e: return repr(e)[:200]
if __name__=="__main__":
    c=duckdb.connect()
    recs=pickle.load(open("recs.pkl","rb"))
    n=C.Counter(d for r in recs.values() for d in a.dependencies(r,(*a.HARD,"Suggests")))
    # one row per version of a package, at its first sight; sha of its last build of that version
    rows=c.sql("select package,version,min(obs_ts)::varchar t,arg_min(coalesce(json_extract_string(record,'$._commit.id'),json_extract_string(record,'$.RemoteSha')),obs_ts) sha from 'changes.parquet' where universe='bioc' and not coalesce(removed,false) and sha256 is not null group by 1,2 order by 1,3").fetchall()
    by=C.defaultdict(list)
    for p,v,t,s in rows: by[p].append((v,t,s))
    act=[p for p in by if n[p]>=15 and len(by[p])>=4]
    items=[(p,v,s) for p in act for v,t,s in by[p]]
    with ThreadPoolExecutor(6) as ex: list(ex.map(clone,act))
    with ThreadPoolExecutor(16) as ex: files=dict(zip(items,ex.map(src,items)))
    print("packages",len(act),"versions",len(items),"fetched",sum(f is not None for f in files.values()))
    ok=[i for i in items if files[i]]
    with ProcessPoolExecutor(16) as pool: data=dict(zip(ok,pool.map(rd,[files[i] for i in ok])))
    print("unread",[(k[:2],v) for k,v in data.items() if isinstance(v,str)][:5])
    pickle.dump((by,act,data),open("up.pkl","wb"))
    out=[]
    for p in act:
        for (v0,t0,s0),(v1,t1,s1) in zip(by[p],by[p][1:]):
            x,y=data.get((p,v0,s0)),data.get((p,v1,s1))
            if not isinstance(x,dict) or not isinstance(y,dict): out.append((p,n[p],v0,v1,t1,None)); continue
            out.append((p,n[p],v0,v1,t1,a.compare(x,y)))
    pickle.dump(out,open("trans.pkl","wb"))
    print("transitions",len(out),"unknown",sum(o[5] is None for o in out),"removed",sum(bool(o[5] and o[5]["removed"]) for o in out),"args",sum(bool(o[5] and o[5]["arguments"]) for o in out),"headers",sum(bool(o[5] and o[5]["headers"]) for o in out))
    for o in sorted(out,key=lambda o:(-o[1],o[4])):
        if o[5] and o[5]["removed"]: print(o[0],o[1],o[2],"->",o[3],o[4][:10],"removed",len(o[5]["removed"]),o[5]["removed"][:9],"args",len(o[5]["arguments"]))
