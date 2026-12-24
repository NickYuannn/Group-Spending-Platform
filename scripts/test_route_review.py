"""Unit tests for deterministic risk-aware review routing."""
from __future__ import annotations

import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import route_review


class RouteReviewTests(unittest.TestCase):
    def test_low_risk_docs_only(self) -> None:
        result = route_review.route_changes(["README.md", "docs/discovery.md"])
        self.assertEqual(result.level, 1)
        self.assertFalse(result.policy_change)
        self.assertEqual(result.skills, ["independent-review"])

    def test_standard_ui_change_selects_frontend_skill(self) -> None:
        result = route_review.route_changes(["src/client/PurchaseList.tsx", "src/client/style.css"])
        self.assertEqual(result.level, 2)
        self.assertFalse(result.policy_change)
        self.assertEqual(result.skills, ["frontend-concurrency", "independent-review"])
        self.assertIn("frontend", result.lesson_tags)

    def test_critical_auth_money_migration_and_env_rules(self) -> None:
        auth = route_review.route_changes(["src/server/auth.ts"])
        self.assertEqual(auth.level, 3)
        self.assertIn("auth-security", auth.skills)

        money = route_review.route_changes(["src/server/ledger.ts", "src/shared/sandbox.ts"])
        self.assertEqual(money.level, 3)
        self.assertIn("financial-invariants", money.skills)

        mig = route_review.route_changes(["drizzle/0008_sandbox_ledger.sql"])
        self.assertEqual(mig.level, 3)
        self.assertIn("database-migrations", mig.skills)

        deps = route_review.route_changes(["package.json"])
        self.assertEqual(deps.level, 3)
        self.assertIn("environment-troubleshooting", deps.skills)

    def test_highest_risk_wins_on_mixed_changes(self) -> None:
        result = route_review.route_changes(["README.md", "src/client/PurchaseList.tsx", "src/server/auth.ts"])
        self.assertEqual(result.level, 3)
        self.assertIn("auth-security", result.skills)
        self.assertIn("frontend-concurrency", result.skills)
        self.assertIn("independent-review", result.skills)

    def test_policy_edit_flags_previously_approved_policy_review(self) -> None:
        for path in ("AGENTS.md", ".agents/skills/independent-review/SKILL.md", "docs/workflow.md", "scripts/route_review.py", "scripts/verify_checks.py", ".github/workflows/ci.yml"):
            result = route_review.route_changes([path])
            self.assertEqual(result.level, 3, path)
            self.assertTrue(result.policy_change, path)
            self.assertIn("continuous-improvement", result.skills)
            self.assertIn("previously approved policy", result.review_guidance)

    def test_unknown_and_empty_paths_escalate_to_level_3(self) -> None:
        empty = route_review.route_changes([])
        self.assertEqual(empty.level, 3)

        unknown = route_review.route_changes(["infra/mystery.tf"])
        self.assertEqual(unknown.level, 3)
        self.assertEqual(unknown.unknown_paths, ["infra/mystery.tf"])

    def test_semantic_escalation_forces_level_3(self) -> None:
        result = route_review.route_changes(["src/client/Groups.tsx"], semantic_risks=["auth"])
        self.assertEqual(result.level, 3)
        self.assertIn("auth-security", result.skills)
        self.assertIn("frontend-concurrency", result.skills)

        unknown_semantic = route_review.route_changes(["README.md"], semantic_risks=["unlisted-risk"])
        self.assertEqual(unknown_semantic.level, 3)

    def test_case_insensitive_critical_matching_cross_platform(self) -> None:
        result = route_review.route_changes(["src/server/Auth.ts", "src/server/LEDGER.ts"])
        self.assertEqual(result.level, 3)
        self.assertIn("auth-security", result.skills)
        self.assertIn("financial-invariants", result.skills)

    def test_git_diff_disables_rename_detection(self) -> None:
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            def git(*args: str) -> str:
                return subprocess.run(
                    ["git", *args], cwd=repo, capture_output=True, text=True, check=True
                ).stdout.strip()
            git("init")
            git("config", "user.email", "test@example.test")
            git("config", "user.name", "Test")
            (repo / "src" / "server").mkdir(parents=True)
            (repo / "src" / "server" / "auth.ts").write_text("export const x = 1;\n", encoding="utf-8")
            git("add", ".")
            git("commit", "-m", "initial")
            base = git("rev-parse", "HEAD")
            git("mv", "src/server/auth.ts", "src/server/helper.ts")
            git("commit", "-m", "rename")
            head = git("rev-parse", "HEAD")
            import os
            old_cwd = os.getcwd()
            try:
                os.chdir(repo)
                paths = route_review._git_diff_paths(f"{base}..{head}")
            finally:
                os.chdir(old_cwd)
            result = route_review.route_changes(paths)
            self.assertIn("src/server/auth.ts", paths)
            self.assertIn("src/server/helper.ts", paths)
            self.assertEqual(result.level, 3)
            self.assertIn("auth-security", result.skills)

    def test_downgrade_flag_is_rejected(self) -> None:
        script = Path(__file__).resolve().parent / "route_review.py"
        completed = subprocess.run(
            [sys.executable, str(script), "--paths", "src/server/auth.ts", "--downgrade", "1"],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(completed.returncode, 0)
        self.assertIn("unrecognized arguments", completed.stderr)


if __name__ == "__main__":
    unittest.main()
