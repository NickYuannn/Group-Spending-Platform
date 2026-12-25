"""Unit tests for the concise deterministic verification wrapper."""
from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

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

    def test_failed_migration_stops_dependent_steps(self) -> None:
        failure = subprocess.CompletedProcess([], 1, stdout="", stderr="migration failed")
        with mock.patch.object(verify_checks.subprocess, "run", return_value=failure) as run, \
             redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            code = verify_checks.run_steps([("db:migrate", ["migrate"]), ("test:e2e", ["browser"])])
        self.assertEqual(code, 1)
        run.assert_called_once()
        self.assertEqual(run.call_args.args[0], ["migrate"])

    def test_run_steps_passes_env_override(self) -> None:
        check_cmd = [
            sys.executable,
            "-c",
            "import os, sys; sys.exit(0 if os.environ.get('TEST_OVERRIDE_KEY') == 'ok' else 3)",
        ]
        stdout = io.StringIO()
        with redirect_stdout(stdout):
            code = verify_checks.run_steps(
                [("env-step", check_cmd)],
                env={**os.environ, "TEST_OVERRIDE_KEY": "ok"},
            )
        self.assertEqual(code, 0)
        self.assertNotIn("TEST_OVERRIDE_KEY", os.environ)

    def test_disposable_postgres_cleans_up_on_error(self) -> None:
        calls: list[list[str]] = []

        def fake_run(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
            calls.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        with mock.patch.object(verify_checks.shutil, "which", return_value="docker"), \
             mock.patch.object(verify_checks, "_free_loopback_port", return_value=55444), \
             mock.patch.object(verify_checks.subprocess, "run", side_effect=fake_run):
            with self.assertRaisesRegex(RuntimeError, "boom"):
                with verify_checks.disposable_postgres() as url:
                    self.assertEqual(url, "postgresql://test:test@127.0.0.1:55444/group_purchasing_test")
                    raise RuntimeError("boom")

        self.assertEqual(calls[0][:4], ["docker", "run", "-d", "--rm"])
        self.assertIn("127.0.0.1:55444:5432", calls[0])
        self.assertEqual(calls[1][1], "exec")
        self.assertIn("127.0.0.1", calls[1])
        self.assertEqual(calls[-1][1], "stop")

    def test_disposable_postgres_fails_clearly_without_docker(self) -> None:
        with mock.patch.object(verify_checks.shutil, "which", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "Docker CLI not found"):
                with verify_checks.disposable_postgres():
                    pass

    def test_with_db_prepends_db_migrate(self) -> None:
        recorded: dict[str, object] = {}

        @contextmanager
        def fake_db():
            yield "postgresql://test:test@127.0.0.1:55445/group_purchasing_test"

        def fake_run_steps(commands, **kwargs):
            recorded["steps"] = [name for name, _ in commands]
            recorded["database_url"] = kwargs["env"]["DATABASE_URL"]
            return 0

        with mock.patch.object(verify_checks, "disposable_postgres", fake_db), \
             mock.patch.object(verify_checks, "run_steps", side_effect=fake_run_steps):
            code = verify_checks.main(["--with-db", "--steps", "test", "db:migrate", "test:integration"])

        self.assertEqual(code, 0)
        self.assertEqual(recorded["steps"], ["db:migrate", "test", "test:integration"])
        self.assertEqual(recorded["database_url"], "postgresql://test:test@127.0.0.1:55445/group_purchasing_test")

    def test_e2e_uses_browser_runner_and_forwards_spec_args(self) -> None:
        command = verify_checks.build_commands(["test:e2e"], e2e_args=["e2e/discovery.e2e.ts"])[0][1]
        self.assertEqual(command[1:], ["run", "test:e2e:browser", "--", "e2e/discovery.e2e.ts"])

    def test_optional_database_reuses_configured_url(self) -> None:
        with mock.patch.dict(os.environ, {"DATABASE_URL": "postgresql://existing/test"}), \
             mock.patch.object(verify_checks, "disposable_postgres") as database, \
             mock.patch.object(verify_checks, "run_steps", return_value=0) as runner:
            self.assertEqual(verify_checks.main(["--with-db-if-unset", "--steps", "test:e2e"]), 0)
        database.assert_not_called()
        self.assertEqual([name for name, _ in runner.call_args.args[0]], ["test:e2e"])

    def test_optional_database_provisions_and_migrates_when_unset(self) -> None:
        @contextmanager
        def fake_db():
            yield "postgresql://disposable/test"

        with mock.patch.dict(os.environ, {}, clear=True), \
             mock.patch.object(verify_checks, "disposable_postgres", fake_db), \
             mock.patch.object(verify_checks, "run_steps", return_value=0) as runner:
            self.assertEqual(verify_checks.main(["--with-db-if-unset", "--steps", "test:e2e"]), 0)
        self.assertEqual([name for name, _ in runner.call_args.args[0]], ["db:migrate", "test:e2e"])
        self.assertEqual(runner.call_args.kwargs["env"]["DATABASE_URL"], "postgresql://disposable/test")

    def test_unknown_step_rejected(self) -> None:
        with self.assertRaises(ValueError):
            verify_checks.build_commands(["not-a-step"])


if __name__ == "__main__":
    unittest.main()
