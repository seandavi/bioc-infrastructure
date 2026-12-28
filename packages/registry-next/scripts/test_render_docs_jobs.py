"""render-docs-pending.py and render-docs-report.py: python3 -m unittest discover -s scripts"""
import contextlib
import importlib.util
import io
import json
import os
import pathlib
import tempfile
import time
import types
import unittest
from unittest import mock


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), pathlib.Path(__file__).with_name(f"{name}.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pending, report = load("render-docs-pending"), load("render-docs-report")
A, B, C, D = "a" * 64, "b" * 64, "c" * 64, "d" * 64
PDF = b"%PDF-1.7\n%%EOF\n"


class Sanitized(unittest.TestCase):
    def test_what_r_writes_is_kept(self):
        r = ('<p>Ritchie ME (2015).\n&ldquo;limma &amp; more.&rdquo;\n<em>Nucleic Acids Research</em>, <b>43</b>(7), e47.\n'
             '<a href="https://doi.org/10.1093/nar/gkv007?a=1&amp;b=2">doi:10.1093/nar/gkv007</a>. \n</p>\n')
        self.assertEqual(report.sanitized(r), r.replace("&ldquo;", "“").replace("&rdquo;", "”"))

    def test_what_could_run_or_look_like_the_site_is_not(self):
        for given, kept in [
            ("<p>a<script>alert(1)</script>b</p>", "<p>ab</p>"),
            ("a<script>alert(1)", "a"),
            ("a<style>p{}</style>", "a"),
            ("<img src=x onerror=alert(1)>a", "a"),
            ("<svg><script>alert(1)</script><a xlink:href='javascript:x'>a</a></svg>", "<a>a</a>"),
            ("<p onclick=x style='position:fixed' class=y id=z>a</p>", "<p>a</p>"),
            ("<a href='javascript:alert(1)'>a</a>", "<a>a</a>"),
            ("<a href=' https://x.org'>a</a>", "<a>a</a>"),
            ("<a href='java&#10;script:x'>a</a>", "<a>a</a>"),
            ("<a href='//x.org'>a</a><a href='data:text/html,x'>b</a>", "<a>a</a><a>b</a>"),
            ("<a href='https://x.org/\"onmouseover=\"x'>a</a>", '<a href="https://x.org/&quot;onmouseover=&quot;x">a</a>'),
            ("&lt;script&gt;alert(1)&lt;/script&gt;", "&lt;script&gt;alert(1)&lt;/script&gt;"),
            ("<iframe srcdoc='<script>x</script>'></iframe>a", "a"),
            ("<form action=x><input><button>a</button></form>", "a"),
            ("<math><mtext><table><mglyph><style><!--</style><img title='--&gt;&lt;img src=1 onerror=alert(1)&gt;'>a", "a"),
            ("<!--<script>x</script>-->a<!-- x", "a"),
            ("<base href=//x><meta http-equiv=refresh content=0><link rel=stylesheet href=x>a", "a"),
            ("a\x00\x08<scr\x00ipt>", "a"),
            ("<p>a<p>b<em>c</p>d", "<p>a</p><p>b<em>c</em></p>d"),
            ("</div></p>a<br/><b>", "a<br><b></b>"),
        ]:
            with self.subTest(given=given):
                self.assertEqual(report.sanitized(given), kept)
        self.assertIsNone(report.sanitized("<script>x</script><p> </p>"))

    def test_the_output_holds_the_allowed_tags_only_however_the_input_is_cut(self):
        nasty = "<p title='><script>'>x</p><![CDATA[<script>]]><?x <script>?><a href=\"https://a.b/<script>\">y</a><xmp><script></xmp><textarea></textarea><plaintext><b"
        for i in range(len(nasty)):
            for text in (nasty[i:], nasty[:i]):
                rest = report.re.sub(r'</?(p|em|strong|b|i|a|br|code|sup|sub)>|<a href="https?://[^"<>\s]+">', "", report.sanitized(text) or "")
                self.assertNotRegex(rest, "[<>]")

    def test_tags_nest_so_deep_only_and_what_does_not_match_costs_little(self):
        self.assertEqual(report.sanitized("<b>" * 100 + "x"), "<b>" * 32 + "x" + "</b>" * 32)
        start = time.monotonic()  # over a minute when every end tag was looked for among all open ones
        report.sanitized("<b>" * 100_000 + "x" + "</i>" * 100_000)
        self.assertLess(time.monotonic() - start, 10)


class Results(unittest.TestCase):
    def setUp(self):
        self.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))

    def put(self, sha256, said, **files):
        (self.root / sha256).mkdir()
        (self.root / sha256 / "render.json").write_text(said if isinstance(said, str) else json.dumps(said))
        for name, content in files.items():
            (self.root / sha256 / {"manual": "manual.pdf", "citation": "citation.html"}.get(name, name)).write_bytes(content)

    NO_ANSWER = ("missed", b"the job that renders left no answer that can be read")

    def results(self, *shas):
        return {(s, d): (status, body) for s, d, status, body in report.results(self.root, shas)}

    def test_what_each_document_came_to(self):
        ok = {"ok": True, "seconds": 1, "log": ""}
        self.put(A, {"manual.pdf": ok, "citation.html": ok, "NEWS": {"ok": False, "none": True}}, manual=PDF, citation=b"<p onclick=x>c</p>")
        self.put(B, {"manual.pdf": {"ok": False, "log": "x" * 3000 + "\0end\ud800"}, "citation.html": ok, "NEWS": ok},
                 citation=b"<script>x</script>", NEWS=b"n\0")
        self.put(C, {"manual.pdf": ok, "citation.html": ok, "NEWS": ok}, manual=PDF, citation=b"c", NEWS=b"n")
        self.assertEqual(self.results(A, B), {  # C is not asked for
            (A, "manual.pdf"): ("ok", PDF), (A, "citation.html"): ("ok", b"<p>c</p>"), (A, "NEWS"): ("none", b""),
            (B, "manual.pdf"): ("failed", b"x" * 1996 + b"end?"), (B, "citation.html"): ("failed", b"the citation has no text"),
            (B, "NEWS"): ("failed", b"the document has a NUL in it"),
        })

    def test_files_that_are_not_what_they_should_be(self):
        ok = {"ok": True}
        with mock.patch.dict(report.LIMITS, {"manual.pdf": 20}):
            self.put(A, {"manual.pdf": ok, "citation.html": ok, "NEWS": ok}, manual=b"%PDF-" + b"x" * 20 + b"%%EOF")
            (self.root / "secret").write_bytes(b"secret")
            (self.root / A / "citation.html").symlink_to(self.root / "secret")
            os.mkfifo(self.root / A / "NEWS")
            self.assertEqual(self.results(A), {(A, "manual.pdf"): ("failed", b"the document is over 20 bytes"),
                                               (A, "citation.html"): self.NO_ANSWER, (A, "NEWS"): self.NO_ANSWER})
        self.put(B, {"manual.pdf": ok, "citation.html": ok, "NEWS": ok}, manual=b"<html>", citation=b"\xff")
        self.assertEqual({k[1]: v for k, v in self.results(B).items()}, {"manual.pdf": ("failed", b"the document is not a whole PDF"),
                         "citation.html": ("failed", b"the document is not UTF-8"), "NEWS": self.NO_ANSWER})
        (self.root / C).symlink_to(self.root / B)
        self.assertEqual(set(self.results(C).values()), {self.NO_ANSWER}, "a directory that is a link")

    def test_a_report_that_is_none(self):
        for i, said in enumerate(["", "[", "[" * 100_000, "[]", "null", '{"manual.pdf": 1}', '{"manual.pdf": {"ok": 1}, "citation.html": {"none": true}}']):
            sha = f"{i}" * 64
            self.put(sha, said, manual=PDF)
            self.assertEqual(list(self.results(sha).values()), [self.NO_ANSWER] * 3, said[:20])
        self.assertEqual(self.results("9" * 64), {}, "the run did not get to it")

    def test_a_citation_that_breaks_the_parser_fails_alone(self):
        ok = {"ok": True}
        for s in (A, B):
            self.put(s, {"manual.pdf": ok, "citation.html": ok, "NEWS": ok}, manual=PDF, citation=b"<![x", NEWS=b"n")
        with mock.patch.object(report.Citation, "feed", side_effect=AssertionError("unknown declaration")):
            got = self.results(A, B)
        self.assertEqual([got[s, "citation.html"] for s in (A, B)], [("failed", b"the citation cannot be read as HTML: AssertionError")] * 2)
        self.assertEqual([got[s, "NEWS"] for s in (A, B)], [("ok", b"n")] * 2)

    def test_a_source_that_was_missed_is_reported_so(self):
        self.put(A, dict.fromkeys(report.render.DOCS, {"ok": False, "missed": True, "log": "OSError: 404"}))
        self.assertEqual(set(self.results(A).values()), {("missed", b"OSError: 404")})

    def test_main_sends_each_and_goes_on_after_one_that_fails(self):
        ok = {"ok": True}
        for s in (A, B):
            self.put(s, {"manual.pdf": ok, "citation.html": {"ok": False, "log": "::warning::no"}, "NEWS": {"ok": False, "none": True}}, manual=PDF)
        sent = []

        def request(url, headers, body=None, timeout=0):
            if body is None:
                self.assertNotIn("x-maint-key", headers)
                return {"renderer": 7, "sources": [{"sha256": A}, {"sha256": B}, {"sha256": C}]}
            sent.append((url.split("/admin/rendered/")[1], headers["x-maint-key"], body))
            if len(sent) == 1:
                raise ConnectionError("no")

        said = io.StringIO()
        with mock.patch.object(report, "request", request), mock.patch.dict(os.environ, MAINT_KEY="k"), contextlib.redirect_stdout(said):
            with self.assertRaises(SystemExit):
                report.main(self.root)
        self.assertEqual(sent, [(f"{s}/{d}", "k", b) for s in (A, B) for d, b in [("manual.pdf?renderer=7&status=ok", PDF),
                         ("citation.html?renderer=7&status=failed", b"::warning::no"), ("NEWS?renderer=7&status=none", b"")]])
        self.assertNotIn("::warning", said.getvalue())


