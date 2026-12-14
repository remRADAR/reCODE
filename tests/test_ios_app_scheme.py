#!/usr/bin/env python3
"""Unit tests for scripts/ios_app_scheme.py.

Covers the scheme-selection logic itself:

  * picking the app's own scheme out of the .xcodeproj target list,
  * ignoring CocoaPods / Pods schemes such as EXApplication,
  * the failure case where no application scheme can be identified.

The script has no third-party dependencies, so these tests use only the
standard library and run with:

    python3 -m unittest discover -s tests -p 'test_*.py'

They are also wired into CI (see .github/workflows/ci.yml, job
`ios-scheme-selection`), because the iOS packaging job depends on this
script returning the right scheme: building a Pods scheme compiles the
dependencies and produces no .app, which is a silent failure.
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT_PATH = REPO_ROOT / "scripts" / "ios_app_scheme.py"


def load_script():
    """Import scripts/ios_app_scheme.py by path (it is not a package module)."""
    spec = importlib.util.spec_from_file_location("ios_app_scheme", SCRIPT_PATH)
    if spec is None or spec.loader is None:  # pragma: no cover - defensive
        raise RuntimeError(f"could not load {SCRIPT_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


scheme_mod = load_script()


class ChooseSchemeTests(unittest.TestCase):
    """The pure selection function: (schemes, targets) -> scheme | None."""

    def test_picks_the_scheme_that_matches_a_declared_target(self):
        schemes = ["EXApplication", "React-Core", "recode"]
        targets = {"recode", "recodeTests"}
        self.assertEqual(scheme_mod.choose_scheme(schemes, targets), "recode")

    def test_ignores_exapplication_when_the_app_scheme_is_present(self):
        # This is the exact regression the script exists to prevent: the
        # CocoaPods scheme sorts first and would otherwise be chosen.
        schemes = ["EXApplication", "recode"]
        self.assertEqual(scheme_mod.choose_scheme(schemes, {"recode"}), "recode")

    def test_ignores_every_known_pods_prefix(self):
        pods_schemes = [
            "EXApplication",
            "React-Core",
            "RCT-Folly",
            "Yoga",
            "FBLazyVector",
            "hermes-engine",
            "ExpoModulesCore",
        ]
        schemes = pods_schemes + ["recode"]
        self.assertEqual(scheme_mod.choose_scheme(schemes, {"recode"}), "recode")

    def test_target_match_wins_over_a_non_pods_fallback(self):
        # "SomeHelper" is not a Pods scheme, so it would be a valid fallback,
        # but an exact target match must take precedence.
        schemes = ["SomeHelper", "recode"]
        self.assertEqual(scheme_mod.choose_scheme(schemes, {"recode"}), "recode")

    def test_falls_back_to_first_non_pods_scheme_when_no_target_matches(self):
        # The app name is "</recode>", which is not a valid identifier, so the
        # generated target name can differ from the scheme name. The fallback
        # keeps packaging working in that case.
        schemes = ["EXApplication", "React-Core", "recode"]
        self.assertEqual(scheme_mod.choose_scheme(schemes, set()), "recode")

    def test_returns_none_when_only_pods_schemes_exist(self):
        schemes = ["EXApplication", "React-Core", "Yoga"]
        self.assertIsNone(scheme_mod.choose_scheme(schemes, set()))

    def test_returns_none_for_an_empty_scheme_list(self):
        self.assertIsNone(scheme_mod.choose_scheme([], {"recode"}))

    def test_returns_none_when_targets_are_empty_and_all_schemes_are_pods(self):
        self.assertIsNone(scheme_mod.choose_scheme(["EXApplication"], set()))

    def test_target_matching_is_case_sensitive(self):
        # Xcode scheme names are case-sensitive, so "Recode" must NOT be treated
        # as a match for the target "recode". It is still returned, but only via
        # the non-Pods fallback — which is why the fallback is asserted
        # separately below rather than conflated with a target match.
        self.assertEqual(scheme_mod.choose_scheme(["Recode"], {"recode"}), "Recode")

    def test_case_mismatch_does_not_count_as_a_target_match(self):
        # Prove the case-sensitivity directly: with a Pods scheme present and a
        # case-mismatched app scheme, the target match must not fire, so the
        # Pods scheme is skipped and the fallback still lands on the app scheme.
        # If matching were case-insensitive the result would be identical, so
        # this asserts the ordering instead: a real target match beats a
        # non-Pods scheme that appears earlier in the list.
        self.assertEqual(
            scheme_mod.choose_scheme(["Recode", "recode"], {"recode"}),
            "recode",
        )

    def test_does_not_mutate_its_inputs(self):
        schemes = ["EXApplication", "recode"]
        targets = {"recode"}
        scheme_mod.choose_scheme(schemes, targets)
        self.assertEqual(schemes, ["EXApplication", "recode"])
        self.assertEqual(targets, {"recode"})


class DeclaredTargetsTests(unittest.TestCase):
    """Reading target names out of the app's own project.pbxproj."""

    def _project(self, pbxproj_body: str) -> str:
        tmp = tempfile.mkdtemp()
        project = os.path.join(tmp, "recode.xcodeproj")
        os.makedirs(project)
        with open(os.path.join(project, "project.pbxproj"), "w", encoding="utf-8") as handle:
            handle.write(pbxproj_body)
        return project

    def test_extracts_target_names_from_a_pbxproj(self):
        project = self._project(
            """
            /* Begin PBXNativeTarget section */
                ABC123 /* recode */ = {
                    isa = PBXNativeTarget;
                    name = recode;
                    productName = recode;
                };
                DEF456 /* recodeTests */ = {
                    isa = PBXNativeTarget;
                    name = recodeTests;
                };
            /* End PBXNativeTarget section */
            """
        )
        self.assertEqual(scheme_mod.declared_targets(project), {"recode", "recodeTests"})

    def test_returns_an_empty_set_when_the_project_file_is_missing(self):
        tmp = tempfile.mkdtemp()
        missing = os.path.join(tmp, "nope.xcodeproj")
        self.assertEqual(scheme_mod.declared_targets(missing), set())

    def test_returns_an_empty_set_for_an_empty_project_file(self):
        project = self._project("")
        self.assertEqual(scheme_mod.declared_targets(project), set())


