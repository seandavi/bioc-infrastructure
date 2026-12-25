#!/usr/bin/env python3
"""Writes the page on how packages are built and delivered: index.html, and its first figure as
architecture-{light,dark}.svg, which the bioc-package-builder README shows. Standard library only.

    python3 make.py          write them
    python3 make.py --check  exit 1 if they are out of date (docs-check.sh, weekly)

The schema is read from the code: registry-next's here, the scheduler's from bioc-package-builder's
main on GitHub. Either way it stops when a table's columns, or a switch the page says is off, differ
from what is written below: correct the text, and CHECKED, then run it again."""
import html, re, sqlite3, sys, urllib.request
from pathlib import Path

CHECKED = "2026-12-22"
HERE = Path(__file__).resolve().parent
REGISTRY = HERE.parents[1] / "registry-next/src"
def builder(path):
    with urllib.request.urlopen(f"https://raw.githubusercontent.com/seandavi/bioc-package-builder/main/{path}", timeout=30) as f:
        return f.read().decode()
esc = html.escape

# ---------- figures ----------
def box(x, y, w, h, title, lines=(), role=""):
    n = len(lines); top = y + h / 2 - (n * 16) / 2 + 5
    out = f'<rect class="b {role}" x="{x}" y="{y}" width="{w}" height="{h}" rx="5"/>'
    out += f'<text class="t" x="{x+w/2}" y="{top}">{esc(title)}</text>'
    return out + "".join(f'<text class="s" x="{x+w/2}" y="{top+16*(i+1)}">{esc(l)}</text>' for i, l in enumerate(lines))
def arrow(pts, cls=""):
    return f'<polyline class="a {cls}" points="{" ".join(f"{x},{y}" for x, y in pts)}" marker-end="url(#{"off" if "off" in cls else "tip"})"/>'
def label(x, y, text, anchor="middle"): return f'<text class="l" x="{x}" y="{y}" text-anchor="{anchor}">{esc(text)}</text>'
def group(x, y, w, h, title): return f'<rect class="g" x="{x}" y="{y}" width="{w}" height="{h}" rx="8"/><text class="gt" x="{x+20}" y="{y+23}">{esc(title)}</text>'
FIG = [0]
def figure(w, h, alt, caption, *parts):
    FIG[0] += 1
    return (f'<figure><div class="scroll"><svg viewBox="0 0 {w} {h}" role="img" aria-label="{esc(alt)}">{"".join(parts)}</svg></div>'
            f'<figcaption><b>Figure {FIG[0]}.</b> {caption}</figcaption></figure>')
TAB = [0]
def table(caption, head, rows):
    TAB[0] += 1
    return (f'<div class="scroll"><table><caption><b>Table {TAB[0]}.</b> {caption}</caption><thead><tr>' + "".join(f'<th scope="col">{c}</th>' for c in head) + "</tr></thead><tbody>"
            + "".join("<tr>" + "".join(f"<td>{c}</td>" for c in r) + "</tr>" for r in rows) + "</tbody></table></div>")

ARCH = (1000, 592, "Commit feeds, git and the manifest feed the scheduler, which starts GitHub Actions runs; a run pushes its build to the registry.",
  "The three parts and what passes between them. Amber: outside services and people. Green: the build system. Violet: the registry. The dashed line is a step that exists in code and is switched off.",
  group(290, 16, 340, 560, "Build system: bioc-package-builder"), group(690, 16, 296, 560, "Registry: registry-next"),
  box(14, 60, 214, 52, "Commit feeds", ["bioconductor.org, every 5 min"], "ext"), box(14, 122, 214, 52, "Branch heads", ["git.bioconductor.org"], "ext"),
  box(14, 184, 214, 52, "Software manifest", ["bioc/manifest on GitHub"], "ext"), box(14, 246, 214, 52, "A maintainer", ["POST /admin/…"], "ext"),
  box(14, 438, 214, 52, "Build inputs", ["git, r-universe, CRAN"], "ext"),
  *[arrow([(228, y), (308, y)]) for y in (86, 148, 210, 272)],
  box(310, 60, 300, 238, "Scheduler", ["Cloudflare Worker", "with one Durable Object", "", "Decides what to build,", "starts it and follows it.", "State in its own SQLite."], "bld"),
  box(310, 372, 300, 184, "GitHub Actions run", ["build-package.yml", "", "resolve → build → docker", "→ summary → push", "", "One commit, one R version"], "bld"),
  arrow([(400, 298), (400, 370)]), label(392, 339, "starts", "end"), arrow([(520, 372), (520, 300)]), label(528, 339, "webhooks", "start"),
  arrow([(228, 464), (308, 464)]),
  arrow([(610, 446), (708, 446)]), label(659, 438, "record, files"), arrow([(710, 490), (612, 490)]), label(661, 508, "receipt"),
  arrow([(610, 270), (636, 270), (636, 412), (708, 412)], "thin"), label(641, 340, "asks for", "start"), label(641, 354, "receipt", "start"),
  box(710, 396, 256, 132, "Push API", ["/v1/builds", "", "Checks who is calling,", "the record and every sha256"], "reg"),
  box(724, 276, 112, 62, "Postgres", ["records"], "reg"), box(852, 276, 112, 62, "R2", ["cas/{sha256}"], "reg"),
  arrow([(780, 396), (780, 340)]), arrow([(908, 396), (908, 340)]),
  box(710, 158, 256, 66, "Publishing rules", ["looked at every 15 min"], "reg"), arrow([(780, 276), (780, 226)]),
  box(710, 60, 256, 52, "Repository files", ["registry.bioconductor.org"], "reg"), arrow([(838, 158), (838, 114)], "off"), label(848, 140, "off for pushed builds", "start"))
