"""Which package each failure with a missing export waits for (bioc-package-builder, issue in README.md).

Reads logs/<package>.<run>.log, runs.tsv, imports-<version>.json and ann-<version> (annotation PACKAGES) from the current directory."""
import re,json,pathlib,collections,sys
D={v:json.load(open(f'imports-{v}.json')) for v in('3.25','3.24')}
for v,d in D.items():  # annotation packages are not among the candidates, and some paths run through them
    for r in open(f'ann-{v}').read().split('\n\n'):
        r=dict(re.findall(r'^([\w]+): (.*)$',re.sub(r'\n[ \t]+',' ',r),re.M))
        if 'Package' in r: d['hard'].setdefault(r['Package'],[re.match(r'[\w.]*',x.strip())[0] for k in('Depends','Imports','LinkingTo') for x in r.get(k,'').split(',')])
when={}
for l in open('runs.tsv'): i,p,t=l.rstrip('\n').split('\t'); when[i]=t
q=lambda s:set(re.findall(r"[‘'\"]([^’'\"]+)[’'\"]",s))
pat=re.compile(r"objects? (.{1,200}?) (?:is|are) not exported by 'namespace:([\w.]+)'")
def clo(d,p):
    direct=set(d['hard'].get(p,()))|set(d['soft'].get(p,())); seen=set(direct); todo=list(direct)
    while todo:
        for y in d['hard'].get(todo.pop(),()):
            if y not in seen: seen.add(y); todo.append(y)
    return direct,seen
rows=[]; n=collections.Counter()
for f in sorted(pathlib.Path('logs').glob('*.log')):
    p,i,_=f.name.rsplit('.',2); t=f.read_text(errors='replace'); v='3.24' if 'RELEASE_3_24' in t else '3.25'; d=D[v]; n[v]+=1
    gone=collections.defaultdict(set)
    for s,P in pat.findall(t): gone[P]|=q(s)
    if not gone: continue
    direct,seen=clo(d,p)
    for P,names in gone.items():
        waits={w for w in seen|{p} if set(d['imports'].get(w,{}).get(P,()))&names}
        rows.append(dict(run=i,at=when.get(i,''),v=v,package=p,provider=P,names=sorted(names),known=p in d['hard'],waits=sorted(waits),kind='none' if not waits else 'self' if p in waits else 'direct' if waits&direct else 'transitive',
          self_fail=bool(re.search(r"lazy loading failed for package [‘']"+re.escape(p)+"[’']",t))))
json.dump(rows,open('waits.json','w'),indent=1)
print('logs',dict(n),'rows',len(rows),'runs',len({r['run'] for r in rows}),'packages',len({(r['package'],r['v']) for r in rows}))
g=collections.defaultdict(list)
for r in rows: g[r['v'],r['provider']].append(r)
for k,x in sorted(g.items(),key=lambda a:-len(a[1])):
    c=collections.Counter(r['kind'] for r in x); w=collections.Counter(a for r in x for a in r['waits'])
    print(k,'runs',len(x),dict(c),'waits',w.most_common(12),'max',max(len(r['waits']) for r in x))
print('UNEXPLAINED'); [print(' ',r['v'],r['package'],r['run'],r['at'][:10],r['provider'],r['names'],'known' if r['known'] else 'not in candidates') for r in rows if not r['waits']]
# independent check: does each culprit's own build fail on the same name?
own={(r['v'],r['package'],r['provider']) for r in rows if r['self_fail']}
built={(('3.24' if 'RELEASE_3_24' in f.read_text(errors='replace') else '3.25'),f.name.rsplit('.',2)[0]) for f in pathlib.Path('logs').glob('*.log')}
print('CULPRITS'); 
for k in sorted({(r['v'],w,r['provider']) for r in rows for w in r['waits']}): print(' ',k,'own build failed on it' if k in own else 'no own failure with it in these logs','' if k[:2] in built else '(no failed log)')
