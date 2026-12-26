import pickle,json,re,sys,subprocess,collections as C,gzip,urllib.request
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
def log(j):
    f=Path("logs")/str(j)
    if not f.exists():
        try:
            with urllib.request.urlopen(urllib.request.Request(f"https://registry.bioconductor.org/raw/logs/{j}",headers={"User-Agent":"backtest"}),timeout=60) as r: f.write_bytes(r.read())
        except Exception as e: return None
    t=f.read_text("utf8","replace"); t=re.sub(r"(?m)^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?","",t); return re.sub(r"\x1b\[[0-9;]*[A-Za-z]","",t)
Q="[‘'\"`]"; E="[’'\"`]"
NOTEXP=re.compile(rf"objects? (.{{1,400}}?) (?:is|are) not exported by {Q}namespace:([\w.]+)")
OTHER=[("missing name",re.compile(rf"(could not find function [^\n]{{1,60}}|object {Q}[^\n]{{1,60}}?{E} not found|{Q}?[^\s]+{E}? is not an exported object from {Q}namespace:[\w.]+{E})")),
 ("version",re.compile(r"(namespace [^\n]{1,60} is being loaded, but [^\n]{1,30} is required|package [^\n]{1,40} is required)")),
 ("no package",re.compile(r"there is no package called [^\n]{1,40}")),("args",re.compile(r"unused argument[^\n]{0,80}")),
 ("error",re.compile(r"(?m)^\s*Error[^\n]{0,160}(?:\n[^\n]{0,120})?"))]
def cause(t):
    if t is None: return ("no log","")
    m=NOTEXP.search(t)
    if m: return ("not exported",f"{m[2]}: "+re.sub(r"\s+"," ",m[1])[:150])
    m=re.search(rf"{Q}?([^\s{Q}]+){E}? is not an exported object from {Q}namespace:([\w.]+)",t)
    if m: return ("not exported",f"{m[2]}: {m[1]}")
    for k,p in OTHER:
        m=p.search(t)
        if m: return (k,re.sub(r"\s+"," ",m[0])[:150])
    return ("other","")
if __name__=="__main__":
    out=pickle.load(open("out.pkl","rb")); trans,_,_=pickle.load(open("want.pkl","rb")); rem={(o[0],o[3]):o[5]["removed"] for o in trans if o[5]["removed"]}
    todo=[x for x in out if x[:2] in rem and x[6]=="fail" and x[5]!="fail"]
    js={j for x in todo for j in x[7]}
    with ThreadPoolExecutor(12) as ex: L=dict(zip(js,ex.map(log,js)))
    print("logs",len(js),"missing",sum(v is None for v in L.values()))
    tab=C.defaultdict(lambda:C.Counter())
    for X,v,p,role,f,b,af,jobs in sorted(todo):
        cs=[cause(L[j]) for j in jobs]; names=rem[(X,v)]
        hit=any(re.search(rf"(?<![\w.]){re.escape(n)}(?![\w.])",c[1]) and c[0] in("not exported","missing name") for c in cs for n in names if n not in("t","cbind","rbind","[[")) or any(c[0]=="not exported" and c[1].startswith(X+":") for c in cs)
        lvl="flagged" if {"import","use"}&f.keys() else "not flagged"
        tab[(X,v)][(lvl,"caused by it" if hit else "other cause" if any(c[0]!="no log" for c in cs) else "no log")]+=1
        if hit or lvl=="flagged": print(X,v,p,role,f,"HIT" if hit else "-",list(dict.fromkeys(cs))[:2])
    for k,v in tab.items(): print(k,dict(v))
