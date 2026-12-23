import copy
import subprocess
import unittest
from unittest.mock import Mock

from merge_reviewed import Blocked, gate


class MergeGateTests(unittest.TestCase):
    def setUp(self):
        self.repo = "owner/project"
        self.pull = {"state": "open", "draft": False, "mergeable": True, "mergeable_state": "clean",
                     "head": {"sha": "a" * 40}, "base": {"sha": "b" * 40, "ref": "main", "repo": {"full_name": self.repo}}}
        self.review = {"repository": self.repo, "pull_request": 7, "verdict": "APPROVED", "findings": [],
                       "independent": True, "reviewer": "fresh-review-context", "head_sha": "a" * 40, "base_sha": "b" * 40}
        self.protection = {"required_status_checks": {"strict": True, "contexts": ["checks"]}, "enforce_admins": {"enabled": True}}
        self.required = [{"name": "checks", "state": "SUCCESS"}]
        self.checks = copy.deepcopy(self.required)
        self.latest = None
        self.reads = 0
        self.run = Mock(return_value=subprocess.CompletedProcess([], 0, '{"merged": true}', ""))

    def query(self, *args):
        if args[0] == "api":
            if args[1].endswith("/protection"):
                return self.protection
            self.reads += 1
            result = copy.deepcopy(self.latest if self.reads > 1 and self.latest else self.pull)
            if self.reads > 2:
                result["merged"] = True
            return result
        return self.required if "--required" in args else self.checks

    def invoke(self, execute=True):
        return gate(self.repo, 7, self.review, execute, self.query, self.run)

    def blocked(self):
        with self.assertRaises(Blocked):
            self.invoke()
        self.run.assert_not_called()

    def test_dry_run_does_not_mutate(self):
        self.assertTrue(self.invoke(False).startswith("READY"))
        self.run.assert_not_called()

    def test_success_uses_exact_head_and_no_bypass(self):
        self.assertTrue(self.invoke().startswith("MERGED"))
        self.assertEqual(self.run.call_args.args[0], ["gh", "api", "--method", "PUT", "repos/owner/project/pulls/7/merge",
                                                    "-f", "sha=" + "a" * 40, "-f", "merge_method=merge"])

    def test_merge_request_cannot_implicitly_enqueue(self):
        self.invoke()
        command = self.run.call_args.args[0]
        self.assertEqual(command[:4], ["gh", "api", "--method", "PUT"],
                         "merge must use a synchronous API, never a queue-capable CLI")
        self.assertEqual(command[4], "repos/owner/project/pulls/7/merge")

    def test_incomplete_or_wrong_review_blocks(self):
        for field, value in [("repository", "another/repo"), ("pull_request", 8), ("verdict", "CHANGES_REQUIRED"),
                             ("findings", ["unresolved"]), ("independent", False), ("reviewer", ""),
                             ("head_sha", "c" * 40), ("base_sha", "c" * 40), ("head_sha", "a" * 7)]:
            with self.subTest(field=field, value=value):
                original = self.review.copy()
                self.review[field] = value
                self.blocked()
                self.review = original

    def test_checks_must_all_succeed(self):
        for value in [[], [{"state": "PENDING"}], [{"state": "FAILURE"}], [{"state": "SKIPPED"}],
                      [{"state": "SUCCESS"}, {"state": "CANCELLED"}]]:
            with self.subTest(value=value):
                self.checks = value
                self.blocked()
        self.checks = [{"state": "SUCCESS"}]
        self.required = []
        self.blocked()

    def test_changed_head_or_base_during_gate_blocks(self):
        for key in ["head", "base"]:
            self.reads = 0
            self.latest = copy.deepcopy(self.pull)
            self.latest[key]["sha"] = "d" * 40
            self.blocked()

    def test_missing_protection_or_admin_bypass_blocks(self):
        for protection in [{}, {**self.protection, "enforce_admins": {"enabled": False}},
                           {**self.protection, "required_status_checks": {"strict": False, "contexts": ["checks"]}}]:
            self.protection = protection
            self.blocked()

    def test_draft_wrong_target_and_conflicts_block(self):
        for key, value in [("draft", True), ("state", "closed"), ("mergeable", None), ("mergeable_state", "behind")]:
            original = self.pull.copy()
            self.pull[key] = value
            self.blocked()
            self.pull = original
        self.pull["base"]["ref"] = "other"
        self.blocked()

    def test_api_or_server_failure_is_not_ignored(self):
        with self.assertRaises(Blocked):
            gate(self.repo, 7, self.review, True, Mock(side_effect=Blocked("API unavailable")), self.run)
        self.run.assert_not_called()
        self.run.return_value = subprocess.CompletedProcess([], 1, "", "head changed")
        with self.assertRaises(Blocked):
            self.invoke()
        self.assertEqual(self.run.call_count, 1)

    def test_queue_requirement_or_unconfirmed_merge_never_reports_success(self):
        for response in [subprocess.CompletedProcess([], 1, "", "merge queue required"),
                         subprocess.CompletedProcess([], 0, '{"merged": false}', ""),
                         subprocess.CompletedProcess([], 0, 'invalid response', "")]:
            self.reads = 0
            self.run.reset_mock()
            self.run.return_value = response
            with self.assertRaises(Blocked):
                self.invoke()
            self.assertEqual(self.run.call_count, 1)
            self.assertEqual(self.run.call_args.args[0][:4], ["gh", "api", "--method", "PUT"])


if __name__ == "__main__":
    unittest.main()
