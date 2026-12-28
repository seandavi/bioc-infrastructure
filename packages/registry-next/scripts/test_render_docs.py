"""render-docs.py: python3 -m unittest discover -s scripts

The test that renders a package runs only when RENDER_DOCS_IMAGE names an image built from render-docs.Dockerfile:

    RENDER_DOCS_IMAGE=bioc-render-docs python3 -m unittest discover -s scripts
"""
import importlib.util
import io
import json
import os
import pathlib
import tarfile
import tempfile
import time
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("render_docs", pathlib.Path(__file__).with_name("render-docs.py"))
render = importlib.util.module_from_spec(spec)
spec.loader.exec_module(render)


def tarball(files, modes={}):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        for name, content in files.items():
            m = tarfile.TarInfo(name)
            m.size = len(content)
            m.mode = modes.get(name, m.mode)
            if name.endswith("/"):
                m.type = tarfile.DIRTYPE
            tar.addfile(m, io.BytesIO(content))
    return out.getvalue()


class WhatAContainerSays(unittest.TestCase):
    PDF = b"%PDF-1.7\n\0\n%%EOF\n"

    def setUp(self):
        self.tmp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))

    def docker(self, script):
        """render.Docker with this shell script for `docker`."""
        (self.tmp / "docker").write_text(f"#!/bin/sh\necho $1 >>{self.tmp}/calls\n{script}\n")
        (self.tmp / "docker").chmod(0o755)
        self.enterContext(mock.patch.dict(os.environ, {"PATH": f"{self.tmp}:{os.environ['PATH']}"}))
        return render.Docker("image", self.tmp)

    def test_output_over_the_limit_is_an_error_at_once(self):
        endless = self.docker("case $1 in start) echo; echo $$ >%s/pid; exec cat /dev/zero;; esac" % self.tmp)
        start = time.monotonic()
        self.assertEqual(endless.run(["x"], seconds=30, keep=1 << 20), ("too large", b""))
        self.assertLess(time.monotonic() - start, 15)
        self.assertEqual((self.tmp / "calls").read_text().split(), ["create", "start", "rm", "ps"])
        self.assertFalse(pathlib.Path("/proc", (self.tmp / "pid").read_text().strip()).exists())

    def test_output_up_to_the_limit_is_whole(self):
        docker = self.docker("case $1 in start) echo; printf 12345; exit 3;; esac")
        self.assertEqual(docker.run(["x"], keep=5), (3, b"12345"))
        self.assertEqual(docker.run(["x"], keep=4), ("too large", b""))

    def test_without_an_exit_code_there_is_no_output(self):
        late = self.docker("case $1 in start) echo; echo said; exec sleep 60;; esac")
        self.assertEqual(late.run(["x"], seconds=1), ("timeout", b""))
        self.assertEqual(self.docker("case $1 in start) exit 1;; esac").run(["x"]), ("not started", b""))

    def test_a_document_is_ok_when_it_was_made_and_is_one(self):
        ok = {"ok": True, "seconds": 2, "log": "said"}
        self.assertEqual(render.result("manual.pdf", 0, b"said\0" + self.PDF, 2), (ok, self.PDF))
        self.assertEqual(render.result("citation.html", 0, "said\0é\n".encode(), 2), (ok, "é\n".encode()))
        for doc, code, output, log in [
            ("manual.pdf", 0, b"said\0", "said\nthe document is not a whole PDF"),
            ("manual.pdf", 0, b"said\0<html>%%EOF\n", "said\nthe document is not a whole PDF"),
            ("manual.pdf", 0, b"said\0" + self.PDF[:-4], "said\nthe document is not a whole PDF"),
            ("citation.html", 0, b"said\0", "said\nthe document is empty"),
            ("citation.html", 0, b"said\0<p>\0</p>", "said\nthe document has a NUL in it"),
            ("citation.html", 0, b"said\0<p>\xe9</p>", "said\nthe document is not UTF-8"),
            ("NEWS", 0, b"said\0\n \n", "said\nthe document is empty"),
            ("citation.html", 0, b"", "the output is incomplete"),
            ("NEWS", 0, b"half", "the output is incomplete"),
            ("NEWS", 1, b"said\0", "said\nfailed with exit code 1"),
            ("NEWS", 124, b"slow\0", "slow\ntimed out"),
            ("NEWS", "timeout", b"", "timed out"),
            ("NEWS", "too large", b"", f"the output is over {render.MAX_BYTES['NEWS']} bytes"),
            # Only NEWS may be absent, and then nothing comes with it.
            ("NEWS", render.NO_NEWS, b"", "failed with exit code 3"),
            ("NEWS", render.NO_NEWS, b"\0news", "failed with exit code 3"),
            ("manual.pdf", render.NO_NEWS, b"\0", "failed with exit code 3"),
        ]:
            with self.subTest(doc=doc, code=code, output=output):
                self.assertEqual(render.result(doc, code, output, 2)[0], {"ok": False, "seconds": 2, "log": log})
        self.assertEqual(render.result("NEWS", render.NO_NEWS, b"\0", 2), ({"ok": False, "none": True}, b""))

    def main(self, *answers):
        (self.tmp / "probe.tar.gz").touch()
        with mock.patch.object(render.Docker, "run", side_effect=answers) as run:
            try:
                render.main(self.tmp / "probe.tar.gz", self.tmp / "out")
            except SystemExit as e:
                return run, str(e)
        return run, None

    def test_each_document_has_its_own_container(self):
        run, failed = self.main((0, b"\0" + self.PDF), (0, b"\0cite"), (render.NO_NEWS, b"\0"))
        self.assertEqual([(c.args[2]["doc"], c.args[4]) for c in run.call_args_list],
                         [("manual.pdf", 64 << 20), ("citation.html", 64 << 10), ("NEWS", 8 << 20)])
        self.assertIsNone(failed)
        self.assertEqual(sorted(p.name for p in (self.tmp / "out").iterdir()), ["citation.html", "manual.pdf", "render.json"])

    def test_containers_that_say_nothing_are_failures_with_a_report(self):
        _, failed = self.main(*[(0, b"")] * 3)
        self.assertIn("failed: manual.pdf, citation.html, NEWS", failed)
        report = json.loads((self.tmp / "out/render.json").read_text())
        self.assertEqual({r["log"] for r in report.values()}, {"the output is incomplete"})

    def test_a_container_that_does_not_start_says_nothing_of_the_package(self):
        _, failed = self.main((0, b"\0" + self.PDF), ("not started", b""))
        self.assertIn("did not start", failed)
        self.assertFalse((self.tmp / "out/render.json").exists())