arch = figure(*ARCH)

trig = figure(1000, 300, "Four triggers pass through a rule and end as a queued build or a would-build record.",
  "How a trigger becomes a build. The first three go through the rule, so the same commit is never built twice by itself. A manual build skips the rule but not the build list.",
  box(10, 20, 170, 54, "Feed", ["every 5 min"], "ext"), box(10, 90, 170, 54, "Sweep", ["every 4 h"], "ext"),
  box(10, 160, 170, 54, "Epoch bump", ["by hand"], "ext"), box(10, 230, 170, 54, "Manual build", ["by hand"], "ext"),
  box(222, 20, 140, 124, "Ask git", ["for the", "branch head"], "bld"), arrow([(180, 47), (220, 47)]), arrow([(180, 117), (220, 117)]),
  box(404, 20, 160, 194, "The rule", ["Is the commit or", "the epoch different", "from the last one", "acted on?"], "bld"), arrow([(362, 82), (402, 82)]), arrow([(180, 187), (402, 187)]),
  box(612, 20, 150, 194, "The limits", ["Live mode, and", "on the build list?"], "bld"), arrow([(564, 117), (610, 117)]), label(587, 109, "yes"),
  box(812, 20, 176, 62, "“Would build”", ["recorded, not built"], ""), arrow([(762, 51), (810, 51)]), label(786, 43, "no"),
  box(812, 150, 176, 134, "Queued", ["a few runs at a time,", "one per package", "and branch"], "bld"), arrow([(762, 187), (810, 187)]), label(786, 179, "yes"),
  arrow([(180, 257), (810, 257)]), label(495, 249, "build list only; the head is read from git first"))

states = figure(1000, 284, "States of a build in the scheduler.",
  "The states of one row in <code>attempts</code>. Re-running a finished run on GitHub moves the same row back to <i>running</i>. If GitHub refuses the credential or a rate limit is hit, the row goes back to <i>queued</i>.",
  box(16, 90, 150, 54, "queued", (), "bld"), box(290, 90, 150, 54, "dispatching", (), "bld"), box(560, 90, 150, 54, "running", (), "bld"), box(834, 90, 150, 54, "finished", (), "bld"),
  box(16, 214, 150, 54, "superseded"), box(290, 214, 150, 54, "review", ["a person decides"], "bad"),
  arrow([(166, 117), (288, 117)]), label(227, 92, "slot is free,"), label(227, 107, "head rechecked"), arrow([(440, 117), (558, 117)]), label(499, 107, "run id known"), arrow([(710, 117), (832, 117)]), label(771, 107, "run ended"),
  arrow([(365, 90), (365, 38), (909, 38), (909, 88)]), label(637, 30, "GitHub refused the build itself"),
  arrow([(91, 144), (91, 212)]), label(101, 175, "head, epoch or", "start"), label(101, 190, "list changed", "start"), arrow([(365, 144), (365, 212)]), label(375, 175, "no answer, and no run", "start"), label(375, 190, "found in 10 min", "start"),
  arrow([(440, 230), (635, 230), (635, 146)]), label(545, 222, "run found"), arrow([(440, 256), (909, 256), (909, 146)]), label(680, 248, "closed: no run ever started"))

def seq():
    lanes = [(120, "push job"), (380, "GitHub OIDC"), (640, "Registry"), (890, "Postgres and R2")]
    out = [f'<line class="life" x1="{x}" y1="52" x2="{x}" y2="520"/>' + box(x-90, 10, 180, 40, n, (), r) for (x, n), r in zip(lanes, ("bld", "ext", "reg", "reg"))]
    P, G, R, D = (x for x, _ in lanes)
    msgs = [(P, G, "1  ask for a token for this registry"), (G, P, "2  signed token, valid for minutes"), (P, R, "3  POST /v1/builds: the record"), (R, G, "4  fetch GitHub's public keys"),
            (R, D, "5  save as “incomplete”"), (R, P, "6  missing: [sha256, …]"), (P, R, "7  PUT …/files/{sha256}, for each"), (R, D, "8  store if the hash matches"),
            (P, R, "9  POST the same record again"), (R, P, "10  status “stored”: the receipt")]
    for i, (a, b, t) in enumerate(msgs):
        y = 92 + i * 45; d = 3 if b > a else -3
        out += [arrow([(a, y), (b - d, y)]), f'<text class="l halo" x="{(a+b)/2 if abs(a-b)<300 else 250}" y="{y-7}" text-anchor="middle">{esc(t)}</text>']
    return out
push = figure(1000, 530, "Sequence of a push from the builder to the registry.",
  "The push. The registry checks the token on steps 3, 7 and 9, and keys are cached for an hour, so step 4 is usually skipped. Every call can be repeated safely.", *seq())

