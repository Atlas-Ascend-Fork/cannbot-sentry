# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.


"""Semantically invalid JSON must not become a successful comparison tie."""

import json
import random
from unittest.mock import patch

import pytest

from sift.execution.comparison_suite import ComparisonInputs, _compare_with_retry
from sift.scoring.comparator import BlindComparator
from sift.scoring.results import parse_comparison_result


@pytest.mark.parametrize(
    "data", [{}, {"reasoning": "no verdict"}, {"winner": ""}, {"winner": "MAYBE"}]
)
def test_missing_or_unknown_winner_is_failed(data):
    result = parse_comparison_result(json.dumps(data))
    assert result.failed
    assert result.winner == "TIE"


@pytest.mark.parametrize(
    "winner", ["A", "B", "TIE", " a ", "a", "b", "tie", " A ", " B ", " tie "]
)
def test_valid_position_verdict_still_succeeds(winner):
    result = parse_comparison_result(
        json.dumps({"winner": winner, "reasoning": "evidence"})
    )
    assert not result.failed
    assert result.winner == winner.strip().upper()


def test_invalid_json_verdict_reaches_pair_retry():
    comparator = BlindComparator(rng=random.Random(0))
    responses = ["{}", '{"winner":"A","reasoning":"valid second attempt"}']
    with (
        patch(
            "sift.scoring.client.call_llm_with_retry", side_effect=responses
        ) as calls,
        patch("sift.execution.comparison_suite.time.sleep"),
    ):
        result = _compare_with_retry(
            comparator,
            ComparisonInputs(output_a="a", output_b="b", eval_prompt="p"),
            max_retries=2,
        )
    assert calls.call_count == 2
    assert result is not None
    assert result.reasoning == "valid second attempt"
    assert not result.failed
