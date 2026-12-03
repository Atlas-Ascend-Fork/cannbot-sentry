# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.

"""Omitted Tier3 entries are unassessed, rather than negative judgments."""

import json
from unittest.mock import patch

import pytest

from sift.models import Assertion, AssertionTier, AssertionType, AssertionVerdict
from sift.scoring.llm_grader import LLMGrader


def assertions():
    return [
        Assertion(
            name=f"criterion {i}",
            type=AssertionType.LLM_GRADE,
            tier=AssertionTier.TIER3,
        )
        for i in range(2)
    ]


@pytest.mark.parametrize(
    "items,missing",
    [
        ([{"index": 0, "verdict": "PASS", "evidence": "quote"}], [1]),
        ([{"index": 1, "verdict": "FAIL", "evidence": "absent"}], [0]),
        ([{"index": 5, "verdict": "PASS", "evidence": "out of range"}], [0, 1]),
        (["invalid entry"], [0, 1]),
    ],
)
def test_missing_entries_are_unevaluated(tmp_path, items, missing):
    with patch(
        "sift.scoring.client.call_llm_with_retry", return_value=json.dumps(items)
    ):
        results = LLMGrader().grade_tier3(assertions(), "t", tmp_path)
    for index in missing:
        assert results[index].verdict == AssertionVerdict.UNEVAL
        assert not results[index].passed
        assert results[index].evidence


def test_explicit_verdicts_are_preserved(tmp_path):
    response = json.dumps(
        [
            {"index": 0, "verdict": "PASS", "evidence": "quote"},
            {"index": 1, "verdict": "FAIL", "evidence": "absent"},
        ]
    )
    with patch("sift.scoring.client.call_llm_with_retry", return_value=response):
        results = LLMGrader().grade_tier3(assertions(), "t", tmp_path)
    assert [item.verdict for item in results] == [
        AssertionVerdict.PASS,
        AssertionVerdict.FAIL,
    ]


def test_empty_array_remains_unevaluated(tmp_path):
    with patch("sift.scoring.client.call_llm_with_retry", return_value="[]"):
        results = LLMGrader().grade_tier3(assertions(), "t", tmp_path)
    assert all(item.verdict == AssertionVerdict.UNEVAL for item in results)


@pytest.mark.parametrize(
    "verdict_fields",
    [
        {},
        {"verdict": None},
        {"verdict": 123},
        {"verdict": []},
        {"verdict": {}},
        {"verdict": "UNKNOWN"},
        {"verdict": ""},
    ],
)
def test_missing_or_malformed_verdict_keeps_other_valid_grade(tmp_path, verdict_fields):
    response = [
        {"index": 0, "evidence": "unassessed fixture", **verdict_fields},
        {"index": 1, "verdict": "PASS", "evidence": "valid fixture quote"},
    ]
    with patch(
        "sift.scoring.client.call_llm_with_retry", return_value=json.dumps(response)
    ):
        results = LLMGrader().grade_tier3(assertions(), "t", tmp_path)
    assert [item.verdict for item in results] == [
        AssertionVerdict.UNEVAL,
        AssertionVerdict.PASS,
    ]
    assert not results[0].passed
    assert results[1].passed
    assert results[0].evidence
