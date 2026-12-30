"""Deterministic risk-aware review and skill router for repository changes."""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from dataclasses import asdict, dataclass
from fnmatch import fnmatchcase
from pathlib import Path
from typing import Iterable, Sequence

POLICY_FILES = (
    "AGENTS.md",
    ".agents/**",
    "docs/workflow.md",
    "scripts/merge_reviewed.py",
    "scripts/route_review.py",
    "scripts/verify_workflow.py",
    "scripts/verify_checks.py",
    ".github/workflows/ci.yml",
)

LEVEL_1_PATTERNS = (
    "README.md",
    "docs/PRD.md",
    "docs/lessons.md",
    "docs/discovery.md",
    "docs/metrics-baseline.md",
    "docs/visual-direction.md",
    "docs/examples/**",
)

LEVEL_2_PATTERNS = (
    "src/client/**",
    "src/shared/**",
    "src/server/**",
    "e2e/**",
    "index.html",
    "vite.config.ts",
    "eslint.config.js",
)

CRITICAL_RULES: tuple[tuple[str, tuple[str, ...], tuple[str, ...], tuple[str, ...], tuple[str, ...]], ...] = (
    (
        "workflow/policy",
        POLICY_FILES + ("scripts/**",),
        ("continuous-improvement",),
        ("§7 Security", "§10 Delivery milestones"),
        ("workflow", "review"),
    ),
    (
        "auth/security",
        (
            "src/server/auth*",
            "src/server/groups*",
            "src/server/social*",
            "*auth*",
            "*security*",
            "*permission*",
        ),
        ("auth-security",),
        ("§3 R1", "§7 Security"),
        ("auth",),
    ),
    (
        "money/financial-invariants",
        (
            "*allocation*",
            "*ledger*",
            "*funding*",
            "*sandbox*",
            "*payment*",
            "*settlement*",
            "*checkout*",
            "*receipt*",
            "src/shared/compare*",
        ),
        ("financial-invariants",),
        ("§3 R4-R10", "§4 Canonical journey", "§5 Business rules", "§7 Security"),
        ("database", "financial"),
    ),
    (
        "database/migrations",
        ("src/server/db/**", "drizzle/**", "drizzle.config.ts", "scripts/verify_migrations.mjs"),
        ("database-migrations",),
        ("§6 System design", "§7 Security"),
        ("database",),
    ),
    (
        "dependencies/ci/env",
        (
            "package.json",
            "package-lock.json",
            ".github/**",
            "src/shared/env*",
            "compose.yaml",
            "playwright.config.ts",
            "tsconfig*.json",
            ".env*.example",
        ),
        ("environment-troubleshooting",),
        ("§7 Security",),
        ("environment",),
    ),
)

SEMANTIC_RISK_SKILLS: dict[str, tuple[str, ...]] = {
    "auth": ("auth-security",),
    "security": ("auth-security",),
    "authorization": ("auth-security",),
    "money": ("financial-invariants",),
    "ledger": ("financial-invariants", "database-migrations"),
    "migration": ("database-migrations",),
    "concurrency": ("database-migrations", "frontend-concurrency"),
    "policy": ("continuous-improvement",),
}

DESIGN_PATTERNS = (
    "index.html",
    "docs/visual-direction.md",
)

MIN_MULTI_COMPONENT_DESIGN_FILES = 3


def _is_client_stylesheet(path: str) -> bool:
    norm = path.lower()
    return norm.startswith("src/client/") and norm.endswith(".css")


def _is_client_ui_source(path: str) -> bool:
    norm = path.lower()
    if not norm.startswith("src/client/"):
        return False
    if norm.endswith((".test.ts", ".test.tsx", ".spec.ts", ".spec.tsx")):
        return False
    return norm.endswith((".tsx", ".jsx"))


