"""Check workflow files and demonstrate regression and SHA-bound review loops."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    for name in ("development", "independent-review", "regression-testing", "continuous-improvement", "merge-reviewed"):
        text = (ROOT / ".agents" / "skills" / name / "SKILL.md").read_text(encoding="utf-8")
        assert text.startswith("---\n") and f"name: {name}" in text and "description:" in text
        assert "Trigger:" in text and "Inputs:" in text and "Exit:" in text and "Example:" in text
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
    approved_sha, candidate_sha = "candidate-a", "candidate-a"
    assert approved_sha == candidate_sha
    candidate_sha = "candidate-b"
    assert approved_sha != candidate_sha, "changed candidate requires review"
    print("Workflow structure and regression/review demonstration passed.")


if __name__ == "__main__":
    main()
