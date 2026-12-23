"""Agent-operated merge gate; local review records are evidence, not attestations."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys


class Blocked(RuntimeError):
    pass


def gh(*args):
    result = subprocess.run(["gh", *args], capture_output=True, text=True, check=False)
    if result.returncode:
        raise Blocked("GitHub command failed: " + result.stderr.strip())
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise Blocked("GitHub returned invalid JSON") from error


def require(condition, message):
    if not condition:
        raise Blocked(message)


def validate_review(review, repo, number, pull):
    require(isinstance(review, dict), "Review must be an object")
    require(review.get("repository") == repo and review.get("pull_request") == number,
            "Review belongs to another repository or PR")
    require(review.get("verdict") == "APPROVED" and review.get("findings") == [],
            "Review is missing approval or has unresolved findings")
    require(review.get("independent") is True and isinstance(review.get("reviewer"), str)
            and bool(review["reviewer"].strip()), "Independent reviewer handoff is required")
    for field, source in (("head_sha", "head"), ("base_sha", "base")):
        sha = review.get(field, "")
        require(isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha) is not None,
                "Review requires full commit SHAs")
        require(sha == pull[source]["sha"], "Review is stale: " + field)


def validate_pull(pull, repo):
    require(pull.get("state") == "open" and pull.get("draft") is False,
            "PR must be open and ready for review")
    require(pull["base"]["ref"] == "main" and pull["base"]["repo"]["full_name"] == repo,
            "Only this repository's main branch can be targeted")
    require(pull.get("mergeable") is True and pull.get("mergeable_state") == "clean",
            "PR is not cleanly mergeable; wait, fix conflicts or update its base")


def validate_protection(protection):
    required = protection.get("required_status_checks") or {}
    require(required.get("strict") is True and bool(required.get("contexts") or required.get("checks")),
            "Main must require up-to-date status checks")
    require((protection.get("enforce_admins") or {}).get("enabled") is True,
            "Main checks must also apply to administrators")


def validate_checks(checks):
    require(isinstance(checks, list) and bool(checks), "No CI checks found")
    require(all(isinstance(check, dict) and check.get("state") == "SUCCESS" for check in checks),
            "Every reported CI check must finish successfully; pending, skipped and failed checks block merge")


def gate(repo, number, review, execute=False, query=gh, run=subprocess.run):
    require(re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo) is not None and number > 0,
            "Expected OWNER/REPOSITORY and a positive PR number")
    endpoint = f"repos/{repo}/pulls/{number}"
    pull = query("api", endpoint)
    validate_pull(pull, repo)
    validate_review(review, repo, number, pull)
    validate_protection(query("api", f"repos/{repo}/branches/main/protection"))
    check_args = ("pr", "checks", str(number), "--repo", repo, "--json", "name,state,link")
    # Checking both prevents an empty or partial required-check set passing the gate.
    validate_checks(query(*check_args, "--required"))
    validate_checks(query(*check_args))
    latest = query("api", endpoint)
    validate_pull(latest, repo)
    validate_review(review, repo, number, latest)
    if not execute:
        return "READY: exact review and CI match; no merge performed"
    # gh pr merge can implicitly enqueue even without --auto. The synchronous
    # REST endpoint rejects queue requirements instead of scheduling a later merge.
    # Only the head SHA is atomically guarded; base matching is a snapshot check.
    command = ["gh", "api", "--method", "PUT", endpoint + "/merge", "-f",
               "sha=" + review["head_sha"], "-f", "merge_method=merge"]
    result = run(command, capture_output=True, text=True, check=False)
    require(result.returncode == 0, "GitHub refused merge: " + result.stderr.strip())
    try:
        acknowledgement = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise Blocked("Merge response was invalid; inspect GitHub before retrying") from error
    require(isinstance(acknowledgement, dict) and acknowledgement.get("merged") is True,
            "GitHub did not confirm a synchronous merge; inspect before retrying")
    merged = query("api", endpoint)
    require(merged.get("merged") is True and merged["head"]["sha"] == review["head_sha"],
            "Merge result was not confirmed; inspect GitHub before retrying")
    return "MERGED: " + review["head_sha"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--pr", required=True, type=int)
    parser.add_argument("--review", required=True, type=Path)
    parser.add_argument("--execute", action="store_true")
    args = parser.parse_args()
    try:
        review = json.loads(args.review.read_text(encoding="utf-8"))
        print(gate(args.repo, args.pr, review, args.execute))
    except (Blocked, OSError, ValueError, KeyError, TypeError) as error:
        print("BLOCKED: " + str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
