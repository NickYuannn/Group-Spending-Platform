"""Unit tests for the concise deterministic verification wrapper."""
from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import verify_checks


class VerifyChecksTests(unittest.TestCase):
    def test_concise_pass_suppresses_noisy_output_and_records_metrics(self) -> None:
        noisy_cmd = [sys.executable, "-c", "print('x' * 500)"]
        stdout = io.StringIO()
        stderr = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            metrics_path = Path(tmp) / "metrics.json"
            with redirect_stdout(stdout), redirect_stderr(stderr):
                code = verify_checks.run_steps(
                    [("noisy-ok", noisy_cmd)],
                    metrics_file=metrics_path,
                    skills_loaded=["independent-review"],
                )
            self.assertEqual(code, 0)
            out = stdout.getvalue()
            self.assertIn("[PASS] noisy-ok", out)
            self.assertNotIn("x" * 100, out)
            metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
            self.assertEqual(metrics["passed"], 1)
            self.assertEqual(metrics["failed"], 0)
            self.assertIsNone(metrics["token_usage"])
            self.assertEqual(metrics["skills_loaded"], ["independent-review"])
            self.assertGreater(metrics["raw_output_bytes"], 499)

    def test_failure_prints_full_output_and_returns_nonzero(self) -> None:
        fail_cmd = [sys.executable, "-c", "import sys; print('diag-out'); print('diag-err', file=sys.stderr); sys.exit(2)"]
        stdout = io.StringIO()
        stderr = io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            code = verify_checks.run_steps([("fail-step", fail_cmd)])
        self.assertEqual(code, 1)
        self.assertIn("[FAIL] fail-step", stdout.getvalue())
        self.assertIn("diag-out", stdout.getvalue())
        self.assertIn("diag-err", stderr.getvalue())

    def test_unknown_step_rejected(self) -> None:
        with self.assertRaises(ValueError):
            verify_checks.build_commands(["not-a-step"])


if __name__ == "__main__":
    unittest.main()