class Pending(unittest.TestCase):
    def test_each_pending_source_is_downloaded_and_rendered(self):
        root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        sources = [{"package": p, "version": "1", "sha256": s, "size_bytes": n, "path": f"/{p}"} for p, s, n in
                   [("good", A, 1), ("huge", B, 1 << 40), ("gone", C, 1), ("also", D, 1)]]
        dockers = []

        def get(url, to, sha256):
            if url.endswith("gone"):
                raise OSError("404")
            to.write_text(url)

        def rendered(tarball, out, docker):
            dockers.append(docker)
            self.assertIn(tarball.read_text(), ("https://r/good", "https://r/also"))
            out.mkdir()
            (out / "render.json").write_text("{}")

        with mock.patch.object(pending, "request", return_value={"sources": sources}) as asked, \
                mock.patch.object(pending.check.Downloads, "get", side_effect=get), \
                mock.patch.object(pending.render, "main", side_effect=rendered), contextlib.redirect_stdout(io.StringIO()), \
                mock.patch.object(pending.render.Docker, "remove_all"), \
                mock.patch.dict(os.environ, REGISTRY_ORIGIN="https://r", BIOC_VERSION="", LIMIT="3", RENDER_AGAIN=""):
            pending.main(root / "out")
        self.assertEqual(asked.call_args.args[0], "https://r/api/v1/rendered/pending?limit=3")
        self.assertEqual({p.name for p in root.iterdir()}, {"out"}, "no download is left")
        self.assertEqual({p.name for p in (root / "out").iterdir()}, {A, B, C, D})
        self.assertEqual((len(dockers), len(set(map(id, dockers)))), (2, 1), "one Docker for all")
        missed = json.loads((root / "out" / C / "render.json").read_text())
        self.assertEqual(missed, dict.fromkeys(pending.render.DOCS, {"ok": False, "missed": True, "log": "OSError: 404"}))
        said = json.loads((root / "out" / B / "render.json").read_text())
        self.assertEqual({d: r["ok"] for d, r in said.items()}, dict.fromkeys(pending.render.DOCS, False))
        self.assertIn("over 3 GB", said["manual.pdf"]["log"])

    def run_of(self, **docker):
        root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        (root / "out").mkdir()
        run = pending.Run(root / "out", root, types.SimpleNamespace(**{"stuck": None, **docker}), time.monotonic() + 60)
        run.downloads.get = mock.Mock(side_effect=lambda url, to, sha256: to.write_text("x"))
        return run

    def test_a_download_needs_room_beside_those_under_way(self):
        run, GB = self.run_of(), 2**30
        source = {"sha256": A, "size_bytes": 3 * GB}
        with mock.patch.object(pending.shutil, "disk_usage", return_value=types.SimpleNamespace(free=10 * GB)), \
                mock.patch.object(pending.render, "main") as rendered:
            with run.room(3 * GB):
                self.assertIn("missed: OSError: not enough room", run.one(source, "u"))
            run.downloads.get.assert_not_called()
            self.assertEqual(run.one(source, "u"), "rendered")
            rendered.assert_called_once()
        self.assertEqual(run.coming, 0)

    def test_nothing_starts_after_a_container_that_is_stuck_or_too_much_output(self):
        source = {"sha256": A, "size_bytes": 1}
        self.assertIn("not started: container x", self.run_of(stuck="x").one(source, "u"))
        run = self.run_of()

        def rendered(tarball, out, docker):
            out.mkdir()
            (out / "manual.pdf").write_bytes(b"x" * 11)

        with mock.patch.object(pending, "MAX_OUTPUT", 10), mock.patch.object(pending.render, "main", side_effect=rendered):
            self.assertEqual(run.one(source, "u"), "rendered")
            self.assertEqual(run.one({**source, "sha256": B}, "u"), "not started: 11 bytes rendered already")
        self.assertEqual([p.name for p in run.out.iterdir()], [A])


if __name__ == "__main__":
    unittest.main()