def ent(x, y, name, keys, role): return box(x, y, 206, 80, name, keys, role)
er1 = figure(1000, 296, "Relationships between the scheduler's tables.", "The scheduler's tables. The lines are matching values, not declared foreign keys. <code>decisions</code> and <code>kv</code> stand alone.",
  ent(10, 30, "packages", ["package"], "bld"), ent(268, 30, "heads", ["package, branch"], "bld"), ent(526, 30, "attempts", ["id"], "bld"), ent(784, 30, "jobs", ["job_id"], "bld"),
  ent(10, 200, "kv", ["key"], ""), ent(268, 200, "commits", ["id"], "bld"), ent(526, 200, "build_keys", ["package, branch, sha,", "epoch, claim"], "bld"), ent(784, 200, "decisions", ["id"], ""),
  *[f'<path class="r" d="{d}"/>' for d in ("M216 70H268", "M474 70H526", "M732 70H784", "M371 110V200", "M629 110V200")],
  label(242, 24, "package"), label(500, 24, "package, branch"), label(758, 24, "run_id"), label(381, 160, "package, branch", "start"), label(639, 160, "package, branch, sha, epoch", "start"))
er2 = figure(1000, 344, "Relationships between the registry's build and publication tables.", "The registry tables a pushed build touches. Solid lines are foreign keys. Dashed lines are matching values that the code checks.",
  ent(10, 30, "assignments", ["bioc_version, package"], "reg"), ent(268, 30, "build_runs", ["gh_repo, run_id,", "run_attempt"], "reg"), ent(526, 30, "publications", ["id"], "reg"), ent(784, 30, "published_artifacts", ["publication_id, os, r_minor,", "arch, distro"], "reg"),
  ent(10, 200, "gate_decisions", ["id"], "reg"), ent(268, 200, "build_files", ["run key, artifact"], "reg"), ent(526, 200, "package_versions", ["src_sha256"], "reg"), ent(784, 200, "cas_objects", ["sha256"], "reg"),
  *[f'<path class="r {c}" d="{d}"/>' for d, c in (("M216 70H268", "soft"), ("M474 70H526", "soft"), ("M732 70H784", ""), ("M371 110V200", ""), ("M629 110V200", ""), ("M887 110V200", ""), ("M732 240H784", ""), ("M371 280V318H887V280", ""))],
  label(242, 24, "package"), label(500, 24, "build_id"), label(758, 24, "publication_id"), label(381, 160, "run key", "start"), label(639, 160, "src_sha256", "start"), label(897, 160, "sha256", "start"), label(629, 312, "sha256"))

