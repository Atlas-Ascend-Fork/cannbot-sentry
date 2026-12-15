# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.

import json
import re

from typer.testing import CliRunner

from sift.cli.main import app


def _benchmark(rate):
    return json.dumps(
        {"runs": [], "run_summary": {"v1": {"pass_rate_programmatic": {"mean": rate}}}}
    )


def test_previous_file_overrides_archived_benchmark(tmp_path):
    (tmp_path / "benchmark.json").write_text(_benchmark(0.8), encoding="utf-8")
    archive = tmp_path / "previous"
    archive.mkdir()
    (archive / "benchmark.json").write_text(_benchmark(0.9), encoding="utf-8")
    selected = tmp_path / "selected.json"
    selected.write_text(_benchmark(0.6), encoding="utf-8")

    result = CliRunner().invoke(app, ["report", str(tmp_path), "--previous", str(selected)])
    assert result.exit_code == 0
    html = (tmp_path / "report.html").read_text(encoding="utf-8")
    match = re.search(r"const EMBEDDED_DATA\s*=\s*", html)
    data, _ = json.JSONDecoder().raw_decode(html[match.end():])
    side = data["previous_delta"]["sides"][0]
    assert side["prev_prog"] == 60
    assert side["d_prog"] == 20
