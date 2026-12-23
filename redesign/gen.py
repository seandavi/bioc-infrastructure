"""Three landing-page ideas for bioc-infrastructure#109, on real data inside the site's own header and footer.
usage: gen.py DIST DATA OUT   (a registry build's astro/dist and astro/data)"""
import html, json, os, re, sys, urllib.request
DIST, DATA, OUT = sys.argv[1:4]
e = lambda s: html.escape(str(s or ''))
name_of = lambda d: re.split(r'[ (]', d)[0]
lst = lambda v: v if isinstance(v, list) else [x.strip() for x in str(v or '').split(',') if x.strip()]
def views(version, repo, pkg):
    t = urllib.request.urlopen(urllib.request.Request(f'https://bioconductor.org/packages/{version}/{repo}/VIEWS', headers={'User-Agent': 'bioc-mockups'})).read().decode('utf8', 'replace')
    rec, k = {}, None
    for l in next(s for s in t.split('\n\n') if re.search(rf'(?m)^Package: {re.escape(pkg)}$', s)).split('\n'):
        m = re.match(r'([^\s:][^:]*): ?(.*)', l)
        if m: k = m[1]; rec[k] = m[2]
        elif k: rec[k] += ' ' + l.strip()
    return rec
live = lambda repo, p: json.load(open(f'{DATA}/3.24/{repo}/packages.json'))[p]
PK = {
 'limma': dict(d=live('bioc', 'limma'), v='3.24', repo='bioc', r='4.6', date='December 17, 2026', ok='Checks passed on Linux, Windows and macOS'),
 'ADAPT': dict(d=live('bioc', 'ADAPT'), v='3.24', repo='bioc', r='4.6', date='November 25, 2026', ok='Checks passed on Linux, Windows and macOS'),
 'org.Hs.eg.db': dict(d=live('data/annotation', 'org.Hs.eg.db'), v='3.24', repo='data/annotation', r='4.6', date=None, ok=None),
 'limma-2.14': dict(d=views('2.14', 'bioc', 'limma'), v='2.14', repo='bioc', r='3.1', date=None, ok=None, old='4.0.1'),
}
def parts(p):
    d = p['d']; n = d['Package']; base = f"https://bioconductor.org/packages/{p['v']}/{p['repo']}/"
    titles = lst(d.get('vignetteTitles'))
    vig = [(titles[i] if i < len(titles) else f.split('/')[-1], f.split('.')[-1].upper(), base + f) for i, f in enumerate(lst(d.get('vignettes')))]
    vig.sort(key=lambda v: v[1] != 'HTML')
    au = [re.sub(r'\s*\([^)]*\)|<[^>]*>', '', a).strip() for a in re.split(r',\s*(?![^\[]*\])', d.get('Author', ''))]
    au = [a for a in au if a]
    lead = [a for a in au if re.search(r'aut|cre', a)] or au[:3]
    main = ', '.join(re.sub(r'\s*\[.*', '', a) for a in lead[:4]); rest = len(au) - len(lead[:4])
    authors = f'{e(main)}' + (f' <details class="in"><summary>and {rest} more</summary> {e(", ".join(re.sub(chr(92)+"s*"+chr(92)+"[.*", "", a) for a in au))}</details>' if rest > 0 else '')
    old = p.get('old')
    if old:
        status = f'<div class="st old"><b>Archived release.</b> This is {n} {d["Version"]} from Bioconductor {p["v"]} (R {p["r"]}). The current version is {old}, in Bioconductor 3.24. <a href="#">Go to the current page</a></div>'
        inst = f'<p>This release is no longer updated, and its original install command no longer works. The source package is still here:</p><pre>{n}_{d["Version"]}.tar.gz</pre>'
    else:
        bits = [f'<b>Version {d["Version"]}</b>' + (f', published {p["date"]}' if p['date'] else ''), p['ok']]
        status = '<div class="st ok">' + '. '.join(b for b in bits if b) + '.' + (' <a href="#">Build and check results</a>' if p['ok'] else '') + '</div>'
        inst = f'<p>In R {p["r"]}:</p><pre>if (!require("BiocManager", quietly = TRUE))\n    install.packages("BiocManager")\nBiocManager::install("{n}")</pre>'
    docs = ''.join(f'<li><a href="#">{e(t)}</a> <span class="t">{k}</span></li>' for t, k, _ in vig) + '<li><a href="#">Reference manual</a> <span class="t">PDF</span></li>' + ('<li><a href="#">What changed (NEWS)</a></li>' if d.get('hasNEWS') in (True, 'TRUE') else '')
    def deps(label, key, open_=False):
        l = lst(d.get(key));
        return f'<details class="dep"{" open" if open_ else ""}><summary>{label} <span class="t">{len(l)}</span></summary><p>{", ".join(f"<a href=#>{e(x)}</a>" for x in l)}</p></details>' if l else ''
    dep = ''.join(deps(*x) for x in (('Depends', 'Depends'), ('Imports', 'Imports'), ('Suggests', 'Suggests'), ('Packages that depend on it', 'dependsOnMe'), ('Packages that import it', 'importsMe'), ('Packages that suggest it', 'suggestsMe')))
    bv = lst(d.get('biocViews')); topics = ' '.join(f'<a class="chip" href="#">{e(x)}</a>' for x in bv[:8]) + (f' <details class="in"><summary>{len(bv)-8} more</summary> {" ".join(f"<a class=chip href=#>{e(x)}</a>" for x in bv[8:])}</details>' if len(bv) > 8 else '')
    maint = re.sub(r'\s*<.*', '', d.get('Maintainer', '')); url = lst(re.sub(r'\s+', ',', str(d.get('URL') or '')))
    dl = [('Source', d.get('source.ver')), ('Windows', d.get('win.binary.ver')), ('macOS (Intel)', d.get('mac.binary.big-sur-x86_64.ver') or d.get('mac.binary.ver')), ('macOS (Apple silicon)', d.get('mac.binary.sonoma-arm64.ver'))]
    facts = [('Version', d['Version']), ('Bioconductor', f'{p["v"]} <a href="#">Other releases</a>'), ('License', e(d.get('License'))), ('Maintainer', e(maint)),
             ('Homepage', f'<a href="#">{e(url[0].split("//")[-1].strip("/"))}</a>' if url else ''), ('Downloads', '<br>'.join(f'<a href="#">{l}</a>' for l, f in dl if f)),
             ('Source code', '<a href="#">git.bioconductor.org</a>' if p['repo'] == 'bioc' else ''), ('DOI', f'<a href="#">10.18129/B9.bioc.{n}</a>')]
    return dict(n=n, title=e(d['Title']), desc=e(d['Description']), authors=authors, status=status, inst=inst, docs=docs, dep=dep, topics=topics, facts=[f for f in facts if f[1]], vig=vig, maint=e(maint))
