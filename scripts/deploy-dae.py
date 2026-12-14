#!/usr/bin/env python3
"""Publish the approved CRS main commit via the DAE wrapper (read-only by default)."""

import argparse
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
from pathlib import Path

IMAGE = "xupeng/claude-relay-service"
WRAPPER = "xupeng/crs"


def _output(*command: str) -> str:
    return subprocess.check_output(command, text=True).strip()


def _check_head(branch: str, commit: str) -> None:
    if _output("git", "branch", "--show-current") != branch or _output(
        "git", "status", "--porcelain"
    ):
        sys.exit(f"Expected a clean {branch} checkout")
    if (
        _output("git", "rev-parse", "HEAD") != commit
        or _output("git", "ls-remote", "--symref", "origin", "HEAD")
        != f"ref: refs/heads/{branch}\tHEAD\n{commit}\tHEAD"
    ):
        sys.exit(f"HEAD and remote default branch must both match {branch}@{commit}")


def _online(deployer: list[str], commit: str) -> dict:
    plan = json.loads(_output(*deployer, "--commit", commit))
    state = plan["online_now"]
    if (
        plan["appname"] != "crs"
        or state["stage"] != "stage2"
        or state["status"] != "succeed"
        or state["percent"] != 100
        or not state["deploy_id"]
        or state["commit"] != commit
    ):
        sys.exit(f"Expected crs stage2 at {commit}, got {state}")
    return state


def _build(source: Path, commit: str, tag: str, tmp: Path) -> str:
    archive = tmp / "source.tar"
    metadata = tmp / "build.json"
    subprocess.run(["git", "archive", "-o", archive, commit], cwd=source, check=True)
    with archive.open("rb") as context:
        subprocess.run(
            [
                "docker",
                "buildx",
                "build",
                "--platform",
                "linux/amd64",
                "--tag",
                tag,
                "--label",
                f"org.opencontainers.image.revision={commit}",
                "--metadata-file",
                metadata,
                "--push",
                "-",
            ],
            stdin=context,
            check=True,
        )
    digest = json.loads(metadata.read_text())["containerimage.digest"]
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        sys.exit("Invalid image digest")
    return f"{tag}@{digest}"


def main() -> None:
    """Validate the release plan and optionally publish it, failing on any drift."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wrapper", required=True, help="DAE wrapper SSH URL")
    parser.add_argument("--deployer", required=True, type=Path, help="deploy_stage2.py")
    parser.add_argument("--health", required=True, help="CRS health URL")
    parser.add_argument(
        "--deploy", action="store_true", help="Push and deploy to stage2"
    )
    args = parser.parse_args()
    commit = os.environ.get("METIS_DEPLOY_COMMIT", "")
    if os.environ.get("METIS_DEPLOY_ENV") != "production" or not re.fullmatch(
        r"[0-9a-f]{40}", commit
    ):
        sys.exit("Expected METIS_DEPLOY_ENV=production and full METIS_DEPLOY_COMMIT")
    if _output("git", "remote", "get-url", "origin").removesuffix(".git") not in {
        f"git@github.com:{IMAGE}",
        f"https://github.com/{IMAGE}",
    }:
        sys.exit("Unexpected source origin")
    if not re.fullmatch(rf"git@[\w.-]+:{WRAPPER}\.git", args.wrapper):
        sys.exit("Unexpected wrapper URL")
    if not re.fullmatch(r"https://[\w.-]+/health", args.health):
        sys.exit("Expected an HTTPS /health URL")
    _check_head("main", commit)
    source = Path.cwd()
    deployer = [
        sys.executable,
        str(args.deployer.resolve(strict=True)),
        "--repo",
        WRAPPER,
    ]
    with tempfile.TemporaryDirectory() as directory:
        tmp = Path(directory)
        wrapper = tmp / "wrapper"
        subprocess.run(["git", "clone", "--quiet", args.wrapper, wrapper], check=True)
        os.chdir(wrapper)
        baseline = _output("git", "rev-parse", "HEAD")
        _check_head("master", baseline)
        if (
            _output("git", "remote", "get-url", "--push", "--all", "origin")
            != args.wrapper
        ):
            sys.exit("Unexpected wrapper push destination")
        previous = _online(deployer, baseline)
        print("Rollback:", previous, flush=True)
        dockerfile = Path("Dockerfile")
        lines = dockerfile.read_text().splitlines(keepends=True)
        if (
            not lines[0].startswith("# CRS version: ")
            or not lines[1].startswith(f"ARG CRS_IMAGE={IMAGE}:")
            or lines[2].strip() != "FROM ${CRS_IMAGE}"
        ):
            sys.exit("Unexpected wrapper Dockerfile")
        tag = f"{IMAGE}:sha-{commit}-{secrets.token_hex(6)}"
        print(
            f"{commit} → {tag} (linux/amd64) → {WRAPPER} master → crs stage2",
            flush=True,
        )
        if not args.deploy:
            return

        image = _build(source, commit, tag, tmp)
        os.chdir(source)
        _check_head("main", commit)
        os.chdir(wrapper)
        lines[:2] = [f"# CRS version: {commit}\n", f"ARG CRS_IMAGE={image}\n"]
        dockerfile.write_text("".join(lines))
        subprocess.run(
            [
                "git",
                "commit",
                "-m",
                f"chore: 更新 CRS 镜像至 {image}",
                "--",
                "Dockerfile",
            ],
            check=True,
        )
        target = _output("git", "rev-parse", "HEAD")
        print(f"{image} → {target}", flush=True)
        if _online(deployer, baseline) != previous:
            sys.exit("Deployment changed during build")
        subprocess.run(["git", "push", "origin", "HEAD:refs/heads/master"], check=True)
        _check_head("master", target)
        # Trigger by branch, then let the deployer wait for this exact commit's CI.
        subprocess.run(
            ["dae", "ci", "trigger", WRAPPER, "--branch", "master", "--all"], check=True
        )
        subprocess.run([*deployer, "--commit", target, "--deploy"], check=True)
        current = _online(deployer, target)
        if current["deploy_id"] == previous["deploy_id"]:
            sys.exit("Deployment ID did not change")
        health = json.loads(_output("curl", "-fsS", "--max-time", "20", args.health))
        if health["status"] != "healthy" or health["service"] != "claude-relay-service":
            sys.exit("CRS health check failed")
        print("Released:", current)


if __name__ == "__main__":
    main()
