"""Download every build.yml run of r-universe/bioc and bioc-release, and every job's times.

    python3 pull.py 2026-06-01 2026-12-21     # writes data/runs.ndjson and data/jobs.ndjson

Runs come from REST, jobs from GraphQL check runs in batches (50 runs a query), which costs far less rate limit.
Stops when fewer than 800 GraphQL points are left.
"""
import json,subprocess,sys,datetime as d,concurrent.futures as cf,time,os
import urllib.request as u
T=subprocess.check_output(['gh','auth','token'],text=True).strip()
def req(url,body=None):
    for k in range(6):
        try:
            r=u.Request(url,data=json.dumps(body).encode() if body else None,headers={'Authorization':'Bearer '+T,'Accept':'application/vnd.github+json'})
            with u.urlopen(r,timeout=90) as f:
                j=json.load(f)
            return j
        except Exception as e:
            print('retry',k,str(e)[:120],file=sys.stderr); time.sleep(3*2**k)
    raise SystemExit('fail '+url)
def window(repo,a,b):
    f=lambda t:t.strftime('%Y-%m-%dT%H:%M:%SZ')
    url=f'https://api.github.com/repos/r-universe/{repo}/actions/workflows/build.yml/runs?per_page=100&created={f(a)}..{f(b-d.timedelta(seconds=1))}&page='
    j=req(url+'1'); n=j['total_count']
    if n>950 and b-a>d.timedelta(minutes=30):
        m=a+(b-a)/2; return window(repo,a,m)+window(repo,m,b)
    out=j['workflow_runs']; p=2
    while len(out)<n and p<=10:
        x=req(url+str(p))['workflow_runs']
        if not x:break
        out+=x;p+=1
    if len(out)!=n: print('MISMATCH',repo,a,n,len(out),file=sys.stderr)
    return out
K='id node_id display_title event status conclusion created_at run_started_at updated_at run_attempt'.split()
def runs(repo,since,until):
    days=[];a=since
    while a<until: days.append((a,min(a+d.timedelta(days=1),until)));a+=d.timedelta(days=1)
    with cf.ThreadPoolExecutor(4) as ex: r=list(ex.map(lambda w:window(repo,*w),days))
    return [dict(repo=repo,**{k:x[k] for k in K}) for l in r for x in l]
Q='query($ids:[ID!]!){rateLimit{cost remaining} nodes(ids:$ids){... on WorkflowRun{databaseId checkSuite{checkRuns(first:60,filterBy:{checkType:ALL}){totalCount nodes{databaseId name status conclusion startedAt completedAt}}}}}}'
def jobs(batch):
    for size in (len(batch),10,1):
        try:
            res=[]
            for i in range(0,len(batch),size):
                j=req('https://api.github.com/graphql',{'query':Q,'variables':{'ids':batch[i:i+size]}})
                if j.get('errors') and not j.get('data'): raise ValueError(str(j['errors'])[:200])
                rem=j['data']['rateLimit']['remaining']
                if rem<800: raise SystemExit('budget')
                res+=[n for n in j['data']['nodes'] if n]
            return res
        except ValueError as e: print('split',e,file=sys.stderr)
    return []
if __name__=='__main__':
    since=d.datetime.fromisoformat(sys.argv[1]);until=d.datetime.fromisoformat(sys.argv[2])
    os.makedirs('data',exist_ok=True)
    R=[]
    for repo in ('bioc','bioc-release'):
        x=runs(repo,since,until);print(repo,len(x),flush=True);R+=x
    with open('data/runs.ndjson','w') as f:
        for r in R:f.write(json.dumps(r)+'\n')
    ids=[r['node_id'] for r in R]; B=[ids[i:i+50] for i in range(0,len(ids),50)]
    n=0
    with open('data/jobs.ndjson','w') as f, cf.ThreadPoolExecutor(5) as ex:
        for res in ex.map(jobs,B):
            for x in res:
                c=(x.get('checkSuite') or {}).get('checkRuns') or {'nodes':[],'totalCount':0}
                if c['totalCount']>60: print('trunc',x['databaseId'],c['totalCount'],file=sys.stderr)
                for y in c['nodes']: f.write(json.dumps(dict(run=x['databaseId'],**y))+'\n');n+=1
    print('jobs',n)
