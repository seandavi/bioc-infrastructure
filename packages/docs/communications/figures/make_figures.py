#!/usr/bin/env python3
"""Figures for the blog post on bioconductor.org's move to Cloudflare, light and dark. Stdlib only.

    python3 communications/figures/make_figures.py      # from packages/docs

Reuses the helpers and palettes of diagrams/unified-search/make_figures.py.
Colour roles: amber = the old AWS setup, blue = serving today, green = packages and builds.
The numbers are hard-coded from the sources named in the post; rerun after changing them.
"""
import importlib.util
from pathlib import Path

OUT = Path(__file__).parent
_spec = importlib.util.spec_from_file_location(
    "uf", OUT.parent.parent / "diagrams" / "unified-search" / "make_figures.py")
uf = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(uf)
P, use, svg, text, box, arrow = uf.P, uf.use, uf.svg, uf.text, uf.box, uf.arrow


def dashed(s):
    return s.replace('stroke-width="2.2"', 'stroke-width="2.2" stroke-dasharray="7 6"', 1)


def before_after():
    b = []
    # Before
    b.append(text(30, 40, "BEFORE: UNTIL SEPTEMBER 28, 2026", 15, "AMBER", 700, mono=True))
    b.append(box(30, 65, 230, 110, "You", ["a web browser,", "or R installing", "a package"], "MUTED"))
    b.append(box(370, 65, 330, 110, "Amazon CloudFront", ["a delivery network that", "keeps copies of popular", "files near you"], "AMBER"))
    b.append(box(810, 65, 330, 110, "One web server", ["master.bioconductor.org", "on Amazon (AWS), with", "one disk behind it"], "AMBER"))
    b.append(box(810, 215, 330, 90, "OSN archive", ["older releases, reached", "by a redirect"], "AMBER"))
    b.append(arrow([(260, 120), (365, 120)], "AMBER"))
    b.append(arrow([(700, 120), (805, 120)], "AMBER", "on a miss", (752, 95)))
    b.append(dashed(arrow([(145, 175), (145, 260), (805, 260)], "AMBER", "old releases: \"look over there\"", (470, 260))))
    b.append(text(1180, 100, "Every file the delivery", 15, "MUTED"))
    b.append(text(1180, 122, "network lacked was read", 15, "MUTED"))
    b.append(text(1180, 144, "from that one disk.", 15, "MUTED"))

    # After
    y0 = 380
    b.append(f'<line x1="30" y1="{y0 - 40}" x2="1470" y2="{y0 - 40}" stroke="{P["MUTED"]}" stroke-width="1" stroke-dasharray="3 6"/>\n')
    b.append(text(30, y0, "AFTER: SINCE SEPTEMBER 28, 2026", 15, "BLUE", 700, mono=True))
    b.append(box(30, y0 + 25, 230, 110, "You", ["a web browser,", "or R installing", "a package"], "MUTED"))
    b.append(box(370, y0 + 25, 330, 110, "Cloudflare's network", ["data centers worldwide;", "each keeps copies of", "what its region asks for"], "BLUE"))
    b.append(box(810, y0 + 25, 300, 110, "A small program", ["runs inside that network", "(a Worker) and picks the", "file for each request"], "BLUE"))
    b.append(box(1190, y0 + 25, 280, 110, "Storage (R2)", ["every release,", "7.8 million files,", "5.35 TB"], "BLUE"))
    b.append(arrow([(260, y0 + 80), (365, y0 + 80)], "BLUE"))
    b.append(arrow([(700, y0 + 80), (805, y0 + 80)], "BLUE", "on a miss", (752, y0 + 55)))
    b.append(arrow([(1110, y0 + 80), (1185, y0 + 80)], "BLUE"))
    b.append(box(810, y0 + 200, 300, 90, "New packages", ["copied every hour from", "the old server"], "GREEN"))
    b.append(box(1190, y0 + 200, 280, 90, "Website pages", ["built from GitHub on", "every change"], "GREEN"))
    b.append(arrow([(1110, y0 + 245), (1150, y0 + 245), (1150, y0 + 160), (1260, y0 + 160), (1260, y0 + 140)], "GREEN"))
    b.append(arrow([(1330, y0 + 200), (1330, y0 + 140)], "GREEN"))

    # legend
    ly = 735
    b.append(text(30, ly, "LEGEND", 14, "MUTED", 700, mono=True))
    x = 120
    for role, label in (("AMBER", "the old setup on AWS"), ("BLUE", "serving today, on Cloudflare"), ("GREEN", "how new content arrives")):
        b.append(f'<line x1="{x}" y1="{ly - 5}" x2="{x + 40}" y2="{ly - 5}" stroke="{P[role]}" stroke-width="3"/>\n')
        b.append(text(x + 48, ly, label, 14, "TEXT"))
        x += 340
    return svg(1500, 755, b, "Before and after. Before September 28, 2026, requests went to Amazon CloudFront, which passed anything it had not cached to one web server on AWS with one disk; older releases were redirected to the OSN archive. Since then, requests go to Cloudflare's network, where a small program (a Worker) picks the file for each request from R2 storage holding every release, 7.8 million files and 5.35 TB. New packages are copied in hourly, and website pages are built from GitHub on every change.")


