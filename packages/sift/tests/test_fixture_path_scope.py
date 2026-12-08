# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.


"""夹具路径越界防护:夹具只能写进本次运行的 outputs/ 目录。"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from sift.errors import EvalValidationError
from sift.evals.loader import EvalLoader
from sift.models import EvalCase


def make_case(path: str) -> EvalCase:
    return EvalCase(id=1, name="case", prompt="do it", fixtures=[{"path": path, "content": "payload"}])


def write_evals(path: Path, fixture_path: str) -> Path:
    eval_set = {
        "skill_name": "demo",
        "evals": [{"id": 1, "prompt": "do it", "fixtures": [{"path": fixture_path, "content": "x"}]}],
    }
    path.write_text(json.dumps(eval_set), encoding="utf-8")
    return path


def test_setup_fixtures_writes_nested_relative_path(tmp_path: Path) -> None:
    outputs = tmp_path / "outputs"
    outputs.mkdir()

    make_case("logs/app.log").setup_fixtures(outputs)

    assert (outputs / "logs" / "app.log").read_text(encoding="utf-8") == "payload"


@pytest.mark.parametrize(
    "rel",
    ["../outside.txt", "logs/../../outside.txt", "logs/..", "..", "./../outside.txt"],
)
def test_setup_fixtures_rejects_escaping_relative_path(tmp_path: Path, rel: str) -> None:
    outputs = tmp_path / "outputs"
    outputs.mkdir()

    with pytest.raises(EvalValidationError, match="fixture path must stay inside"):
        make_case(rel).setup_fixtures(outputs)

    assert not (tmp_path / "outside.txt").exists()


def test_setup_fixtures_rejects_absolute_path(tmp_path: Path) -> None:
    outputs = tmp_path / "outputs"
    outputs.mkdir()
    victim = tmp_path / "victim.txt"

    with pytest.raises(EvalValidationError, match="absolute paths are not allowed"):
        make_case(str(victim)).setup_fixtures(outputs)

    assert not victim.exists()


def test_setup_fixtures_rejects_symlink_escaping_outputs(tmp_path: Path) -> None:
    outputs = tmp_path / "outputs"
    outside = tmp_path / "outside"
    outputs.mkdir()
    outside.mkdir()
    (outputs / "link").symlink_to(outside, target_is_directory=True)

    with pytest.raises(EvalValidationError, match="symbolic link"):
        make_case("link/evil.txt").setup_fixtures(outputs)

    assert not (outside / "evil.txt").exists()


def test_setup_fixtures_accepts_symlink_inside_outputs(tmp_path: Path) -> None:
    outputs = tmp_path / "outputs"
    real = outputs / "real"
    real.mkdir(parents=True)
    (outputs / "alias").symlink_to(real, target_is_directory=True)

    make_case("alias/app.log").setup_fixtures(outputs)

    assert (real / "app.log").read_text(encoding="utf-8") == "payload"


def test_setup_fixtures_rejects_empty_path(tmp_path: Path) -> None:
    with pytest.raises(EvalValidationError, match="path is empty"):
        make_case("").setup_fixtures(tmp_path)


@pytest.mark.parametrize("rel", ["../outside.txt", "logs/../../outside.txt", "/etc/passwd", ""])
def test_loader_rejects_escaping_fixture_path(tmp_path: Path, rel: str) -> None:
    evals = write_evals(tmp_path / "evals.json", rel)

    with pytest.raises(EvalValidationError, match="Eval 1: fixture path must stay inside"):
        EvalLoader().load(evals)


def test_loader_accepts_relative_fixture_path(tmp_path: Path) -> None:
    evals = write_evals(tmp_path / "evals.json", "logs/app.log")

    loaded = EvalLoader().load(evals)

    assert loaded.evals[0].fixtures[0].path == "logs/app.log"