def _should_load_frontend_design(paths: Sequence[str], *, explicit_design: bool) -> tuple[bool, str | None]:
    if explicit_design:
        return True, "explicit --design flag requested frontend-design"
    for path in paths:
        if _is_client_stylesheet(path) or _any_match(path, DESIGN_PATTERNS):
            return True, f"{path} matches significant visual/layout design rule"
    ui_files = [path for path in paths if _is_client_ui_source(path)]
    if len(ui_files) >= MIN_MULTI_COMPONENT_DESIGN_FILES:
        return True, f"{len(ui_files)} client UI component files changed together (significant UX/layout scope)"
    return False, None


LEVEL_LABELS = {
    1: "Level 1 (low-risk docs/cosmetic)",
    2: "Level 2 (standard feature/API/UI)",
    3: "Level 3 (critical security/money/migration/policy)",
}


@dataclass(frozen=True)
class RoutingResult:
    level: int
    label: str
    reasons: list[str]
    skills: list[str]
    prd_sections: list[str]
    lesson_tags: list[str]
    policy_change: bool
    unknown_paths: list[str]
    semantic_risks: list[str]
    review_guidance: str
    paths: list[str]


def _normalize(path: str) -> str:
    return path.strip().replace("\\", "/").removeprefix("./")


def _matches(path: str, pattern: str) -> bool:
    norm_path = path.lower()
    norm_pattern = pattern.lower()
    if norm_pattern.endswith("/**"):
        prefix = norm_pattern[:-3]
        return norm_path == prefix or norm_path.startswith(prefix + "/")
    if "/" not in norm_pattern:
        return fnmatchcase(norm_path, norm_pattern) or fnmatchcase(Path(norm_path).name, norm_pattern)
    return fnmatchcase(norm_path, norm_pattern)


def _any_match(path: str, patterns: Sequence[str]) -> bool:
    return any(_matches(path, pat) for pat in patterns)


def route_changes(
    paths: Iterable[str],
    semantic_risks: Iterable[str] = (),
    *,
    design: bool = False,
) -> RoutingResult:
    """Classify changed paths into Level 1, 2, or 3 with minimal required skills.

    Highest applicable risk wins. Unknown or empty paths escalate to Level 3.
    There is intentionally no downgrade option.
    """
    normalized_paths = sorted({_normalize(p) for p in paths if _normalize(p)})
    normalized_risks = sorted({r.strip().lower() for r in semantic_risks if r.strip()})

    level = 1
    reasons: list[str] = []
    skills: set[str] = {"independent-review"}
    prd_sections: set[str] = set()
    lesson_tags: set[str] = set()
    unknown_paths: list[str] = []
    policy_change = False

    if not normalized_paths:
        level = 3
        reasons.append("empty or ambiguous path list escalates to Level 3")

    for path in normalized_paths:
        if _any_match(path, POLICY_FILES):
            policy_change = True

        matched_critical = False
        for rule_name, patterns, rule_skills, rule_prd, rule_tags in CRITICAL_RULES:
            if _any_match(path, patterns):
                matched_critical = True
                level = max(level, 3)
                reasons.append(f"{path} matches critical rule '{rule_name}'")
                skills.update(rule_skills)
                prd_sections.update(rule_prd)
                lesson_tags.update(rule_tags)

        if matched_critical:
            if path.startswith("src/client/") or path.startswith("e2e/"):
                skills.add("frontend-concurrency")
                lesson_tags.add("frontend")
            continue

        if _any_match(path, LEVEL_1_PATTERNS):
            reasons.append(f"{path} matches low-risk documentation rule")
            continue

        if _any_match(path, LEVEL_2_PATTERNS):
            level = max(level, 2)
            reasons.append(f"{path} matches standard application rule")
            if path.startswith("src/client/") or path.startswith("e2e/"):
                skills.add("frontend-concurrency")
                lesson_tags.add("frontend")
                prd_sections.add("§3-§4 relevant feature")
            elif path.startswith("src/server/") or path.startswith("src/shared/"):
                prd_sections.add("§3-§7 relevant feature & invariants")
            continue

        unknown_paths.append(path)
        level = 3
        reasons.append(f"{path} is unknown/unclassified and escalates to Level 3")

    for risk in normalized_risks:
        if risk not in SEMANTIC_RISK_SKILLS:
            level = 3
            reasons.append(f"unknown semantic risk '{risk}' escalates to Level 3")
            continue
        level = 3
        reasons.append(f"semantic escalation '{risk}'")
        skills.update(SEMANTIC_RISK_SKILLS[risk])

    load_design, design_reason = _should_load_frontend_design(normalized_paths, explicit_design=design)
    if load_design and design_reason:
        skills.add("frontend-design")
        reasons.append(design_reason)

    if policy_change:
        guidance = (
            "Review under previously approved policy (not proposed changes); "
            "human approval is required to relax policy. Full diff, exact base/head SHA, "
            "fresh independent verdict, and required CI remain mandatory."
        )
    elif level == 3:
        guidance = (
            "Critical review depth: inspect full diff, invariants, failure/concurrency/security "
            "edges, and rerun affected checks. Exact base/head SHA, fresh independent verdict, "
            "and required CI are mandatory."
        )
    elif level == 2:
        guidance = (
            "Standard review depth: inspect diff against acceptance criteria, edge cases, and "
            "relevant tests. Focused re-review allowed after fixes while re-evaluating full scope, "
            "exact base/head SHA, and fresh independent verdict."
        )
    else:
        guidance = (
            "Low-risk review depth: verify factual accuracy, links, and that no policy or "
            "executable behavior changed unexpectedly. Independent verdict and CI remain mandatory."
        )

    return RoutingResult(
        level=level,
        label=LEVEL_LABELS[level],
        reasons=reasons,
        skills=sorted(skills),
        prd_sections=sorted(prd_sections),
        lesson_tags=sorted(lesson_tags),
        policy_change=policy_change,
        unknown_paths=unknown_paths,
        semantic_risks=normalized_risks,
        review_guidance=guidance,
        paths=normalized_paths,
    )


