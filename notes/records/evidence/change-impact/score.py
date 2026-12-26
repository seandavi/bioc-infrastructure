import warnings; warnings.filterwarnings("ignore")
import sys; sys.path.insert(0,__import__("os").environ["BUILDER"]+"/scripts")
import pickle,json,duckdb,api_impact as a,collections as C,datetime as D
trans,want,hist=pickle.load(open("want.pkl","rb")); data=pickle.load(open("dep.pkl","rb")); by,act,up=pickle.load(open("up.pkl","rb"))
chg={(o[0],o[3]):o for o in trans}
latest={}
for p,h in hist.items():
    for t,s,v in h:
        x=data.get((p,s)) 
        if isinstance(x,dict): latest[p]=x
for (p,v,s),x in up.items():
    if isinstance(x,dict): latest[p]=x
pred={}
for X,v,p,s,pv,role in want:
    d=data.get((p,s))
    if not isinstance(d,dict): continue
    rec={"Depends":X if role=="Depends" else "","LinkingTo":X if role=="LinkingTo" else ""}
    pred[(X,v,p)]=(a.findings(X,chg[(X,v)][5],d,rec,lambda n:latest.get(n,{}).get("exports",set())),role)
c=duckdb.connect()
rows=C.defaultdict(list)
for p,t,r in c.sql("""select package,obs_ts::varchar,json_object('f',record->'$._failure','j',record->'$._jobs','c',record->>'$._created','b',record->>'$._buildurl','v',version) from 'changes.parquet' where universe='bioc' and not coalesce(removed,false) and record is not null order by obs_ts""").fetchall(): rows[p].append((t,json.loads(r)))
def P(s):
    s=s.replace("Z","+00:00"); s=s+":00" if s[-3] in "+-" else s
    return D.datetime.fromisoformat(s)
def state(r):
    """fail when the newest build has no package, or its Linux check is ERROR"""
    if r["f"]: return "fail"
    ch=[j["check"] for j in (r["j"] or []) if j["config"].startswith("linux")]
    return "fail" if any(x in("ERROR","FAIL") for x in ch) else "ok" if ch else None
out=[]
for (X,v,p),(f,role) in pred.items():
    t1=P(chg[(X,v)][4]); before=None; after=None; jobs=[]
    for t,r in rows[p]:
        T=P(t)
        built=P(r["f"]["date"]) if r["f"] else P(r["c"]) if r["c"] else None
        if T<t1: before=state(r)
        elif built and built>t1 and T<t1+D.timedelta(days=14):
            s=state(r); after=after or s
            if s=="fail": jobs+= [r["f"]["job"]["job"]] if r["f"] else [j["job"] for j in r["j"] if j["check"] in("ERROR","FAIL") and j["config"].startswith("linux")]
            if after and s=="fail": after="fail"
    out.append((X,v,p,role,f,before,after,sorted(set(jobs))[:3]))
pickle.dump(out,open("out.pkl","wb"))
print("%-18s %-8s %-10s %5s | %6s %4s %4s %4s %4s | newly failing among rebuilt: flagged(import/use) , others"%("package","version","seen","deps","import","use","base","hdr","args"))
for o in sorted(trans,key=lambda o:(o[0],o[4])):
    s=[x for x in out if x[:2]==(o[0],o[3])]; n=C.Counter(max(x[4],key=lambda l:-list(a.LEVELS).index(l)) if x[4] else None for x in s)
    hot=[x for x in s if {"import","use"}&x[4].keys()]; cold=[x for x in s if x not in hot]
    q=lambda l:(sum(x[5]=="ok" and x[6]=="fail" for x in l),sum(x[5]=="ok" and x[6] is not None for x in l))
    print("%-18s %-8s %-10s %5d | %6d %4d %4d %4d %4d | %s , %s"%(o[0],o[3],o[4][:10],len(s),n["import"],n["use"],n["base"],n["headers"],n["arguments"],"%d/%d"%q(hot),"%d/%d"%q(cold)))
