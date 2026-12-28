"""Sends rendered documents to registry-next (#353).

    MAINT_KEY=... python3 scripts/render-docs-report.py directory

The directory is what scripts/render-docs-pending.py wrote, in a job that ran code of the packages. So it is untrusted: this
runs in a separate job, with the maintenance key, and runs no package code. It looks only for the source packages that
GET /api/v1/rendered/pending, asked here, lists, and in each only for render.json and the three documents, by name: a
regular file, no link, of at most LIMITS bytes. A document has to be what its name says (malformed() of render-docs.py), and of
citation.html only what sanitized() writes is sent. One that is not is reported as failed, with the reason. What the other job
tried and has no answer for is reported as missed, so that the next run begins with others.

Environment: MAINT_KEY; REGISTRY_ORIGIN and BIOC_VERSION as for render-docs-pending.py. Standard library only.
"""
import collections
import html
import html.parser
import http.client
import importlib.util
import json
import os
import pathlib
import re
import stat
import sys
import urllib.parse

from registry_request import request

spec = importlib.util.spec_from_file_location("render_docs", pathlib.Path(__file__).with_name("render-docs.py"))
render = importlib.util.module_from_spec(spec)
spec.loader.exec_module(render)

LIMITS = {**render.MAX_BYTES, "render.json": 1 << 20}
REASON = 2000        # characters, as the registry keeps them
MAX_UNCONFIRMED = 5  # then the registry is down: what is left stays pending
UA = {"user-agent": "bioc-registry-next render-docs-report"}


class Citation(html.parser.HTMLParser):
    """Writes HTML anew from what it reads: these tags, always closed, without attributes but an http(s) href, and text,
    always escaped. So whatever the input is, and however another parser would read it, the output holds nothing else.
    The tags are those that the package page keeps of a citation, which is R's own markup."""
    MAX_DEPTH = 32  # a tag deeper than that is left out, so that neither this nor who reads the output has a deep tree to walk
    KEEP = {"p", "em", "strong", "b", "i", "a", "br", "code", "sup", "sub"}
    HREF = re.compile(r"https?://[^\s\x00-\x1f\x7f]+", re.I)

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.open, self.text = [], [], False

    def handle_starttag(self, tag, attrs):
        if tag not in self.KEEP:
            return
        if tag in ("p", "a"):  # which do not nest
            self.handle_endtag(tag)
        if len(self.open) >= self.MAX_DEPTH:
            return
        href = next((v for k, v in attrs if k == "href"), None) if tag == "a" else None
        self.out.append(f'<a href="{html.escape(href)}">' if href and self.HREF.fullmatch(href) else f"<{tag}>")
        if tag != "br":
            self.open.append(tag)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)  # HTML has no <p/>: it is <p>

    def handle_endtag(self, tag):
        while tag in self.open:
            self.out.append(f"</{self.open[-1]}>")
            if self.open.pop() == tag:
                break

    def handle_data(self, data):
        if self.cdata_elem in ("script", "style"):
            return
        data = re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", "", data)
        self.text = self.text or bool(data.strip())
        self.out.append(html.escape(data, quote=False))


def sanitized(text):
    """The citation as it may be shown on our own pages, or None when no text is left."""
    parser = Citation()
    parser.feed(text)
    parser.close()
    for tag in reversed(parser.open):
        parser.out.append(f"</{tag}>")
    return "".join(parser.out) if parser.text else None


def read(root, sha256, name):
    """A file's bytes, or None when they are too many. OSError when it is not there or not a regular file in a directory."""
    directory = os.open(pathlib.Path(root, sha256), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    finally:
        os.close(directory)
    with open(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(f"{name} is not a file")
        content = f.read(LIMITS[name] + 1)
    return content if len(content) <= LIMITS[name] else None


def reason(log):
    # Lone surrogates and NUL would not survive the trip into Postgres text.
    why = log.replace("\0", "")[-REASON:].encode("utf-8", "replace")
    return why if why.strip() else b"no reason was given"


def result(root, sha256, doc, said):
    """(status, body) to send for one document, `said` being render.json's entry. ValueError or OSError: there is no answer."""
    if not isinstance(said, dict):
        raise ValueError("not an entry")
    if said.get("missed") is True and isinstance(said.get("log"), str):
        return "missed", reason(said["log"])
    if doc == "NEWS" and said.get("none") is True:
        return "none", b""
    if said.get("ok") is False and isinstance(said.get("log"), str):
        return "failed", reason(said["log"])
    if said.get("ok") is not True:
        raise ValueError("not an entry")
    content = read(root, sha256, doc)
    if content is None:
        return "failed", f"the document is over {LIMITS[doc]} bytes".encode()
    if why := render.malformed(doc, content):
        return "failed", why.encode()
    if doc == "citation.html":
        try:
            content = (sanitized(content.decode()) or "").encode()
        except Exception as e:  # html.parser has raised more than its documentation says, and one citation must not end the run
            return "failed", f"the citation cannot be read as HTML: {type(e).__name__}".encode()
        if not content:
            return "failed", b"the citation has no text"
    return "ok", content


def results(root, pending):
    """(sha256, doc, status, body) of all there is to send for the source packages in `pending`."""
    for sha256 in pending:
        try:
            report = json.loads(read(root, sha256, "render.json") or b"")
        except FileNotFoundError:
            continue  # not tried: it stays pending
        except (OSError, ValueError, RecursionError):
            report = None
        for doc in render.DOCS:
            try:
                yield sha256, doc, *result(root, sha256, doc, report.get(doc) if isinstance(report, dict) else None)
            except (OSError, ValueError):
                yield sha256, doc, "missed", b"the job that renders left no answer that can be read"


def main(root):
    origin = os.environ.get("REGISTRY_ORIGIN", "https://bioc-registry-next.seandavi.workers.dev").rstrip("/")
    key = os.environ["MAINT_KEY"]
    # The most there can be, for what was published since the other job asked can come before what it rendered.
    q = {"limit": 500}
    if os.environ.get("BIOC_VERSION"):
        q["bioc_version"] = os.environ["BIOC_VERSION"]
    listed = request(f"{origin}/api/v1/rendered/pending?{urllib.parse.urlencode(q)}", UA)
    renderer, pending = int(listed["renderer"]), [s["sha256"] for s in listed["sources"]]
    if not all(re.fullmatch("[0-9a-f]{64}", s) for s in pending):
        sys.exit("the list of pending packages is not one")
    # Counts only: the files' text is untrusted and could carry workflow commands.
    counts = collections.Counter()
    for sha256, doc, status, body in results(root, pending):
        try:
            # Sent whole again on an error: it records the same.
            request(f"{origin}/admin/rendered/{sha256}/{doc}?renderer={renderer}&status={status}",
                    {**UA, "content-type": "application/octet-stream", "x-maint-key": key}, body, timeout=300)
        except (OSError, http.client.HTTPException, ValueError) as e:
            print(f"::error::{sha256} {doc} not confirmed: {type(e).__name__} {getattr(e, 'code', '')}", flush=True)
            status = "not confirmed"
        counts[doc, status] += 1
        if sum(n for (_, s), n in counts.items() if s == "not confirmed") >= MAX_UNCONFIRMED:
            break
    for (doc, status), n in sorted(counts.items()):
        print(f"{doc}: {n} {status}")
    if any(status == "not confirmed" for _, status in counts):
        sys.exit("not all was confirmed; what was not recorded is still pending")


if __name__ == "__main__":
    main(*sys.argv[1:])
