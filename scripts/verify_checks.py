"""Concise deterministic verification wrapper around existing repository checks."""
from __future__ import annotations

import argparse
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, Mapping, Sequence

ROOT = Path(__file__).resolve().parents[1]


def _npm_bin() -> str:
    if os.name == "nt":
        return shutil.which("npm.cmd") or "npm.cmd"
    return shutil.which("npm") or "npm"


def _python_bin() -> str:
    return sys.executable


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@contextmanager
def disposable_postgres(
    *,
    image: str = "postgres:17",
    ready_timeout_seconds: float = 30.0,
) -> Iterator[str]:
    """Run a temporary loopback-bound PostgreSQL container and always stop it on exit."""
    docker = shutil.which("docker")
    if not docker:
        raise RuntimeError("Docker CLI not found; install Docker or set DATABASE_URL explicitly.")
    port = _free_loopback_port()
    name = f"octo-verify-db-{secrets.token_hex(4)}"
    run_cmd = [
        docker,
        "run",
        "-d",
        "--rm",
        "--name",
        name,
        "-e",
        "POSTGRES_USER=test",
        "-e",
        "POSTGRES_PASSWORD=test",
        "-e",
        "POSTGRES_DB=group_purchasing_test",
        "-p",
        f"127.0.0.1:{port}:5432",
        image,
    ]
    started = subprocess.run(run_cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if started.returncode != 0:
        detail = (started.stderr or started.stdout or "").strip()
        raise RuntimeError(f"Failed to start disposable PostgreSQL container: {detail}")
    try:
        deadline = time.monotonic() + ready_timeout_seconds
        ready_cmd = [docker, "exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "test", "-d", "group_purchasing_test"]
        while True:
            check = subprocess.run(ready_cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
            if check.returncode == 0:
                break
            if time.monotonic() >= deadline:
                raise RuntimeError(f"Disposable PostgreSQL container {name} did not become ready within {ready_timeout_seconds:.0f}s.")
            time.sleep(0.5)
        yield f"postgresql://test:test@127.0.0.1:{port}/group_purchasing_test"
    finally:
        stopped = subprocess.run([docker, "stop", name], capture_output=True, text=True, encoding="utf-8", errors="replace")
        if stopped.returncode != 0:
            detail = (stopped.stderr or stopped.stdout or "").strip()
            print(f"WARNING: failed to stop disposable container {name}: {detail}", file=sys.stderr)


def build_commands(steps: Sequence[str], *, e2e_args: Sequence[str] = ()) -> list[tuple[str, list[str]]]:
    npm = _npm_bin()
    py = _python_bin()
    catalog: dict[str, list[str]] = {
        "lint": [npm, "run", "lint"],
        "typecheck": [npm, "run", "typecheck"],
        "db:migrate": [npm, "run", "db:migrate"],
        "test": [npm, "test"],
        "test:integration": [npm, "run", "test:integration"],
        "test:e2e": [npm, "run", "test:e2e:browser", *(["--", *e2e_args] if e2e_args else [])],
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
    env: Mapping[str, str] | None = None,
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
            env=dict(env) if env is not None else None,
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
            if name == "db:migrate":
                break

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
        help="Steps to run (lint, typecheck, db:migrate, test, test:integration, test:e2e, build, audit, workflow, unittest).",
    )
    parser.add_argument(
        "--with-db",
        action="store_true",
        help="Start a disposable loopback postgres:17 Docker container, prepend db:migrate, and remove it on exit.",
    )
    parser.add_argument("--with-db-if-unset", action="store_true",
                        help="Start a disposable test database only when DATABASE_URL is unset.")
    parser.add_argument("--verbose", action="store_true", help="Print full output even for passing steps.")
    parser.add_argument("--e2e-args", nargs=argparse.REMAINDER, default=[], help="Arguments forwarded to Playwright when test:e2e is selected.")
    parser.add_argument("--metrics-file", type=Path, help="Optional JSON path for non-sensitive run metrics.")
    parser.add_argument("--skills-loaded", nargs="*", default=[], help="Optional skill names loaded for metrics.")
    args = parser.parse_args(argv)

    use_disposable_db = args.with_db or (args.with_db_if_unset and not os.environ.get("DATABASE_URL", "").strip())
    steps = list(args.steps)
    if use_disposable_db:
        steps = ["db:migrate", *(step for step in steps if step != "db:migrate")]
    commands = build_commands(steps, e2e_args=args.e2e_args)
    if use_disposable_db:
        with disposable_postgres() as database_url:
            return run_steps(
                commands,
                env={**os.environ, "DATABASE_URL": database_url},
                verbose=args.verbose,
                metrics_file=args.metrics_file,
                skills_loaded=args.skills_loaded,
            )
    return run_steps(
        commands,
        verbose=args.verbose,
        metrics_file=args.metrics_file,
        skills_loaded=args.skills_loaded,
    )


if __name__ == "__main__":
    sys.exit(main())
