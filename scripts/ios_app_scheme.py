#!/usr/bin/env python3
"""Pick the application scheme from an Xcode workspace.

`xcodebuild -list` on a CocoaPods workspace reports both the app's own scheme
and every Pods scheme (EXApplication, React-Core, ...). Building a Pods scheme
compiles the dependencies but produces no .app bundle, which is a silent
failure for a "did the app compile" check.

The app name in this repository is "</recode>", which is not a valid
identifier, so the scheme cannot be hardcoded. This script reads the app's own
.xcodeproj, extracts the target names it declares, and returns the scheme that
matches one of them. If no scheme matches, it falls back to the first scheme
that is not a known Pods scheme.

Usage:
    xcodebuild -workspace ios/recode.xcworkspace -list -json \
        | python3 scripts/ios_app_scheme.py ios/recode.xcodeproj

Exits non-zero with a diagnostic on stderr when no application scheme is found.
"""

from __future__ import annotations

import json
import os
import re
import sys

# Prefixes used by CocoaPods-generated schemes. A scheme starting with one of
# these is a dependency, not the application.
PODS_PREFIXES = (
    "EX",
    "React",
    "RCT",
    "Yoga",
    "FBLazy",
    "hermes",
    "ExpoModules",
)

TARGET_NAME_RE = re.compile(r"name = ([A-Za-z0-9_.-]+);")


def declared_targets(project_path: str) -> set[str]:
    """Return the target names declared by the app's project.pbxproj."""
    pbx = os.path.join(project_path, "project.pbxproj")
    try:
        with open(pbx, encoding="utf-8", errors="replace") as handle:
            text = handle.read()
    except OSError:
        return set()
    return set(TARGET_NAME_RE.findall(text))


def choose_scheme(schemes: list[str], targets: set[str]) -> str | None:
    """Return the application scheme, or None when none can be identified."""
    for scheme in schemes:
        if scheme in targets:
            return scheme
    for scheme in schemes:
        if not scheme.startswith(PODS_PREFIXES):
            return scheme
    return None


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: ios_app_scheme.py <path/to/App.xcodeproj>", file=sys.stderr)
        return 2

    project_path = argv[1]
    try:
        payload = json.load(sys.stdin)
    except json.JSONDecodeError as exc:
        print(f"could not parse xcodebuild -list -json: {exc}", file=sys.stderr)
        return 1

    workspace = payload.get("workspace") or {}
    schemes = workspace.get("schemes") or []
    if not schemes:
        print("xcodebuild reported no schemes for this workspace", file=sys.stderr)
        return 1

    scheme = choose_scheme(schemes, declared_targets(project_path))
    if scheme is None:
        print(
            "no application scheme found; schemes were: " + ", ".join(schemes),
            file=sys.stderr,
        )
        return 1

    print(scheme)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
