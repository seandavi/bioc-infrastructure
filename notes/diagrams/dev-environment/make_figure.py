#!/usr/bin/env python3
"""Draw the dev-environment figure (what runs where) as SVG, light and dark. Stdlib only.

    python3 diagrams/dev-environment/make_figure.py

Reuses the helpers and palettes of diagrams/unified-search/make_figures.py.
Colour roles: blue = production path, green = dev path, amber = legacy (master),
violet = the registry. Dashed = planned, not running yet.
"""
import importlib.util
from pathlib import Path

OUT = Path(__file__).parent
_spec = importlib.util.spec_from_file_location("uf", OUT.parent / "unified-search" / "make_figures.py")
uf = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(uf)
P, use, svg, text, box, group, arrow, pill = uf.P, uf.use, uf.svg, uf.text, uf.box, uf.group, uf.arrow, uf.pill


def dashed(s):
    return s.replace('stroke-width="2.2"', 'stroke-width="2.2" stroke-dasharray="7 6"', 1)


def figure():
    b = []
    # columns: sources, jobs, buckets, Workers, hostnames
    C = dict(src=30, job=330, bkt=640, wk=970, host=1250)
    b.append(text(C["src"], 40, "SOURCES", 14, "MUTED", 700, mono=True))
    b.append(text(C["job"], 40, "JOBS THAT WRITE", 14, "MUTED", 700, mono=True))
    b.append(text(C["bkt"], 40, "R2 BUCKETS", 14, "MUTED", 700, mono=True))
    b.append(text(C["wk"], 40, "WORKERS", 14, "MUTED", 700, mono=True))
    b.append(text(C["host"], 40, "HOSTNAMES", 14, "MUTED", 700, mono=True))

    # sources
    b.append(box(C["src"], 60, 250, 95, "master", ["legacy docroot", "(BBS output, nanoc)"], "AMBER"))
    b.append(box(C["src"], 215, 250, 120, "bioconductor.org", ["repo, astro branch:", "content + site", "builder (Astro)"], "BLUE"))
    b.append(box(C["src"], 400, 250, 95, "bioc-infrastructure", ["packages/checks", "(Astro)"], "GREEN"))
    b.append(box(C["src"], 560, 250, 120, "registry-next", ["Worker + bucket", "bioc-registry,", "fed by r-universe"], "VIOLET"))

    # jobs
    b.append(box(C["job"], 60, 240, 95, "bioc-sync", ["hourly rsync,", "operations host"], "AMBER"))
    b.append(box(C["job"], 215, 240, 120, "astro.yml", ["CI on merge", "to astro"], "BLUE"))
    b.append(box(C["job"], 400, 240, 95, "checks-publish", ["CI, hourly"], "GREEN"))

    # buckets
    b.append(box(C["bkt"], 60, 260, 230, "bioc-site", ["mirror of master", "  (root keys)", "site/<id>/, site/latest", "packages/stats/", "releases <= 3.22"], "BLUE"))
    b.append(box(C["bkt"], 360, 260, 135, "bioc-web", ["site/<id>/, site/dev", "checks/", "(new, dev only)"], "GREEN"))

    # workers
    b.append(box(C["wk"], 110, 220, 110, "bioc-site", ["production", "mirror fallback on"], "BLUE"))
    b.append(box(C["wk"], 380, 220, 110, "bioc-site-dev", ["SITE_ENV=dev", "no mirror fallback"], "GREEN"))

    # hostnames
    b.append(pill(C["host"], 140, "bioconductor.org", "BLUE"))
    b.append(pill(C["host"], 175, "www, next", "BLUE"))
    b.append(pill(C["host"], 420, "dev.bioconductor.org", "GREEN"))

    # production path
    b.append(arrow([(280, 107), (325, 107)], "AMBER"))
    b.append(arrow([(570, 107), (635, 107)], "AMBER"))
    b.append(arrow([(280, 275), (325, 275)], "BLUE"))
    b.append(arrow([(570, 255), (605, 255), (605, 200), (635, 200)], "BLUE", "site/<id>", (600, 228)))
    b.append(arrow([(900, 165), (965, 165)], "BLUE"))
    b.append(arrow([(1190, 160), (1245, 155)], "BLUE"))
    b.append(arrow([(280, 640), (950, 640), (950, 200), (965, 200)], "VIOLET", "Linux binaries, 3.25", (700, 640)))

    # dev path
    b.append(dashed(arrow([(570, 300), (610, 300), (610, 395), (635, 395)], "GREEN", "site/dev\n(planned)", (560, 350))))
    b.append(arrow([(280, 447), (325, 447)], "GREEN"))
    b.append(arrow([(570, 447), (635, 447)], "GREEN", "checks/", (603, 470)))
    b.append(arrow([(900, 430), (965, 430)], "GREEN"))
    b.append(arrow([(900, 260), (935, 260), (935, 405), (965, 405)], "GREEN", "archive, read-only:\n<= 3.22", (870, 335)))
    b.append(arrow([(1190, 435), (1245, 433)], "GREEN"))
    b.append(dashed(arrow([(280, 600), (1110, 600), (1110, 495)], "VIOLET", "package repositories (planned)", (700, 600))))

    # legend
    ly = 720
    b.append(text(30, ly, "LEGEND", 14, "MUTED", 700, mono=True))
    items = [("BLUE", "production path"), ("GREEN", "dev path"), ("AMBER", "legacy (master)"), ("VIOLET", "registry")]
    x = 120
    for role, label in items:
        b.append(f'<line x1="{x}" y1="{ly - 5}" x2="{x + 40}" y2="{ly - 5}" stroke="{P[role]}" stroke-width="3"/>\n')
        b.append(text(x + 48, ly, label, 14, "TEXT"))
        x += 230
    b.append(f'<line x1="{x}" y1="{ly - 5}" x2="{x + 40}" y2="{ly - 5}" stroke="{P["MUTED"]}" stroke-width="3" stroke-dasharray="7 6"/>\n')
    b.append(text(x + 48, ly, "planned, not running yet", 14, "TEXT"))
    return svg(1480, 740, b, "What runs where: production and dev environments of bioconductor.org")


if __name__ == "__main__":
    for theme in ("light", "dark"):
        use(theme)
        (OUT / f"dev-environment-{theme}.svg").write_text(figure())
        print(f"wrote dev-environment-{theme}.svg")