# ---------- schema ----------
SCHED = [
 ("packages", "The watch list, from the software manifests.", [("package", "text, key", "Package name"), ("devel, release", "integer", "1 if that branch's manifest lists it")]),
 ("heads", "Where each branch is, and what was last acted on. The rule compares the two.", [("package, branch", "text, key", ""), ("sha", "text", "Head as git last reported it"), ("seen_at", "integer", "When that head was first seen"), ("last_sha, last_epoch", "text, integer", "The commit and epoch last acted on, or the baseline from first sight")]),
 ("build_keys", "The guard against building twice. Never pruned.", [("package, branch, sha, epoch, claim", "key", "At most one automatic build of each combination, ever"), ("claim", "text", "<code>auto</code> (sent) or <code>would</code> (only recorded)"), ("at", "integer", "")]),
 ("attempts", "One row per build.", [("id", "text, key", "<code>package-sha8-random8</code>; also shown in the run's title"), ("package, stream, branch, sha, epoch", "", "What is built"), ("reason", "text", "<code>commit</code>, <code>epoch</code> or <code>manual</code>"), ("state", "text", "See Figure 3"), ("run_id, run_attempt, run_status, conclusion", "", "What GitHub says about the run"), ("queued_at, dispatched_at, started_at, finished_at", "integer", ""), ("verdict", "text", "<code>passed</code>, <code>failed</code>, <code>infrastructure</code>, <code>unknown</code>, <code>dispatch-error</code> or <code>closed</code>; null until judged"), ("detail", "text", "Why, in words"), ("delivery, delivered_at", "", "<code>pending</code>, <code>delivered</code> or <code>undelivered</code>"), ("next_check", "integer", "When to look at the row again")]),
 ("jobs", "The jobs of each run, from webhooks and the GitHub API.", [("job_id", "integer, key", ""), ("run_id, run_attempt", "integer", "By run, because a job event can arrive before the run is matched"), ("name, status, conclusion", "text", ""), ("queued_at, started_at, completed_at, seen_at", "integer", ""), ("lost", "integer", "1 if the machine failed, not the package"), ("verdict", "text", "OK, NOTE, WARNING, ERROR and so on")]),
 ("commits", "Commits seen since the baseline, and which trigger saw them first.", [("id", "integer, key", "Unique by package, branch and sha"), ("package, stream, branch, sha", "text", ""), ("subject, committed_at", "", "From the feed"), ("first_signal, first_at", "", "<code>feed</code>, <code>sweep</code>, <code>manual</code> or <code>dispatch</code>"), ("feed_at, sweep_at", "integer", "When each one showed it"), ("is_head", "integer", "1 if git confirmed it as a branch head")]),
 ("decisions", "The log behind <code>/api/decisions</code>.", [("id, at", "integer", ""), ("kind", "text", "<code>queued</code>, <code>dispatched</code>, <code>finished</code>, <code>would-build</code>, <code>superseded</code>, <code>needs-review</code>, <code>resolved</code>, <code>dispatch-error</code> or <code>setting</code>"), ("package, stream, branch, sha, epoch, reason, signal, detail", "", "What it was about; null where it does not apply")]),
 ("kv", "Everything there is only one of, as JSON.", [("key, value", "text", "Settings (mode, paused, max_active, epochs, versions), feed and sweep progress, next due times, problems, the GitHub hold, the schema version")]),
]
REG = [
 ("build_runs", "One row per run attempt, with its whole record.", [("gh_repo, run_id, run_attempt", "key", "The build's identity; its public id is <code>run_id-run_attempt</code>"), ("builder", "text", "The allowlist entry's id"), ("status", "text", "<code>incomplete</code> or <code>stored</code>; older pulled rows can be <code>ingested</code>, <code>refused</code> or <code>failed</code>"), ("trust, reasons", "text, jsonb", "<code>report</code> or <code>publish</code>, set by the registry, and why it was lowered"), ("package, version, head_branch, src_sha256", "", "Taken from the record and the allowlist"), ("bioc_version", "text", "The Bioconductor version of the branch; null if none is known for it, or until the cron fills in an older row"), ("record", "jsonb", "Build record v2 as sent"), ("received_at, stored_at", "timestamptz", "First push, and when the last file was in"), ("outcome, decision, decided_at, attempts", "", "What publishing decided: <code>published</code>, <code>waiting</code>, <code>superseded</code>, <code>rejected</code>, <code>failed</code> or null"), ("error, tries, first_seen_at, updated_at", "", "Bookkeeping")]),
 ("build_files", "Every package file of a stored build.", [("gh_repo, run_id, run_attempt, artifact", "key", ""), ("config", "text", "<code>source</code>, or the job's name such as <code>linux-devel-x86_64</code>"), ("file, sha256", "text", "The sha256 points to <code>cas_objects</code>"), ("os, distro, arch, r_version, check, image", "text", "What it was built for, and its verdict"), ("source_sha256", "text", "The source tarball the job says it was given"), ("expired_at, expired_sha256", "", "Null unless retention deleted the file: when, and the sha256 it had")]),
 ("cas_objects", "Every file held in R2 at <code>cas/{sha256}</code>.", [("sha256", "text, key", ""), ("md5, size_bytes", "", ""), ("source_url, created_at", "", "Where it came from, and when")]),
 ("assignments", "Which builder publishes which package. A copy of the list in code. Empty today.", [("bioc_version, package", "text, key", ""), ("builder", "text", "")]),
 ("package_versions", "Facts read from a source tarball. Written only when something is published.", [("src_sha256", "text, key", ""), ("package, version", "text", ""), ("description, files, meta", "jsonb", "DESCRIPTION fields, inventory, builder's extras"), ("git_url, git_branch, git_commit, git_commit_at", "", ""), ("created_at", "timestamptz", "")]),
 ("publications", "What is, or was, served.", [("id", "bigint, key", "One current row per bioc_version and package"), ("bioc_version, repo, package, version, src_sha256", "", ""), ("origin", "text", "<code>r-universe</code>, <code>bioconductor</code> or a builder's id"), ("build_id", "text", "The pushed build it came from, if any"), ("bioccheck, archs", "", "Gate results"), ("published_at, superseded_at, revision", "", "Current while <code>superseded_at</code> is null")]),
 ("published_artifacts", "The binaries of a publication.", [("publication_id, os, r_minor, arch, distro", "key", "One slot per platform"), ("filename, sha256", "text", ""), ("check, built_at, build_url, added_at", "", ""), ("expired_at, expired_sha256", "", "Null unless retention deleted the file: when, and the sha256 it had")]),
 ("gate_decisions", "Every change of a gate verdict, with reasons.", [("id", "bigint, key", ""), ("bioc_version, repo, package, version, origin", "text", ""), ("propagate, archs, reasons", "", "The verdict, and each rule's result"), ("decided_at", "timestamptz", "")]),
]
def cards(tables):
    return '<div class="cards">' + "".join(f'<section class="card"><h4><code>{n}</code></h4><p>{d}</p><dl>' + "".join(
        f'<div><dt><code>{c}</code>{f" <small>{t}</small>" if t else ""}</dt>{f"<dd>{m}</dd>" if m else ""}</div>' for c, t, m in cols) + "</dl></section>" for n, d, cols in tables) + "</div>"

schema_ts, migr = builder("scheduler/src/schema.ts"), (REGISTRY / "migrations.ts").read_text()
def same(table, cols, real):
    here = {c.strip() for names, _, _ in cols for c in names.split(",")}
    if here != real: sys.exit(f"{table}: the page and the code differ in {sorted(here ^ real)}")
ddl1 = ";\n".join(re.findall(r"`(CREATE [^`]+)`", schema_ts)) + ";"
db = sqlite3.connect(":memory:"); db.executescript(ddl1)
tables = {r[0] for r in db.execute("select name from sqlite_master where type = 'table'")}
if tables != {n for n, *_ in SCHED}: sys.exit(f"the scheduler's tables are now {sorted(tables)}")
for n, _, cols in SCHED: same(n, cols, {r[1] for r in db.execute(f"pragma table_info({n})")})
# Postgres: no database here, so the columns are read from "create table" and "add column".
real, used = {n: set() for n, *_ in REG}, []
for name, text in re.findall(r'id: "(\w+)".*?sql: `(.*?)`', migr, re.S):
    touched = False
    for verb, t, rest in re.findall(r"\b(create|alter) table (\w+)(.*?);", re.sub(r"--.*", "", text), re.S):
        if t not in real: continue
        touched = True
        if verb == "create": real[t] |= {c for c in re.findall(r'^\s+"?(\w+)"? ', rest, re.M) if c not in ("primary", "foreign", "unique", "check") or f'"{c}"' in rest}
        else:
            real[t] |= set(re.findall(r'add column "?(\w+)', rest))
            if re.search(r"drop column|rename", rest): sys.exit(f"{name} drops or renames a column of {t}: teach make.py to read it")
    if touched: used.append(f"-- {name}\n{text.strip()}")
