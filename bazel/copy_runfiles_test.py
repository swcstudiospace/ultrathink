"""The copy the wrapper tests run in: real files only, and no missing package."""

import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(__file__))

from copy_runfiles import copy_runfiles, unwired_packages  # noqa: E402


class CopyRunfiles(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        self.workspace, self.runfiles, self.copy = base / "ws", base / "runfiles", base / "copy"
        self.outside = base / "outside"
        self.outside.mkdir()
        (self.outside / "secret").write_text("secret")
        self.declare("MODULE.bazel")

    def declare(self, rel, link_to=None):
        """Add a workspace file (or symlink) and its runfiles link."""
        source = self.workspace / rel
        source.parent.mkdir(parents=True, exist_ok=True)
        if link_to is None:
            source.write_text(rel)
        else:
            source.symlink_to(link_to)
        link = self.runfiles / rel
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(source)

    def test_copies_real_files_with_their_mode(self):
        self.declare("bin/run")
        (self.workspace / "bin/run").chmod(0o755)
        self.assertEqual(copy_runfiles(str(self.runfiles), str(self.copy)), [])
        self.assertFalse((self.copy / "bin/run").is_symlink())
        self.assertEqual((self.copy / "bin/run").read_text(), "bin/run")
        self.assertTrue(os.access(self.copy / "bin/run", os.X_OK))

    def test_never_follows_a_symlink_of_the_source_tree(self):
        self.declare("user.bazelrc")
        (self.runfiles / "user.bazelrc").unlink()
        self.declare("leak", self.outside / "secret")
        self.declare("alias", self.workspace / "user.bazelrc")
        self.declare("dir", self.outside)
        self.assertEqual(copy_runfiles(str(self.runfiles), str(self.copy)), ["alias", "dir", "leak"])
        self.assertEqual(os.listdir(self.copy), ["MODULE.bazel"])

    def test_reports_a_package_the_tree_does_not_include(self):
        self.declare("pkg/BUILD.bazel")
        self.assertEqual(unwired_packages(str(self.runfiles)), [])
        (self.runfiles / "pkg/BUILD.bazel").unlink()
        self.assertEqual(unwired_packages(str(self.runfiles)), ["pkg/BUILD.bazel"])


if __name__ == "__main__":
    unittest.main()
