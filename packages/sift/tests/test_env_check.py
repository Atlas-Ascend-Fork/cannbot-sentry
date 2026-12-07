# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.

"""Tests for sift.env_check binary availability detection."""

from __future__ import annotations

import unittest
from unittest.mock import patch

from sift.env_check import _check_available


class TestEnvCheckAvailability(unittest.TestCase):
    def test_python_falls_back_to_find_python_when_which_fails(self):
        with (
            patch("sift.env_check.shutil.which", return_value=None),
            patch(
                "sift.env_check._find_python", return_value=["/opt/bin/python3.11"]
            ) as mock_find,
        ):
            self.assertTrue(_check_available("python"))
            mock_find.assert_called_once()

    def test_python_returns_false_when_no_candidates_found(self):
        with (
            patch("sift.env_check.shutil.which", return_value=None),
            patch("sift.env_check._find_python", return_value=[]),
        ):
            self.assertFalse(_check_available("python"))

    def test_non_python_tool_returns_false_without_python_fallback(self):
        with (
            patch("sift.env_check.shutil.which", return_value=None),
            patch(
                "sift.env_check._find_python", return_value=["/opt/bin/python3.11"]
            ) as mock_find,
        ):
            self.assertFalse(_check_available("docker"))
            mock_find.assert_not_called()


if __name__ == "__main__":
    unittest.main()
