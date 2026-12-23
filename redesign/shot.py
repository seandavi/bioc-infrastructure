import glob,sys
from playwright.sync_api import sync_playwright
exe=sorted(glob.glob('/home/davsean/.cache/ms-playwright/chromium-*/chrome-linux*/chrome'))[-1]
with sync_playwright() as p:
    b=p.chromium.launch(executable_path=exe)
    for w,h in((1280,1000),(390,900)):
        for f in sorted(glob.glob('/data/davsean/tmp/dist-mk/mock/*.html')):
            n=f.split('/')[-1][:-5];g=b.new_page(viewport={'width':w,'height':h});g.goto(f'http://127.0.0.1:8796/mock/{n}.html',wait_until='domcontentloaded');g.wait_for_timeout(3000 if n[0]=='b' else 700)
            y=g.evaluate("""()=>{const h=[...document.querySelectorAll('.mk pre')].find(e=>e.offsetParent);return [document.documentElement.scrollWidth, h?Math.round(h.getBoundingClientRect().top):null, Math.round(document.querySelector('.mk').getBoundingClientRect().height)]}""")
            print(w,n,'width',y[0],'install at',y[1],'height',y[2],flush=True);g.screenshot(path=f'shots/{n}-{w}.png');g.close()