for n, _, cols in REG: same(n, cols, real[n])
ddl2 = "\n\n".join(used)
# what the page says is switched off
record, builds = (REGISTRY / "record.ts").read_text(), (REGISTRY / "builds.ts").read_text()
for text, line in ((record, 'trust: "report",'), (record, "ASSIGNMENTS: Assignment[] = [];"), (builds, "LINUX_BINARIES: boolean = false;")):
    if line not in text: sys.exit(f"no longer in the registry's code: {line}")

G = "https://github.com/seandavi/bioc-package-builder"; I = "https://github.com/seandavi/bioc-infrastructure"
ADR = "https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0021-builders-push-finished-builds-the-registry-only-listens.md"
def c(s): return f"<code>{s}</code>"

body = f"""
<header><h1>How Bioconductor packages are built and delivered</h1>
<p class="lead">A scheduler notices a commit and starts a build on GitHub Actions. The finished build is pushed to the registry, which checks who sent it and stores it. Publishing it to users is a separate decision, and for these builds that step is switched off.</p>
<p><b>Status:</b> on trial. Builds run and are stored, and none is published to users. The current numbers are on the <a href="https://bioc-scheduler.seandavi.workers.dev">live dashboard</a> and in the <a href="https://registry.bioconductor.org/status">registry's status</a>.</p>
<p class="when">Checked against the code on {CHECKED}.</p></header>

<section id="architecture"><h2>Architecture</h2>
<p>There are two systems, and one thing crosses between them: a finished build. The build system answers “what should be built?”. The registry answers “what may users install?”. The registry does not know there is a scheduler, and the scheduler never asks the registry what to build. If one is down, the other keeps working.</p>
{arch}
{table("The parts and where they live.", ["Part", "What it is", "Where"], [
 ["Scheduler", "A Cloudflare Worker with one Durable Object. An alarm wakes it; a 15-minute cron only makes sure the alarm is set.", f'<a href="{G}/tree/main/scheduler">bioc-package-builder/scheduler</a>, <a href="https://bioc-scheduler.seandavi.workers.dev">live dashboard</a>'],
 ["Builder", "A GitHub Actions workflow, using copies of r-universe's build actions.", f'<a href="{G}/blob/main/.github/workflows/build-package.yml">build-package.yml</a>'],
 ["Registry", "A Cloudflare Worker with Postgres for records and R2 for files.", f'<a href="{I}/tree/main/packages/registry-next">bioc-infrastructure/packages/registry-next</a>'],
])}
</section>

<section id="triggers"><h2>What starts a build</h2>
{table("The four triggers.", ["Trigger", "How often", "What it does"], [
 ["<b>Feed</b>", "Every 5 minutes", "Reads bioconductor.org's two commit feeds, for speed. An entry is only a hint: the scheduler asks git for the branch head before it acts."],
 ["<b>Sweep</b>", "Every 4 hours", "Reads the branch heads of every watched package from git.bioconductor.org, and finds what the feed missed."],
 ["<b>Epoch bump</b>", "By hand", f"{c('POST /admin/epoch')}. For a new R version or image: every package of that branch is wanted again. In live mode you must confirm the number of builds."],
 ["<b>Manual build</b>", "By hand", f"{c('POST /admin/build')}. Builds a package's current head, whatever was tried before."],
])}
{trig}
<p>Just before a build is sent, the scheduler asks git for the head again. If the branch has moved, it builds the newer commit. <b>Nothing is retried automatically</b>: a failed build waits for a new commit, an epoch bump or a person.</p>
<p>There is also a way around the scheduler. Anyone with write access to the builder repository can run {c('gh workflow run build-package.yml')} with any https git URL. Such a run on {c('main')} is pushed to the registry too, but the scheduler does not follow it. If the source is not the package's own repository on git.bioconductor.org, the registry will never publish it.</p>
{states}
</section>

<section id="entering"><h2>How a package enters the system</h2>
<p>There are four levels. Each has its own list, and each needs its own change.</p>
<ol class="levels">
<li><h3>Watched</h3><p>Automatic. The package is in Bioconductor's software manifest ({c('software.txt')} in bioc/manifest) for devel or the current release. The list is read at the start of each sweep. The first time a package is seen, only its position is recorded; nothing is built.</p></li>
<li><h3>Built</h3><p>Add its name to <a href="{G}/blob/main/scheduler/build-list.json">{c('scheduler/build-list.json')}</a> and deploy the scheduler. The list has a limit, and with more names than that nothing at all is dispatched. A package that is added is built from its <em>next</em> commit on. To build it now, use {c('/admin/build')}.</p><p class="n">The trial takes packages that no other Bioconductor package depends on.</p></li>
<li><h3>Assigned</h3><p>Add a line to {c('ASSIGNMENTS')} in the registry's {c('src/record.ts')}, by pull request. It names the package, the Bioconductor version and the builder. From then on r-universe's builds of that package are recorded but no longer published.</p><p class="n">None yet.</p></li>
<li><h3>Published</h3><p>The builder must also be trusted: {c('trust: "publish"')} in {c('BUILDERS')}, where it is {c('"report"')} today. Then a build that passes every rule is published, if its version is newer than the one users have now.</p><p class="n">None yet.</p></li>
</ol>
<p>Taking a name off the build list drops what is queued for it. Taking an assignment away gives the package back to r-universe.</p>
</section>

<section id="run"><h2>Inside a build</h2>
{table("The jobs of one run.", ["Job", "What it does", "Runs package code?"], [
 [c("resolve"), "Turns the branch or commit into an exact commit. Fixes the package name, version, R version and images.", "No"],
 [c("build / source"), "Builds the source package, with vignettes.", "Yes"],
 [c("build / linux, windows, macos"), "Builds and checks a binary on each platform. No macOS for devel.", "Yes"],
 [c("build / bioc-checks"), "Runs BiocCheck. Advisory: its failure does not fail the build.", "Yes"],
 [c("docker / …"), "Builds Linux binaries in the bioconductor_docker image, x86_64 and arm64.", "Yes"],
 [c("summary"), "Collects the files, checks each one and writes the build record.", "No"],
 [c("push"), "Sends the record and the files to the registry. Failed builds are sent too.", "No"],
])}
<p>The last column matters for security. A package's code is assumed to control everything in the jobs that run it. So the facts about a build are fixed before that code runs, and the job that can speak to the registry never runs it.</p>
</section>

<section id="auth"><h2>Authentication with the registry</h2>
<p>The builder stores no registry password. GitHub vouches for it: the {c('push')} job asks GitHub for a signed token (OIDC) that says which repository, workflow and run it belongs to. The registry checks the signature and then the contents.</p>
{push}
{table("What the registry checks in the token. All must hold.", ["Checked", "Must be", "What it stops"], [
 ["Signature", "RS256, by a key GitHub publishes", "Forged tokens"],
 [f"{c('iss')}, {c('aud')}", "GitHub Actions; <code>https://registry.bioconductor.org</code>", "Tokens made for another service"],
 [f"{c('exp')}, {c('nbf')}, {c('iat')}", "In date, with a minute's allowance", "Old tokens used again"],
 [f"{c('repository')}, {c('repository_id')}", "On the allowlist, by name <em>and</em> number", "A deleted repository made again under the same name"],
 [c("workflow_ref"), f"{c('build-package.yml')} on {c('main')}", "Other workflows and branches"],
 [c("event_name"), c("workflow_dispatch"), "Runs started some other way"],
 [c("environment"), f"{c('registry-push')}, which GitHub limits to {c('main')}", "Other jobs of the same run"],
 [f"{c('run_id')}, {c('run_attempt')}", "The same as in the record", "One run pushing another run's build"],
])}
<p>A bad token gets 401. A good token from the wrong place gets 403. A different record for a run that is already recorded gets 409. A record may name 64 files at most, each up to 100 MB.</p>
<h3>The other credentials</h3>
{table("Every other call between the parts.", ["From → to", "How it is authenticated", "If it is missing"], [
 ["Scheduler → GitHub", f"{c('GITHUB_DISPATCH_TOKEN')}: a fine-grained token for the builder repository only, with Actions read and write", "Live mode is refused"],
 ["GitHub → scheduler", f"Webhooks signed with {c('GITHUB_WEBHOOK_SECRET')} (HMAC SHA-256)", "Webhooks get 503; the scheduler can still ask GitHub about runs"],
 ["Maintainer → scheduler", f"{c('Authorization: Bearer')} with {c('ADMIN_KEY')}", "Admin routes get 503"],
 ["Scheduler → registry", f"None: {c('GET /v1/builds/{id}')} is public, and only reads the receipt", ""],
 ["Anyone → dashboard", "None: public and read-only, with rate limits", ""],
])}
</section>

<section id="publishing"><h2>From stored to published</h2>
<p>A receipt means <em>stored</em>. Every 15 minutes the registry looks at stored builds that could be published. Today it looks at none, because nothing is assigned. When it does, a build must pass these checks, in this order:</p>
<ol class="rules">
<li><b>Builder and source.</b> The builder is trusted, and the source is the package's repository on git.bioconductor.org.</li>
<li><b>Branch and assignment.</b> The branch is devel or a current release, and the package is assigned to this builder.</li>
<li><b>A complete first attempt.</b> No re-run, nothing skipped, and a result from every job that must exist.</li>
<li><b>Still current.</b> The commit is the branch head right now, and no newer build of it exists.</li>
<li><b>The gate.</b> The same rules as for r-universe: checks passed, and the version is newer than the published one.</li>
<li><b>The files.</b> The registry opens the source tarball and each binary to see that they are what the record says. A bad binary is left out; a bad source rejects the build.</li>
<li><b>Dependencies.</b> They must be available too. If not, the build waits.</li>
</ol>
<p>Even then, most users would not see the change yet: bioconductor.org takes only some Linux binaries from this registry (<a href="{I}/tree/main/packages/registry-next#readme">its README</a> says which).</p>
<p>Linux binaries have a third switch, {c('LINUX_BINARIES')}, also off. The reasons for any build are public at {c('/v1/builds/{id}')}: for example, <a href="https://registry.bioconductor.org/v1/builds/51141652844-1">a build of lefser</a>.</p>
<p class="limit"><b>What this does not prove.</b> A check result is the package job's own claim, as it is on r-universe. A package can misreport itself. The design aims to make sure it cannot affect another package.</p>
</section>

<section id="failures"><h2>When something goes wrong</h2>
{table("Failures, and who has to act.", ["What happens", "What the system does", "Who acts"], [
 ["The package fails to build or check", f"Marked {c('failed')}. The record is still sent to the registry.", "The package's maintainer, with a new commit"],
 ["A runner is lost or cancelled", f"Marked {c('infrastructure')}. Not repeated.", f"A maintainer: {c('/admin/build')}"],
 ["GitHub does not answer a dispatch", f"After 10 minutes, {c('review')}. It keeps its slot, so a few of these stop all building.", f"A maintainer: {c('/admin/resolve')}, soon"],
 ["The push gets no receipt", f"The run fails, and the dashboard shows {c('undelivered')} after 30 minutes.", f"A maintainer: re-run the {c('summary')} job, not {c('push')}. The registry will not publish a re-run, so for that start a new build."],
 ["bioconductor.org announces a new release", "The dashboard says so. Nothing changes by itself.", f"A maintainer: {c('/admin/versions')}, and add the branch to {c('scripts/resolve.py')}"],
 ["Everything has to stop", f"{c('mode: dry-run')} stops all dispatching. {c('paused: true')} still lets manual builds through. Runs already started go on.", f"A maintainer: {c('/admin/settings')}"],
])}
</section>

<section id="schema"><h2>Database schema</h2>
<p>There are two databases, and nothing is shared between them. The run id is the only link: {c('attempts.run_id')} in the scheduler is {c('build_runs.run_id')} in the registry.</p>
<h3>Scheduler: SQLite in the Durable Object</h3>
{er1}
<p>Times are in milliseconds since 1970. History is kept for a year, up to 50,000 decisions, 50,000 commits and 5,000 builds. {c('build_keys')} is never pruned. A database converted from the first version also has three unused columns in {c('attempts')}: {c('claim')}, {c('retry_of')} and {c('settled')}.</p>
{cards(SCHED)}
<details><summary>SQL of the scheduler's tables</summary><pre>{esc(ddl1)}</pre></details>
<h3>Registry: Postgres</h3>
{er2}
<p>These are the eight tables a pushed build can touch. A push writes only {c('build_runs')}, {c('build_files')} and {c('cas_objects')}. The other tables of the registry, such as those for r-universe observations, logs and the archive, are in <a href="{I}/blob/main/packages/registry-next/src/migrations.ts">migrations.ts</a>.</p>
{cards(REG)}
<details><summary>SQL of the migrations that made these tables</summary><pre>{esc(ddl2)}</pre></details>
</section>

<section id="sources"><h2>Sources</h2>
<ul><li><a href="{ADR}">ADR 0021</a>, the design (still a draft, in use), and <a href="{I}/issues/357">issue 357</a>, its discussion</li>
<li><a href="{G}/blob/main/scheduler/README.md">The scheduler's README</a>: all settings and admin routes</li>
<li><a href="{G}#readme">The builder's README</a>: jobs, versions and trust</li>
<li><a href="{I}/tree/main/packages/registry-next#pushing-a-build">The registry's README</a>: pushing and publishing</li>
<li>Live data: <a href="https://bioc-scheduler.seandavi.workers.dev/api/state">scheduler state</a>, <a href="https://bioc-scheduler.seandavi.workers.dev/api/decisions">decisions</a>, <a href="https://registry.bioconductor.org/status">registry status</a></li></ul>
</section>
"""
NAV = [("architecture", "Architecture"), ("triggers", "Triggers"), ("entering", "Entering"), ("run", "Inside a build"), ("auth", "Authentication"), ("publishing", "Publishing"), ("failures", "Failures"), ("schema", "Schema"), ("sources", "Sources")]
CSS = """
:root{color-scheme:light dark;--ground:#f5f8f8;--raised:#fff;--ink:#14262d;--soft:#4d626a;--line:#d3dee0;--accent:#0b6375;--bld:#dff0e4;--bldl:#24733f;--reg:#ece5f7;--regl:#6a4a9c;--ext:#faecd2;--extl:#8a5200;--bad:#fbe1dd;--badl:#b1271b}
@media(prefers-color-scheme:dark){:root{--ground:#0f191d;--raised:#16242a;--ink:#e0eaec;--soft:#9db1b7;--line:#293b42;--accent:#6cc5d6;--bld:#173625;--bldl:#74c98d;--reg:#2b2240;--regl:#c0a4ee;--ext:#3a2b12;--extl:#e8b15a;--bad:#431f1b;--badl:#ff8f82}}
*{box-sizing:border-box}html{scroll-padding-top:3.5rem}
body{margin:0;background:var(--ground);color:var(--ink);font:1.0625rem/1.55 Seravek,"Gill Sans Nova",Ubuntu,Calibri,"DejaVu Sans",system-ui,sans-serif}
nav{position:sticky;top:0;z-index:1;background:var(--ground);border-bottom:1px solid var(--line);overflow-x:auto}
nav div{display:flex;gap:1.25rem;max-width:66rem;margin:auto;padding:.6rem 1.25rem;white-space:nowrap;font-size:.95rem}
nav a{text-decoration:none}nav a:hover{text-decoration:underline}
main{max-width:66rem;margin:auto;padding:0 1.25rem 4rem}
p,ul,.rules{max-width:44rem}h1{font-size:clamp(1.8rem,4.5vw,2.6rem);line-height:1.12;letter-spacing:-.015em;max-width:20ch;margin:2.5rem 0 1rem;text-wrap:balance}
h2{font-size:1.6rem;line-height:1.2;margin:3.5rem 0 .75rem}h3{font-size:1.15rem;margin:2rem 0 .5rem}h4{margin:0;font-size:1.05rem}
.lead{font-size:1.2rem}.when,small{color:var(--soft)}.when{font-size:.95rem}
a{color:var(--accent);text-underline-offset:.18em}:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
code{font:0.88em ui-monospace,"JetBrains Mono",Menlo,Consolas,monospace;overflow-wrap:anywhere}
.scroll{overflow-x:auto}figure{margin:1.75rem 0}figure svg{display:block;width:100%;min-width:760px;background:var(--raised);border:1px solid var(--line);border-radius:6px}
figcaption,caption{color:var(--soft);font-size:.95rem;text-align:left}figcaption{margin-top:.5rem;max-width:50rem}caption{padding-bottom:.4rem}
table{border-collapse:collapse;width:100%;min-width:34rem;margin:1.25rem 0}th,td{text-align:left;vertical-align:top;padding:.5rem .9rem .5rem 0;border-bottom:1px solid var(--line)}th{color:var(--soft);font-weight:600}td code{overflow-wrap:normal}
.levels{padding:0;list-style:none;counter-reset:l;max-width:50rem}.levels li{counter-increment:l;position:relative;padding:0 0 1.25rem 3rem}.levels li::before{content:counter(l);position:absolute;left:0;top:0;width:2rem;height:2rem;border-radius:50%;display:grid;place-items:center;background:var(--bld);color:var(--bldl);font-weight:600}
.levels li:nth-child(n+3)::before{background:var(--reg);color:var(--regl)}.levels li:not(:last-child)::after{content:"";position:absolute;left:1rem;top:2.3rem;bottom:.3rem;border-left:1px solid var(--line)}.levels h3{margin:.15rem 0}.levels p{margin:.25rem 0}.n{color:var(--soft)}
.rules li{margin:.4rem 0}.limit{background:var(--ext);padding:.8rem 1rem;border-radius:6px}
.cards{columns:22rem 2;column-gap:1.25rem;margin:1.25rem 0}.card{break-inside:avoid;background:var(--raised);border:1px solid var(--line);border-radius:6px;padding:.9rem 1rem;margin-bottom:1.25rem}.card>p{margin:.2rem 0 .6rem;color:var(--soft)}.card dl{margin:0}.card dl div{border-top:1px solid var(--line);padding:.35rem 0}.card dd{margin:0;font-size:.95rem}
details{margin:1rem 0}summary{cursor:pointer;color:var(--accent)}pre{overflow:auto;max-height:32rem;background:var(--raised);border:1px solid var(--line);border-radius:6px;padding:1rem;font:.82rem/1.5 ui-monospace,Menlo,Consolas,monospace}
svg text{fill:var(--ink);font-family:inherit}svg .t{font-size:15px;font-weight:600;text-anchor:middle}svg .s{font-size:13px;text-anchor:middle}svg .l{font-size:12.5px;fill:var(--soft)}svg .gt{font-size:14px;fill:var(--soft);font-weight:600}
svg .halo{paint-order:stroke;stroke:var(--raised);stroke-width:5px}
.b{fill:var(--raised);stroke:var(--soft)}.b.bld{fill:var(--bld);stroke:var(--bldl)}.b.reg{fill:var(--reg);stroke:var(--regl)}.b.ext{fill:var(--ext);stroke:var(--extl)}.b.bad{fill:var(--bad);stroke:var(--badl)}
.g{fill:none;stroke:var(--line);stroke-width:1.5}.a{fill:none;stroke:var(--soft);stroke-width:1.5}.a.thin{stroke-width:1}.a.off{stroke:var(--badl);stroke-dasharray:5 4}.life{stroke:var(--line);stroke-width:1.5}.r{fill:none;stroke:var(--soft);stroke-width:1.5}.r.soft{stroke-dasharray:5 4}
#tip path{fill:var(--soft)}#off path{fill:var(--badl)}
@media print{nav{display:none}figure,.card{break-inside:avoid}}
"""
DEFS = '<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>' + "".join(f'<marker id="{i}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M0 0L8 4L0 8z"/></marker>' for i in ("tip", "off")) + "</defs></svg>"
page = (f'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>How Bioconductor packages are built and delivered</title><style>{CSS}</style></head><body>{DEFS}<nav aria-label="Sections"><div><a href="../index.html">← All docs</a>'
  + "".join(f'<a href="#{i}">{t}</a>' for i, t in NAV) + f"</div></nav><main>{body}</main></body></html>\n")