fl = lambda x: '<dl>' + ''.join(f'<dt>{a}</dt><dd>{b}</dd>' for a, b in x['facts']) + '</dl>'
helpb = lambda x: f'<p><a href="#">Ask on the support site</a><br><a href="#">Report a problem</a></p>'
head = lambda x: f'<h1>{x["n"]}</h1><p class="sub">{x["title"]}</p>'
def A(x): return f'''{head(x)}{x["status"]}<p class="lead">{x["desc"]}</p>
<div class="three"><section><h2>Install</h2>{x["inst"]}</section><section><h2>Learn</h2><ul>{x["docs"]}</ul></section><section><h2>Get help</h2>{helpb(x)}<p class="s">Maintained by {x["maint"]}</p><p class="s"><a href="#">How to cite {x["n"]}</a></p></section></div>
<h2>About</h2><div><b>Authors:</b> {x["authors"]}</div><div style="margin:10px 0">{x["topics"]}</div>{fl(x)}<h2>Dependencies</h2>{x["dep"]}'''
def B(x):
    v = x['vig']; h = next((i for i in v if i[1] == 'HTML'), None)
    tabs = ''.join(f'<a class="tab{" on" if i == 0 else ""}" href="#">{e(t)}{"" if k == "HTML" else " (PDF)"}</a>' for i, (t, k, _) in enumerate(v)) + '<a class="tab" href="#">Reference manual (PDF)</a><a class="tab" href="#">Package details</a>'
    body = f'<iframe src="{h[2]}" title="{e(h[0])}"></iframe>' if h else f'<div class="none"><p><b>{"This package has no vignette." if not v else "The documentation of this release is only available as PDF."}</b></p><ul>{x["docs"]}</ul><p>{x["desc"]}</p></div>'
    return f'''<div class="mkbar"><div>{head(x)}</div><div class="s">{x["maint"]}<br><a href="#">Get help</a> · <a href="#">Cite</a></div></div>{x["status"]}<details class="dep"><summary>Install {x["n"]}</summary>{x["inst"]}</details><nav class="tabs">{tabs}</nav>{body}'''
