# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.

from pathlib import Path

from sift.models import Assertion, AssertionType, AssertionVerdict, EvalCase
from sift.scoring.programmatic import ExecutionEvidence, ProgrammaticChecker
import pytest


def run_assertion(checker, atype, params, output_dir, context):
    eval_case = EvalCase(
        id=1,
        prompt="Regression for deterministic file assertions",
        assertions=[Assertion(name="file assertion", type=atype, params=params)],
    )
    result = checker.check(eval_case, output_dir, ExecutionEvidence(**context))[0]
    return result.verdict, result.evidence


@pytest.mark.parametrize(
    "atype",
    [
        AssertionType.CONTAINS_PATTERN,
        AssertionType.NOT_CONTAINS,
        AssertionType.LINE_COUNT,
    ],
)
def test_explicit_missing_path_cannot_pass(tmp_path, atype):
    (tmp_path / "unrelated.txt").write_text("approved\n", encoding="utf-8")
    params = {
        "path": "missing.txt",
        "pattern": "absent" if atype == AssertionType.NOT_CONTAINS else "approved",
        "min": 1,
    }
    verdict, _ = run_assertion(
        ProgrammaticChecker(), atype, params, tmp_path, {"transcript": "approved"}
    )
    assert verdict == AssertionVerdict.FAIL


def test_directory_scope_does_not_include_siblings(tmp_path):
    (tmp_path / "selected").mkdir()
    (tmp_path / "selected" / "answer.txt").write_text("one\n", encoding="utf-8")
    (tmp_path / "sibling.txt").write_text("forbidden\nextra\n", encoding="utf-8")
    checker = ProgrammaticChecker()
    for atype, params, expected in [
        (
            AssertionType.CONTAINS_PATTERN,
            {"path": "selected", "pattern": "forbidden"},
            AssertionVerdict.FAIL,
        ),
        (
            AssertionType.NOT_CONTAINS,
            {"path": "selected", "pattern": "forbidden"},
            AssertionVerdict.PASS,
        ),
        (
            AssertionType.LINE_COUNT,
            {"path": "selected", "min": 1, "max": 1},
            AssertionVerdict.PASS,
        ),
    ]:
        verdict, _ = run_assertion(checker, atype, params, tmp_path, {})
        assert verdict == expected


def test_explicit_directory_cannot_fall_back_to_transcript(tmp_path):
    (tmp_path / "selected").mkdir()
    verdict, _ = run_assertion(
        ProgrammaticChecker(),
        AssertionType.CONTAINS_PATTERN,
        {"path": "selected", "pattern": "approved"},
        tmp_path,
        {"transcript": "approved"},
    )
    assert verdict == AssertionVerdict.FAIL


def test_no_path_retains_whole_directory_and_transcript_fallback(tmp_path):
    checker = ProgrammaticChecker()
    verdict, _ = run_assertion(
        checker,
        AssertionType.CONTAINS_PATTERN,
        {"pattern": "approved"},
        tmp_path,
        {"transcript": "approved"},
    )
    assert verdict == AssertionVerdict.PASS
    (tmp_path / "answer.txt").write_text("approved\n", encoding="utf-8")
    verdict, _ = run_assertion(
        checker, AssertionType.CONTAINS_PATTERN, {"pattern": "approved"}, tmp_path, {}
    )
    assert verdict == AssertionVerdict.PASS


def _scoped_case(atype, filepath):
    return EvalCase(
        id=1,
        prompt="check scoped synthetic files",
        assertions=[
            Assertion(
                name="scoped check",
                type=atype,
                params={
                    "path": filepath,
                    "pattern": "forbidden",
                    "min": 1,
                    "max": 1,
                },
            ),
            Assertion(
                name="later valid artifact",
                type=AssertionType.FILE_EXISTS,
                params={"filename": "selected/inside.txt"},
            ),
        ],
    )


@pytest.mark.parametrize(
    "atype",
    [
        AssertionType.CONTAINS_PATTERN,
        AssertionType.NOT_CONTAINS,
        AssertionType.LINE_COUNT,
    ],
)
@pytest.mark.parametrize(
    "mode",
    [
        "absolute_dir",
        "absolute_file",
        "parent_dir",
        "parent_file",
        "symlink_dir",
        "symlink_file",
        "nested_external_file",
        "normalized_inside",
    ],
)
def test_scoped_assertions_never_read_files_outside_output_directory(
    tmp_path, monkeypatch, atype, mode
):
    output = tmp_path / "output"
    selected = output / "selected"
    selected.mkdir(parents=True)
    (selected / "inside.txt").write_text("insideonly\n")
    outside = tmp_path / "outside"
    outside.mkdir()
    outside_file = outside / "external.txt"
    outside_file.write_text("forbidden\nextra\n")
    paths = {
        "absolute_dir": str(outside),
        "absolute_file": str(outside_file),
        "parent_dir": "../outside",
        "parent_file": "../outside/external.txt",
        "symlink_dir": "linked",
        "symlink_file": "linked-file",
        "nested_external_file": "selected",
        "normalized_inside": "selected/../selected",
    }
    (output / "linked").symlink_to(outside, target_is_directory=True)
    (output / "linked-file").symlink_to(outside_file)
    if mode == "nested_external_file":
        (selected / "linked-child").symlink_to(outside_file)
    reads = []
    original_read_text = Path.read_text

    def track_read_text(path, *args, **kwargs):
        reads.append(path.resolve())
        return original_read_text(path, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", track_read_text)
    case = _scoped_case(atype, paths[mode])
    results = ProgrammaticChecker().check(case, output, ExecutionEvidence())
    assert all(path.is_relative_to(output.resolve()) for path in reads), reads
    assert len(results) == 2
    assert results[1].verdict == AssertionVerdict.PASS
    if mode == "normalized_inside":
        expected = (
            AssertionVerdict.FAIL
            if atype == AssertionType.CONTAINS_PATTERN
            else AssertionVerdict.PASS
        )
        assert results[0].verdict == expected
    else:
        assert results[0].verdict == AssertionVerdict.ERROR
        assert "outside output directory" in results[0].evidence