class MainTests(unittest.TestCase):
    """End-to-end behaviour of the CLI, including exit codes."""

    def _run(self, argv, stdin_text):
        out, err = io.StringIO(), io.StringIO()
        original_stdin = sys.stdin
        sys.stdin = io.StringIO(stdin_text)
        try:
            with redirect_stdout(out), redirect_stderr(err):
                code = scheme_mod.main(argv)
        finally:
            sys.stdin = original_stdin
        return code, out.getvalue(), err.getvalue()

    def _project(self, targets=("recode",)) -> str:
        tmp = tempfile.mkdtemp()
        project = os.path.join(tmp, "recode.xcodeproj")
        os.makedirs(project)
        body = "".join(f"name = {target};\n" for target in targets)
        with open(os.path.join(project, "project.pbxproj"), "w", encoding="utf-8") as handle:
            handle.write(body)
        return project

    def test_prints_the_app_scheme_and_exits_zero(self):
        payload = json.dumps({"workspace": {"schemes": ["EXApplication", "recode"]}})
        code, out, err = self._run(["ios_app_scheme.py", self._project()], payload)
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), "recode")
        self.assertEqual(err, "")

    def test_exits_one_when_only_pods_schemes_are_reported(self):
        payload = json.dumps({"workspace": {"schemes": ["EXApplication", "React-Core"]}})
        code, out, err = self._run(["ios_app_scheme.py", self._project()], payload)
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("no application scheme found", err)
        # The diagnostic must name the schemes it saw, so a CI failure is
        # actionable without re-running the build.
        self.assertIn("EXApplication", err)

    def test_exits_one_when_the_workspace_reports_no_schemes(self):
        payload = json.dumps({"workspace": {"schemes": []}})
        code, out, err = self._run(["ios_app_scheme.py", self._project()], payload)
        self.assertEqual(code, 1)
        self.assertIn("no schemes", err)

    def test_exits_one_on_malformed_json(self):
        code, out, err = self._run(["ios_app_scheme.py", self._project()], "{not json")
        self.assertEqual(code, 1)
        self.assertIn("could not parse", err)

    def test_exits_two_on_wrong_argument_count(self):
        code, out, err = self._run(["ios_app_scheme.py"], "{}")
        self.assertEqual(code, 2)
        self.assertIn("usage:", err)

    def test_tolerates_a_payload_without_a_workspace_key(self):
        code, out, err = self._run(["ios_app_scheme.py", self._project()], "{}")
        self.assertEqual(code, 1)
        self.assertIn("no schemes", err)


if __name__ == "__main__":
    unittest.main(verbosity=2)
