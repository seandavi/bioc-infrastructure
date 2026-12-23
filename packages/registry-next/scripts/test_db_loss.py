"""db-loss.py's own check of how it counts a tail, run by CI with the other script tests."""
import subprocess
import sys
import unittest
from pathlib import Path


class DbLoss(unittest.TestCase):
    def test_selftest(self):
        subprocess.run([sys.executable, str(Path(__file__).with_name("db-loss.py")), "selftest"], check=True)