def request_path():
    b = []
    b.append(box(30, 150, 230, 100, "A request", ["a page, a package,", "a package index"], "MUTED"))
    b.append(box(360, 130, 330, 140, "Nearest data center", ["has a copy?", "(each keeps its own)"], "BLUE"))
    b.append(box(800, 30, 330, 120, "Yes: answered at once", ["62% of requests", "98% of package indexes"], "BLUE"))
    b.append(box(800, 250, 330, 120, "No: read storage", ["34% of requests;", "a copy is kept for", "the next person"], "BLUE"))
    b.append(box(1230, 250, 230, 120, "Storage (R2)", ["no charge for", "data sent out"], "BLUE"))
    b.append(box(800, 450, 330, 100, "A package changes", ["the hourly copy clears", "just those files everywhere"], "GREEN"))
    b.append(arrow([(260, 200), (355, 200)], "BLUE"))
    b.append(arrow([(690, 170), (795, 95)], "BLUE"))
    b.append(arrow([(690, 230), (795, 305)], "BLUE"))
    b.append(arrow([(1130, 310), (1225, 310)], "BLUE"))
    b.append(arrow([(965, 450), (965, 375)], "GREEN", "the next request\nreads the new file", (1180, 420)))
    b.append(text(30, 600, "Shares of all requests, 2026-11-17 to 2026-12-16. The other 4% are redirects and partial downloads.", 15, "MUTED"))
    return svg(1490, 620, b, "How a request is answered. The nearest Cloudflare data center checks for a copy. 62% of requests, and 98% of package-index requests, are answered from that copy at once. The other 34% are read from R2 storage, which charges nothing for data sent out, and a copy is kept for the next person. When a package changes, the hourly copy clears just those files from every data center. Shares from 2026-11-17 to 2026-12-16; the remaining 4% are redirects and partial downloads.")


