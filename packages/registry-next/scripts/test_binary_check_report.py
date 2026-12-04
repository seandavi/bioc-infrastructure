"""select() in binary-check-report.py: python3 -m unittest discover -s scripts"""
import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location("report", pathlib.Path(__file__).with_name("binary-check-report.py"))
report = importlib.util.module_from_spec(spec)
spec.loader.exec_module(report)

IMAGE = "bioconductor/bioconductor_docker@sha256:" + "a" * 64
A, B, C = "1" * 64, "2" * 64, "3" * 64


class Select(unittest.TestCase):
    def test_keeps_only_well_formed_pending_results_once(self):
        artifact = {"image": IMAGE, "arch": "x86_64", "results": [
            {"sha256": A, "ok": True, "detail": "", "extra": "dropped"},
            {"sha256": A, "ok": False, "detail": "second copy"},
            {"sha256": B, "ok": False, "detail": "x" * 2500 + "\x00end\ud800"},
            {"sha256": C, "ok": True, "detail": ""},          # not pending
            {"sha256": A.upper(), "ok": True},                 # not lowercase hex
            {"sha256": "4" * 64, "ok": "true", "detail": ""},  # ok not a boolean
            {"sha256": "5" * 64, "ok": True, "detail": 7},     # detail not a string
            "not an object",
        ]}
        got = report.select(artifact, IMAGE, "x86_64", {A, B, "4" * 64, "5" * 64})
        self.assertEqual([r["sha256"] for r in got], [A, B])
        self.assertEqual(got[0], {"sha256": A, "ok": True, "detail": ""})
        self.assertFalse(got[1]["ok"])
        self.assertTrue(got[1]["detail"].endswith("end?"))
        self.assertNotIn("\x00", got[1]["detail"])
        self.assertLessEqual(len(got[1]["detail"]), 2000)

    def test_refuses_another_image_or_arch_or_shape(self):
        for artifact in [
            {"image": IMAGE, "arch": "aarch64", "results": []},
            {"image": "bioconductor/bioconductor_docker@sha256:" + "b" * 64, "arch": "x86_64", "results": []},
            {"image": IMAGE, "arch": "x86_64", "results": {}},
            [],
        ]:
            with self.assertRaises(ValueError):
                report.select(artifact, IMAGE, "x86_64", {A})


if __name__ == "__main__":
    unittest.main()