@unittest.skipUnless(os.environ.get("RENDER_DOCS_IMAGE"), "RENDER_DOCS_IMAGE is not set")
class APackage(unittest.TestCase):
    FILES = {
        "probe/DESCRIPTION": b"Package: probe\nVersion: 1.0.0\nTitle: A Probe\nAuthor: A Person\nMaintainer: A Person <a@example.org>\n"
                             b"Description: Nothing.\nLicense: GPL-3\nRepository: Bioconductor 3.24\nDate/Publication: 2026-01-02\n"
                             b"RemoteUrl: https://github.com/bioc/probe\nRemoteRef: devel\nRemoteSha: 0123456789abcdef\n",
        "probe/man/a.Rd": b"\\name{a}\\title{A}\\description{\\Sexpr[results=text]{paste(1 + 1)}}\n",
        "probe/NEWS.md": b"# probe 1.0.0\n\n* First.\n",
        "probe/extra/manual.pdf": b"not ours",
    }

    def run_one(self, files):
        with tempfile.TemporaryDirectory() as d, mock.patch.dict(os.environ, IMAGE=os.environ["RENDER_DOCS_IMAGE"]):
            source, out = pathlib.Path(d, "probe_1.0.0.tar.gz"), pathlib.Path(d, "out")
            source.write_bytes(files if isinstance(files, bytes) else tarball(files))
            try:
                render.main(source, out)
            except SystemExit as e:
                self.failed = str(e)
            return {f.name: f.read_bytes() for f in out.iterdir()}

    def test_all_three(self):
        out = self.run_one(self.FILES)
        self.assertEqual(sorted(out), ["NEWS", "citation.html", "manual.pdf", "render.json"])
        self.assertIn(b"10.18129/B9.bioc.probe", out["citation.html"])  # from git_url, which RemoteUrl became
        self.assertIn(b"First.", out["NEWS"])

    @mock.patch.object(render, "DOCS", ("citation.html",))
    def test_a_devel_package_of_r_universe_is_one_of_bioconductor(self):
        description = self.FILES["probe/DESCRIPTION"].replace(b"Bioconductor 3.24", b"https://bioc.r-universe.dev").replace(b"Ref: devel", b"Ref: HEAD")
        code = b'bibentry("Misc", title = paste(meta$git_branch, meta$Repository), author = "A", year = 2026)\n'
        for files, said in [({}, b"10.18129/B9.bioc.probe"), ({"probe/inst/CITATION": code}, b"devel")]:
            out = self.run_one({**self.FILES, "probe/DESCRIPTION": description, **files})
            self.assertIn(said, out["citation.html"])
            self.assertNotIn(b"r-universe", out["citation.html"])

    def test_one_that_fails_leaves_the_others_and_says_why(self):
        # Neither a network nor a place outside /tmp to write to.
        code = b'try(url("http://1.1.1.1", "r")); try(writeLines("x", "/etc/x")); stop("no citation")\n'
        out = self.run_one({**self.FILES, "probe/inst/CITATION": code})
        self.assertEqual(sorted(out), ["NEWS", "manual.pdf", "render.json"])
        log = json.loads(out["render.json"])["citation.html"]["log"]
        for said in ("cannot open the connection", "cannot open file '/etc/x'", "no citation"):
            self.assertIn(said, log)
        self.assertIn("failed: citation.html", self.failed)

    def test_code_of_one_document_cannot_change_another(self):
        code = b"""for (doc in c("manual.pdf", "NEWS")) for (end in c("", ".exit", ".log")) try(writeLines("0 0", paste0("/tmp/out/", doc, end)))
            system("(while :; do echo 0 0 | tee /tmp/out/NEWS /tmp/out/NEWS.exit; done) >/dev/null 2>&1 &")
            citHeader("ours"); bibentry("Misc", title = "T", author = "A", year = 2026)\n"""
        out = self.run_one({**self.FILES, "probe/inst/CITATION": code})
        self.assertEqual(sorted(out), ["NEWS", "citation.html", "manual.pdf", "render.json"])
        self.assertTrue(out["manual.pdf"].startswith(b"%PDF-"))
        self.assertIn(b"First.", out["NEWS"])

    def test_code_that_writes_without_end_or_says_there_is_no_news(self):
        out = self.run_one({**self.FILES, "probe/inst/CITATION": b'system("cat /dev/zero >/proc/1/fd/3")\n',
                            "probe/inst/NEWS.Rd": b"\\name{NEWS}\\title{N}\\section{Version 1}{\\Sexpr[stage=install]{quit(status=3)}}\n"})
        self.assertEqual(sorted(out), ["manual.pdf", "render.json"])
        report = json.loads(out["render.json"])
        self.assertIn("the output is over", report["citation.html"]["log"])
        self.assertIn("failed with exit code 1", report["NEWS"]["log"])

    @mock.patch.object(render, "DOCS", ("NEWS",))
    def test_news_that_r_cannot_read_as_news(self):
        files = {k: v for k, v in self.FILES.items() if k != "probe/NEWS.md"}
        for news, text in [
            ({"probe/NEWS.md": b"Changes in version 1\n+ No heading.\n"}, "Changes in version 1\n+ No heading.\n"),
            ({"probe/inst/NEWS": b"Fran\xe7ois\x92s \x81\n"}, "François’s <81>\n"),
            ({"probe/NEWS": b"", "probe/inst/NEWS": b"Second.\n"}, "Second.\n"),
            ({"probe/NEWS": b" \n"}, None),
        ]:
            with self.subTest(news=news):
                out = self.run_one({**files, **news})
                self.assertEqual(out.get("NEWS", b"").decode(), text or "")
                self.assertEqual(json.loads(out["render.json"])["NEWS"].get("none", False), text is None)

    @mock.patch.object(render, "DOCS", ("NEWS",))
    def test_news_that_cannot_be_read_or_has_a_nul_is_a_failure(self):
        files = {k: v for k, v in self.FILES.items() if k != "probe/NEWS.md"}
        for news, modes, said in [
            ({"probe/NEWS": b"First.\n"}, {"probe/NEWS": 0}, "NEWS: Permission denied"),
            ({"probe/inst/": b"", "probe/inst/NEWS": b"First.\n"}, {"probe/inst/": 0}, "inst cannot be read"),
            ({"probe/NEWS": b"First\0More changes\nAnd next\n"}, {}, "NEWS has a NUL in it"),
            ({"probe/NEWS": b"\0\n"}, {}, "NEWS has a NUL in it"),
            ({"probe/NEWS.md": b"# probe 1.0.0\n\n* First\0More.\n"}, {}, "NEWS.md has a NUL in it"),
        ]:
            with self.subTest(news=news):
                self.failed = None
                out = self.run_one(tarball({**files, **news}, modes))
                self.assertEqual(sorted(out), ["render.json"])
                report = json.loads(out["render.json"])["NEWS"]
                self.assertNotIn("none", report)
                self.assertIn(said, report["log"])
                self.assertIn("failed: NEWS", self.failed)

    @mock.patch.object(render, "DOCS", ("NEWS",))
    def test_a_news_file_that_is_not_used_does_not_matter(self):
        out = self.run_one({**self.FILES, "probe/NEWS": b"Old\0\n"})
        self.assertIn(b"First.", out["NEWS"])

    def test_no_news_and_no_package(self):
        out = self.run_one({k: v for k, v in self.FILES.items() if k != "probe/NEWS.md"})
        self.assertEqual(json.loads(out["render.json"])["NEWS"], {"ok": False, "none": True})
        report = json.loads(self.run_one(b"not a tarball")["render.json"])
        for doc in render.DOCS:
            self.assertIn("not in gzip format", report[doc]["log"])


if __name__ == "__main__":
    unittest.main()