def standalone(palette):
    """Figure 1 as a file of its own, its colors written out."""
    colors = dict(re.findall(r"--(\w+):(#\w+)", palette))
    rules = "".join(l + "\n" for l in CSS.splitlines() if re.match(r"svg |\.b\{|\.g\{|#tip", l))
    css = re.sub(r"var\(--(\w+)\)", lambda m: colors[m[1]], rules).replace("svg ", "").replace("font-family:inherit", "font-family:system-ui,Ubuntu,sans-serif")
    w, h, alt, _, *parts = ARCH
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" role="img" aria-label="{esc(alt)}"><style>{css}</style>'
            + re.search("<defs>.*</defs>", DEFS)[0] + f'<rect width="{w}" height="{h}" rx="6" fill="{colors["raised"]}"/>' + "".join(parts) + "</svg>\n")
light, dark = re.findall(r":root\{(.*?)\}", CSS)
files = {"index.html": page, "architecture-light.svg": standalone(light), "architecture-dark.svg": standalone(dark)}
if sys.argv[1:] == ["--check"]:
    old = [n for n, text in files.items() if not (HERE / n).exists() or (HERE / n).read_text() != text]
    sys.exit(f"out of date, run make.py: {', '.join(old)}" if old else 0)
for n, text in files.items(): (HERE / n).write_text(text)