def C(x): return f'''{head(x)}{x["status"]}<div class="cols"><div><p class="lead">{x["desc"]}</p><h2>Install</h2>{x["inst"]}<h2>Documentation</h2><ul>{x["docs"]}</ul><h2>Authors and citation</h2><div>{x["authors"]}</div><p><a href="#">How to cite {x["n"]}</a></p><h2>Dependencies</h2>{x["dep"]}</div>
<aside>{fl(x)}<h3>Help</h3>{helpb(x)}<h3>Topics</h3><div>{x["topics"]}</div></aside></div>'''
CSS = '''<style>.mk{font-size:17px;line-height:1.5}.mk h1{margin:.2em 0 0}.mk h2{font-size:22px;margin:28px 0 8px}.mk h3{font-size:17px;margin:20px 0 4px}.mk p{margin:8px 0}.mk .sub{font-size:21px;margin:14px 0}.mk .lead{max-width:75ch}
.mk .st{border-left:5px solid #0B5A3C;background:#EDF6F1;padding:10px 16px;margin:14px 0}.mk .st.old{border-color:#7A4A05;background:#FDF6E7}.mk .s{font-size:15px}.mk .t{color:#5d657c;font-size:14px}
.mk pre{background:#32363f;color:#fff;padding:12px 14px;border-radius:6px;font:14px/1.45 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;margin:8px 0;border:0}.mk ul{list-style:none;padding:0;margin:8px 0}.mk li{padding:5px 0;margin:0}.mk li::before{content:none}
.mk .three{display:grid;grid-template-columns:1.5fr 1.2fr .9fr;gap:18px;margin:20px 0}.mk .three section{border:1px solid #cfd8dc;border-radius:8px;padding:6px 18px 14px;min-width:0}.mk .three h2{margin:10px 0 4px}
.mk dl{display:grid;grid-template-columns:auto 1fr;gap:7px 16px;margin:10px 0;font-size:15.5px}.mk dt{color:#5d657c}.mk dd{margin:0;overflow-wrap:anywhere}.mk .chip{display:inline-block;border:1px solid #cfd8dc;border-radius:99px;padding:1px 10px;margin:2px 0;font-size:14px;text-decoration:none}
.mk .dep{border-top:1px solid #dfe5e8;padding:9px 0;margin:0}.mk summary{cursor:pointer;font-weight:600}.mk details.in{display:inline;margin:0;padding:0;border:0}.mk .in summary{display:inline;font-weight:400;text-decoration:underline}
.mk .cols{display:grid;grid-template-columns:minmax(0,1fr) 330px;gap:48px}.mk aside{border-left:1px solid #dfe5e8;padding-left:24px}.mk aside h3{border-top:1px solid #dfe5e8;padding-top:14px}
.mk .mkbar{display:flex;justify-content:space-between;align-items:end;gap:20px}.mk .tabs{display:flex;flex-wrap:wrap;gap:4px;border-bottom:2px solid #cfd8dc;margin:14px 0 0}.mk .tab{padding:9px 14px;text-decoration:none}.mk .tab.on{border-bottom:4px solid #1a81c2;font-weight:700}.mk iframe{width:100%;height:1500px;border:0}.mk .none{padding:18px 0}
@media(max-width:760px){.mk .three,.mk .cols{grid-template-columns:minmax(0,1fr);gap:14px}.mk aside{border-left:0;padding:0}.mk .mkbar{display:block}}</style>'''
t = open(f'{DIST}/packages/3.24/bioc/html/limma.html').read()
i, j = t.index('<ul class="breadcrumbs"'), t.index('</section> </div> </main>')
os.makedirs(OUT, exist_ok=True)
for pk, p in PK.items():
    x = parts(p)
    for d, f in (('a', A), ('b', B), ('c', C)):
        open(f'{OUT}/{d}-{pk}.html', 'w').write(t[:i] + CSS + '<div class="mk">' + f(x) + '</div>' + t[j:])