def _git_diff_paths(diff_range: str) -> list[str]:
    completed = subprocess.run(
        ["git", "-c", "core.quotepath=false", "diff", "--name-only", "--no-renames", diff_range, "--"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
    )
    return [line.strip() for line in completed.stdout.splitlines() if line.strip()]


def format_text(result: RoutingResult) -> str:
    lines = [
        f"Review Risk: {result.label}",
        f"Policy Change: {'YES' if result.policy_change else 'NO'}",
        f"Skills: {', '.join(result.skills)}",
        f"PRD Sections: {', '.join(result.prd_sections) if result.prd_sections else 'none required (expand if ambiguous)'}",
        f"Lesson Tags: {', '.join(result.lesson_tags) if result.lesson_tags else 'none required'}",
        f"Guidance: {result.review_guidance}",
    ]
    if result.unknown_paths:
        lines.append(f"Unknown Escalated Paths: {', '.join(result.unknown_paths)}")
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Deterministically classify review risk and select minimal required skills."
    )
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--paths", nargs="*", help="Explicit changed repository-relative paths.")
    source.add_argument("--diff-range", help="Git diff range, e.g. BASE..HEAD.")
    parser.add_argument(
        "--semantic-risk",
        action="append",
        default=[],
        help="Escalate for semantic risk (auth, security, authorization, money, ledger, migration, concurrency, policy).",
    )
    parser.add_argument(
        "--design",
        action="store_true",
        help="Explicitly include the frontend-design skill for intentional single-file visual/layout/UX redesigns without escalating risk level.",
    )
    parser.add_argument("--json", action="store_true", help="Emit structured JSON output.")
    args = parser.parse_args(argv)

    paths = _git_diff_paths(args.diff_range) if args.diff_range else (args.paths or [])
    result = route_changes(paths, semantic_risks=args.semantic_risk, design=args.design)
    if args.json:
        print(json.dumps(asdict(result), indent=2))
    else:
        print(format_text(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
