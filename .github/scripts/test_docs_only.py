import importlib.util
import os
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = os.path.join(os.path.dirname(__file__), "docs-only.py")
spec = importlib.util.spec_from_file_location("docs_only", SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ScopeTest(unittest.TestCase):
    def test_only_allowlisted_prose(self):
        self.assertTrue(module.docs_only(["README.md", "docs/design.md"]))
        for paths in ([], ["src/a.ts"], ["README.md", "src/a.ts"],
                      [".github/workflows/check.yml"], ["docs/agents-block.md"]):
            self.assertFalse(module.docs_only(paths))

    def test_git_failure_runs_full_checks(self):
        with tempfile.NamedTemporaryFile() as output, patch.dict(os.environ, {"GITHUB_OUTPUT": output.name}), \
             patch("subprocess.run", side_effect=subprocess.CalledProcessError(1, "git")):
            runpy.run_path(SCRIPT, run_name="__main__")
            self.assertEqual(output.read(), b"docs_only=false\n")

    def test_rename_detection_is_disabled(self):
        with tempfile.NamedTemporaryFile() as output, patch.dict(os.environ, {"GITHUB_OUTPUT": output.name}), \
             patch("subprocess.run") as run:
            run.return_value.stdout = b"README.md\0src/code.ts\0"
            runpy.run_path(SCRIPT, run_name="__main__")
            self.assertIn("--no-renames", run.call_args.args[0])
            self.assertEqual(output.read(), b"docs_only=false\n")


if __name__ == "__main__":
    unittest.main()