def costs():
    # infra-costs daily_costs: Amazon CloudFront + AWS WAF per month (USD), Bioconductor AWS account.
    aws = [("Oct", 2075), ("Nov", 2723), ("Dec", 1646), ("Jan", 1518), ("Feb", 1419), ("Mar", 2419),
           ("Apr", 2221), ("May", 1704), ("Jun", 1230), ("Jul", 1491), ("Aug", 2645), ("Sep", 2854),
           ("Oct", 41), ("Nov", 41)]
    cf_est = 180  # estimated Cloudflare cost of the site per month, see the post
    b = []
    x0, y0, h, top = 110, 470, 400, 3000
    bw, gap = 58, 26
    for v in (0, 1000, 2000, 3000):
        y = y0 - v / top * h
        b.append(f'<line x1="{x0 - 10}" y1="{y}" x2="{x0 + len(aws) * (bw + gap)}" y2="{y}" stroke="{P["MUTED"]}" stroke-width="0.6" stroke-dasharray="2 5"/>\n')
        b.append(text(x0 - 18, y + 5, f"${v:,}", 14, "MUTED", 400, "end", mono=True))
    for i, (m, v) in enumerate(aws):
        x = x0 + i * (bw + gap)
        hh = v / top * h
        b.append(f'<rect x="{x}" y="{y0 - hh}" width="{bw}" height="{hh}" rx="4" fill="{P["AMBER"]}"/>\n')
        if i >= 12:
            eh = cf_est / top * h
            b.append(f'<rect x="{x}" y="{y0 - hh - eh}" width="{bw}" height="{eh}" rx="4" fill="{P["BLUE"]}55" stroke="{P["BLUE"]}" stroke-width="1.5" stroke-dasharray="4 3"/>\n')
            b.append(text(x + bw / 2, y0 - hh - eh - 10, "~$220", 14, "BLUE", 700, "middle", mono=True))
        b.append(text(x + bw / 2, y0 + 24, m, 14, "MUTED", 400, "middle", mono=True))
    b.append(text(x0 + 1.5 * (bw + gap) - gap / 2, y0 + 48, "2025", 14, "MUTED", 700, "middle", mono=True))
    b.append(text(x0 + 8.5 * (bw + gap) - gap / 2, y0 + 48, "2026", 14, "MUTED", 700, "middle", mono=True))
    cx = x0 + 12 * (bw + gap) - gap / 2
    b.append(f'<line x1="{cx}" y1="{y0 + 5}" x2="{cx}" y2="{y0 - h - 10}" stroke="{P["TEXT"]}" stroke-width="1.5" stroke-dasharray="6 4"/>\n')
    b.append(text(cx - 8, y0 - h - 18, "switch to Cloudflare, Sep 28", 14, "TEXT", 600, "end", mono=True))
    lx = x0 + 14 * (bw + gap) + 20
    b.append(f'<rect x="{lx}" y="130" width="22" height="16" rx="3" fill="{P["AMBER"]}"/>\n')
    b.append(text(lx + 32, 144, "AWS: CloudFront + firewall (WAF), billed", 14, "TEXT"))
    b.append(f'<rect x="{lx}" y="165" width="22" height="16" rx="3" fill="{P["BLUE"]}55" stroke="{P["BLUE"]}" stroke-dasharray="4 3"/>\n')
    b.append(text(lx + 32, 179, "Cloudflare: serving the site, estimated", 14, "TEXT"))
    b.append(text(lx, 225, "After the switch: $41 of", 14, "MUTED"))
    b.append(text(lx, 245, "AWS firewall charges remain,", 14, "MUTED"))
    b.append(text(lx, 265, "plus about $180 at Cloudflare.", 14, "MUTED"))
    return svg(1650, 540, b, "Monthly cost of serving bioconductor.org, October 2025 to November 2026. Amazon CloudFront plus its firewall (AWS WAF) cost between $1,230 and $2,854 a month, $1,995 on average over the twelve months before the switch. After the switch to Cloudflare on September 28, 2026, the AWS charge is $41 a month for the firewall, plus an estimated $180 a month on Cloudflare.")


def traffic_mix():
    # bioc-traffic day rollup, overall, v0 classes, mean requests per day 2026-11-17 .. 2026-12-16.
    rows = [("R and other package tools", 2.03, "GREEN"), ("Web browsers", 1.61, "BLUE"),
            ("Other automated clients", 1.00, "MUTED"), ("Search engines", 0.46, "VIOLET"),
            ("Mirrors", 0.23, "MUTED"), ("Automated testing (CI)", 0.12, "MUTED"),
            ("AI crawlers", 0.12, "VIOLET"), ("Unknown", 0.11, "MUTED"), ("Uptime monitors", 0.03, "MUTED")]
    b = []
    scale = 330
    for i, (lab, m, r) in enumerate(rows):
        y = 20 + i * 52
        b.append(text(330, y + 26, lab, 17, "TEXT", 500, "end"))
        b.append(f'<rect x="350" y="{y + 6}" width="{m * scale}" height="30" rx="5" fill="{P[r]}"/>\n')
        b.append(text(360 + m * scale, y + 28, f"{m:.2f}M", 16, r, 700, mono=True))
    b.append(text(30, 500, "Average requests per day, 2026-11-17 to 2026-12-16. Total: 5.69 million a day.", 15, "MUTED"))
    return svg(1150, 520, b, "Who uses bioconductor.org, average requests per day from 2026-11-17 to 2026-12-16, 5.69 million in total: R and other package tools 2.03 million, web browsers 1.61 million, other automated clients 1.00 million, search engines 0.46 million, mirrors 0.23 million, automated testing 0.12 million, AI crawlers 0.12 million, unknown 0.11 million, uptime monitors 0.03 million.")


FIGS = {"before-after": before_after, "request-path": request_path, "costs": costs, "traffic-mix": traffic_mix}

if __name__ == "__main__":
    for theme in ("light", "dark"):
        use(theme)
        for name, fn in FIGS.items():
            s = fn()
            assert s.count("<svg") == 1 and "<title>" in s, name
            (OUT / f"{name}-{theme}.svg").write_text(s)
            print("wrote", f"{name}-{theme}.svg")
