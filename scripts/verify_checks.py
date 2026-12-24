"""Concise deterministic verification wrapper around existing repository checks."""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Sequence

ROOT = Path(__file__).resolve().parents[1]


def _npm_bin() -> str:
    if os.name == "nt":
        return shutil.which("npm.cmd") or "npm.cmd"
    return shutil.which("npm") or "npm"


def _python_bin() -> str:
    return sys.executable


def build_commands(steps: Sequence[str]) -> list[tuple[str, list[str]]]:
    npm = _npm_bin()
    py = _python_bin()
    catalog: dict[str, list[str]] = {
        "lint": [npm, "run", "lint"],
        "typecheck": [npm, "run", "typecheck"],
        "test": [npm, "test"],
        "test:integration": [npm, "run", "test:integration"],
        "test:e2e": [npm, "run", "test:e2e"],
        "build": [npm, "run", "build"],
        "audit": [npm, "audit", "--audit-level=moderate"],
        "workflow": [py, "scripts/verify_workflow.py"],
        "unittest": [py, "-m", "unittest", "discover", "-s", "scripts", "-p", "test_*.py"],
    }
    selected: list[tuple[str, list[str]]] = []
    for step in steps:
        if step not in catalog:
            raise ValueError(f"Unknown verification step: {step}")
        selected.append((step, catalog[step]))
    return selected


def run_steps(
    commands: Sequence[tuple[str, list[str]]],
    *,
    cwd: Path = ROOT,
    verbose: bool = False,
    metrics_file: Path | None = None,
    skills_loaded: Sequence[str] = (),
) -> int:
    started = time.monotonic()
    records: list[dict[str, object]] = []
    failed = 0
    total_output_bytes = 0

    for name, cmd in commands:
        step_start = time.monotonic()
        completed = subprocess.run(
            cmd,
            cwd=cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        duration = round(time.monotonic() - step_start, 2)
        combined = (completed.stdout or "") + (completed.stderr or "")
        total_output_bytes += len(combined.encode("utf-8"))
        ok = completed.returncode == 0
        status = "PASS" if ok else "FAIL"
        print(f"[{status}] {name} ({duration:.2f}s)")
        if not ok or verbose:
            if completed.stdout:
                print(completed.stdout.rstrip())
            if completed.stderr:
                print(completed.stderr.rstrip(), file=sys.stderr)
        records.append({
            "step": name,
            "ok": ok,
            "returncode": completed.returncode,
            "duration_seconds": duration,
            "output_bytes": len(combined.encode("utf-8")),
        })
        if not ok:
            failed += 1

    total_duration = round(time.monotonic() - started, 2)
    summary = {
        "passed": len(records) - failed,
        "failed": failed,
        "total_duration_seconds": total_duration,
        "raw_output_bytes": total_output_bytes,
        "skills_loaded": list(skills_loaded),
        # Explicitly null unless an agent/runtime exposes real measured token usage.
        "token_usage": None,
        "steps": records,
    }
    if metrics_file is not None:
        metrics_file.parent.mkdir(parents=True, exist_ok=True)
        metrics_file.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")

    print(
        f"SUMMARY: {summary['passed']} passed, {summary['failed']} failed, "
        f"{total_duration:.2f}s, {total_output_bytes} raw bytes suppressed/captured"
    )
    return 1 if failed else 0


DEFAULT_STEPS = ("lint", "typecheck", "workflow", "unittest")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run repository verification steps with concise pass output and full failure logs."
    )
    parser.add_argument(
        "--steps",
        nargs="+",
        default=list(DEFAULT_STEPS),
        help="Steps to run (lint, typecheck, test, test:integration, test:e2e, build, audit, workflow, unittest).",
    )
    parser.add_argument("--verbose", action="store_true", help="Print full output even for passing steps.")
    parser.add_argument("--metrics-file", type=Path, help="Optional JSON path for non-sensitive run metrics.")
    parser.add_argument("--skills-loaded", nargs="*", default=[], help="Optional skill names loaded for metrics.")
    args = parser.parse_args(argv)

    commands = build_commands(args.steps)
    return run_steps(
        commands,
        verbose=args.verbose,
        metrics_file=args.metrics_file,
        skills_loaded=args.skills_loaded,
    )


if __name__ == "__main__":
    sys.exit(main())
