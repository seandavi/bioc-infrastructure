import warnings; warnings.filterwarnings("ignore")
import sys; sys.path.insert(0,__import__("os").environ["BUILDER"]+"/scripts")
import pickle,time,collections as C,api_impact as a
from concurrent.futures import ProcessPoolExecutor,ThreadPoolExecutor
from dependents import fetch,rd
if __name__=="__main__":
    trans,want,hist=pickle.load(open("want.pkl","rb")); data=pickle.load(open("dep.pkl","rb")); by,act,up=pickle.load(open("up.pkl","rb"))
    need={p:{h[-1][1]} for p,h in hist.items() if (p,h[-1][1]) not in data}
    t=time.time()
    def safe(j):
        try: return fetch(j)
        except Exception: return []
    with ThreadPoolExecutor(16) as ex: got=[x for l in ex.map(safe,need.items()) for x in l]
    with ProcessPoolExecutor(16) as pool: new={(p,s):r for (p,s,_),r in zip(got,pool.map(rd,[f for *_,f in got],chunksize=8))}
    print("latest needed",len(need),"got",len(new),round(time.time()-t),"s")
    data.update(new); pickle.dump(data,open("all.pkl","wb"))
    pool_={**{(p,s):z for (p,s),z in data.items()},**{(p,s):z for (p,_,s),z in up.items()}}
    pool_={k:z for k,z in pool_.items() if isinstance(z,dict)}; print("packages",len({p for p,_ in pool_}))
    tu=C.defaultdict(lambda:[0,0,[]])
    for p in act:
        vs=[(v,t,up[(p,v,s)]) for v,t,s in by[p]]
        for (v0,_,x),(v1,t,y) in zip(vs,vs[1:]):
            tu[p][0]+=1
            gone=x["own"]-y["own"]-x["exports"]; u=C.defaultdict(set)
            for (q,s),z in pool_.items():
                if q!=p:
                    for pk,n in z["uses"]:
                        if pk==p and n in gone and n not in z["imports"].get(p,()): u[q].add(n)
            if u: tu[p][1]+=1; print(p,v1,t[:10],"internals gone",len(gone),"users",{k:sorted(v)[:4] for k,v in u.items()})
    print("updates",sum(v[0] for v in tu.values()),"with internal users",sum(v[1] for v in tu.values()))
    for p in("igblastr","decontX","RBedMethyl","amplican"):
        z=[z for (q,s),z in pool_.items() if q==p][-1]; print(p,"whole",sorted(z["whole"]),{k:sorted(v)[:8] for k,v in z["imports"].items() if k in("DelayedArray","GenomicAlignments","cigarillo","S4Arrays","BiocGenerics")},[u for u in z["uses"] if u[1] in("colsum","cbind","cigarRangesAlongQuerySpace")])
