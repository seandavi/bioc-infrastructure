"""Mockups for package landing pages: real pages with one status strip added. Facts are real (2026-12-23).
Run: uv run --no-project --with playwright python mock.py [chrome path]"""
import sys
from playwright.sync_api import sync_playwright
D, P = 'https://dev.bioconductor.org/packages/', 'https://bioconductor.org/packages/'
BAD = '''const h=[...document.querySelectorAll('h1,h2,h3')].find(e=>e.textContent.trim()==='Installation');
if(h){let n=h.nextElementSibling;const k=[];while(n&&!/^H[123]$/.test(n.tagName)){k.push(n);n=n.nextElementSibling}
h.insertAdjacentHTML('afterend',%r);k.forEach(e=>e.remove())}'''
# name: url, kind, strip, extra script
M = {
 '1-published': (D+'release/bioc/html/limma.html', 'ok', '<b>Version 4.0.1</b>, published December 17, 2026. Checks passed on Linux, Windows and macOS. <a href="#">Build and check results</a>', ''),
 '2-blocked': (P+'3.24/bioc/html/AMARETTO.html', 'bad', '<b>Not available in Bioconductor 3.24.</b> Version 1.30.0 failed its checks on Linux, Windows and macOS. <a href="#">See what failed</a><br>The last release that has it is Bioconductor 3.23, with version 1.28.0. <a href="#">AMARETTO in 3.23</a>',
    BAD % '<p>AMARETTO can not be installed from Bioconductor 3.24. It is available in <a href="#">Bioconductor 3.23</a>, which uses R 4.6.</p>'),
 '3-archive-3.18': (P+'3.18/bioc/html/limma.html', 'old', '<b>Archived release.</b> This is limma 3.58.1 from Bioconductor 3.18 (October 2023, R 4.3). It is no longer updated.<br>The current version is 4.0.1, in Bioconductor 3.24. <a href="#">Go to the current page</a>', ''),
 '4-archive-2.14': (P+'2.14/bioc/html/limma.html', 'old', '<b>Archived release.</b> This is limma 3.20.9 from Bioconductor 2.14 (April 2014, R 3.1). It is no longer updated, and the <code>biocLite</code> commands on this page no longer work.<br>The current version is 4.0.1, in Bioconductor 3.24. <a href="#">Go to the current page</a>', ''),
 '5-archive-1.8': (P+'1.8/bioc/html/limma.html', 'old', '<b>Archived release.</b> This is limma 2.6.2 from Bioconductor 1.8 (April 2006, R 2.3). It is no longer updated.<br>The current version is 4.0.1, in Bioconductor 3.24. <a href="#">Go to the current page</a>', ''),
 '6-removed': (P+'3.18/bioc/html/CORREP.html', 'bad', '<b>Removed from Bioconductor.</b> CORREP was last in Bioconductor 3.18 (October 2023, R 4.3), with version 1.68.0. This page is an archive; there is no newer version. <a href="#">About removed packages</a>', ''),
}
CSS = {'ok': '#0B5A3C;background:#EDF6F1', 'bad': '#C2410C;background:#FDF1EA', 'old': '#7A4A05;background:#FDF6E7'}
STRIP = '''([html,css,extra])=>{const h=document.querySelector('h1');
const p=[...document.querySelectorAll('p')].find(e=>/^This package is for version/.test(e.textContent.trim())); if(p)p.remove();
if(css.startsWith('#C2410C')){const r=[...document.querySelectorAll('p')].find(e=>/^This is the released version/.test(e.textContent.trim().replace(/\\s+/g,' ')));
if(r){const a=r.querySelector('a');while(r.firstChild&&r.firstChild!==a)r.firstChild.remove();a.before('For the devel version, see ')}}
const d=document.createElement('div'); d.innerHTML=html;
d.style.cssText='border-left:5px solid '+css+';color:#15171C;padding:12px 16px;margin:14px 0;font-size:16px;line-height:1.55;text-align:left;clear:both';
d.querySelectorAll('a').forEach(a=>a.style.cssText='color:#0B5C8A;text-decoration:underline;font-weight:600'); h.after(d); if(extra)new Function(extra)();}'''
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
    for w, hgt in ((1280, 900), (390, 844)):
        for n, (u, k, html, extra) in M.items():
            g = b.new_page(viewport={'width': w, 'height': hgt}); g.goto(u, wait_until='domcontentloaded', timeout=30000); g.wait_for_timeout(1500)
            if w == 1280 and n[0] in '4': g.screenshot(path=f'shots/{n}-today.png', timeout=15000)
            g.evaluate(STRIP, [html, CSS[k], extra]); g.wait_for_timeout(200)
            g.screenshot(path=f'shots/{n}-{w}.png', timeout=15000); g.close(); print(w, n)
