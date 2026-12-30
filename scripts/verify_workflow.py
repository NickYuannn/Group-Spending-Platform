"""Check workflow files and demonstrate regression, routing, and SHA-bound review loops."""
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
CORE_SKILLS = (
    "development",
    "independent-review",
    "regression-testing",
    "continuous-improvement",
    "merge-reviewed",
)
DOMAIN_SKILLS = (
    "database-migrations",
    "auth-security",
    "frontend-concurrency",
    "financial-invariants",
    "environment-troubleshooting",
)


def main():
    for name in (*CORE_SKILLS, *DOMAIN_SKILLS):
        text = (ROOT / ".agents" / "skills" / name / "SKILL.md").read_text(encoding="utf-8")
        assert text.startswith("---\n") and f"name: {name}" in text and "description:" in text, name
        assert "Trigger:" in text and "Inputs:" in text and "Exit:" in text and "Example:" in text, name

    # Verify external vendored frontend-design skill keeps frontmatter, license, and provenance.
    fd_dir = ROOT / ".agents" / "skills" / "frontend-design"
    fd_skill = (fd_dir / "SKILL.md").read_text(encoding="utf-8")
    assert fd_skill.startswith("---\n") and "name: frontend-design" in fd_skill and "description:" in fd_skill
    assert (fd_dir / "LICENSE.txt").is_file() and (fd_dir / "LICENSE.txt").stat().st_size > 0
    fd_upstream = (fd_dir / "UPSTREAM.md").read_text(encoding="utf-8")
    assert "41bbe19d1a1a7eaab5e7bb9050a417e5c6cffc8f" in fd_upstream

    # Demonstrate regression testing fail-before / pass-after loop.
    broken = lambda total: [total // 2, total // 2]
    fixed = lambda total: [total // 2, total - total // 2]

    def regression(allocate):
        assert sum(allocate(5)) == 5, "allocation must preserve all cents"

    try:
        regression(broken)
    except AssertionError as error:
        assert str(error) == "allocation must preserve all cents"
        print("Before fix: regression failed for the intended reason.")
    else:
        raise AssertionError("broken implementation unexpectedly passed")
    regression(fixed)
    print("After fix: the same regression passed.")

    # Demonstrate SHA-bound review invalidation.
    approved_sha, candidate_sha = "candidate-a", "candidate-a"
    assert approved_sha == candidate_sha
    candidate_sha = "candidate-b"
    assert approved_sha != candidate_sha, "changed candidate requires review"

    # Demonstrate deterministic risk routing fails safe on critical/unknown paths.
    sys.path.insert(0, str(ROOT / "scripts"))
    import route_review
    assert route_review.route_changes(["README.md"]).level == 1
    assert route_review.route_changes(["src/client/PurchaseList.tsx"]).level == 2
    assert route_review.route_changes(["src/server/auth.ts"]).level == 3
    assert route_review.route_changes(["unknown/file.xyz"]).level == 3
    print("Workflow structure, routing, and regression/review demonstration passed.")


if __name__ == "__main__":
    main()
