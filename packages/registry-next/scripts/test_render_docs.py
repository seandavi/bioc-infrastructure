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
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("render_docs", pathlib.Path(__file__).with_name("render-docs.py"))
render = importlib.util.module_from_spec(spec)
spec.loader.exec_module(render)


def archive(entries, mode="w"):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode=mode) as tar:
        for name, content in entries.items():
            m = tarfile.TarInfo(name)
            if isinstance(content, tarfile.TarInfo):
                m = content
                m.name, content = name, b""
            m.size = len(content)
            tar.addfile(m, io.BytesIO(content))
    return out.getvalue()


def entry(type, link=""):
    m = tarfile.TarInfo()
    m.type, m.linkname = type, link
    return m


class WhatAContainerWrites(unittest.TestCase):
    def test_only_the_named_regular_files_count(self):
        sparse = entry(tarfile.REGTYPE)
        sparse.pax_headers = {"GNU.sparse.map": "0,0", "GNU.sparse.size": str(1 << 40)}
        found = render.files(archive({
            "./NEWS": b"news", "./NEWS.exit": b"0 1", "./other": b"x", "../NEWS": b"x", "/etc/NEWS": b"x",
            "./manual.pdf": entry(tarfile.SYMTYPE, "/etc/passwd"), "./manual.pdf.log": sparse,
            "./citation.html": entry(tarfile.LNKTYPE, "/etc/passwd"),
        }))
        self.assertEqual(found, {"NEWS": b"news", "NEWS.exit": b"0 1"})

    def test_a_document_is_ok_when_it_was_made_and_is_one(self):
        report = render.results({"manual.pdf": b"<html>", "manual.pdf.exit": b"0 2\n", "citation.html.exit": b"124 300\n",
                                 "citation.html.log": b"slow"})
        self.assertEqual(report["manual.pdf"], {"ok": False, "seconds": 2, "log": ""})
        self.assertEqual(report["citation.html"], {"ok": False, "seconds": 300, "log": "slow\ntimed out"})
        self.assertEqual(report["NEWS"], {"ok": False, "none": True})
        self.assertTrue(render.results({"manual.pdf": b"%PDF-1.7", "manual.pdf.exit": b"0 2"})["manual.pdf"]["ok"])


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
            tarball, out = pathlib.Path(d, "probe_1.0.0.tar.gz"), pathlib.Path(d, "out")
            tarball.write_bytes(archive(files, "w:gz"))
            try:
                render.main(tarball, out)
            except SystemExit as e:
                self.failed = str(e)
            return {f.name: f.read_bytes() for f in out.iterdir()}

    def test_all_three(self):
        out = self.run_one(self.FILES)
        self.assertEqual(sorted(out), ["NEWS", "citation.html", "manual.pdf", "render.json"])
        self.assertIn(b"10.18129/B9.bioc.probe", out["citation.html"])  # from git_url, which RemoteUrl became
        self.assertIn(b"First.", out["NEWS"])

    def test_one_that_fails_leaves_the_others_and_says_why(self):
        # Neither a network nor a place outside /tmp to write to.
        code = b'try(url("http://1.1.1.1", "r")); try(writeLines("x", "/etc/x")); stop("no citation")\n'
        out = self.run_one({**self.FILES, "probe/inst/CITATION": code})
        self.assertEqual(sorted(out), ["NEWS", "manual.pdf", "render.json"])
        log = json.loads(out["render.json"])["citation.html"]["log"]
        for said in ("cannot open the connection", "cannot open file '/etc/x'", "no citation"):
            self.assertIn(said, log)
        self.assertIn("failed: citation.html", self.failed)


if __name__ == "__main__":
    unittest.main()
