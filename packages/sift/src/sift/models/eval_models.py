# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.

"""Eval definition models."""

from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

from sift.errors import EvalValidationError
from sift.models.enums import AssertionTier, AssertionType


def fixture_path_violation(path: str) -> str | None:
    """夹具 ``path`` 的越界原因;合法时返回 None。

    夹具写入目标 = 本次运行的隔离目录(outputs/)下的 ``path``。``path`` 为绝对路径
    或含 ``..`` 段时,写入会落到隔离目录之外——导入的 evals.json 可借此覆盖机上
    任意可写文件。这里只做字面判定(不看盘),加载评测集时即可拒绝。
    """
    if not path or not path.strip():
        return "path is empty"
    if Path(path).is_absolute():
        return "absolute paths are not allowed"
    if ".." in Path(path).parts:
        return "'..' path segments are not allowed"
    return None


def fixture_target(base_dir: Path, path: str) -> Path:
    """夹具写入目标路径(已解析符号链接);越出 ``base_dir`` 时抛 EvalValidationError。

    字面校验之外再按解析后的真实路径校验一次:目录内的符号链接可以把合法的相对
    路径引到 ``base_dir`` 之外。
    """
    violation = fixture_path_violation(path)
    if violation:
        raise EvalValidationError(
            f"fixture path must stay inside the run's outputs directory ({violation}): {path!r}"
        )
    target = (base_dir / path).resolve()
    if not target.is_relative_to(base_dir.resolve()):
        raise EvalValidationError(
            "fixture path must stay inside the run's outputs directory "
            f"(resolves outside it through a symbolic link): {path!r}"
        )
    return target


class Assertion(BaseModel):
    name: str
    type: AssertionType
    params: dict[str, Any] = Field(default_factory=dict)
    tier: AssertionTier = AssertionTier.TIER1
    retry_on_uneval: bool = True
    retry_max: int = 2


class FixtureFile(BaseModel):
    path: str
    content: str = ""


class EvalCase(BaseModel):
    id: int
    name: str = ""
    prompt: str
    expected_output: str = ""
    files: list[str] = Field(default_factory=list)
    expectations: list[str] = Field(default_factory=list)
    assertions: list[Assertion] = Field(default_factory=list)
    fixtures: list[FixtureFile] = Field(default_factory=list)
    level: str = "L1"
    mode: str = ""
    source_dir: str = ""
    source_dir_as: str = ""
    timeout: int | None = None  # per-eval 覆盖全局 timeout(P1-3a);None 走 RunConfig.timeout_seconds
    flags: list[str] = Field(default_factory=list)  # 后处理标记(如 degraded/review),默认空,向后兼容
    # 候选①:per-eval 溯源 + 把握度(init 生成器自报,审阅抓手 + 为路B instruction_refs 铺种子)
    rationale: str = ""  # 该 eval 对应 SKILL.md 哪段/哪条(自由文本;空 → review:no-rationale flag)
    confidence: float | None = (
        None  # 生成器自报 0-1(是否切中所指规则);仅 review 分诊,不入任何 gate;≠ audit-finding confidence
    )

    def get_name(self) -> str:
        return self.name or f"eval-{self.id}"

    def setup_fixtures(self, base_dir: Path) -> None:
        for f in self.fixtures:
            target = fixture_target(base_dir, f.path)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(f.content, encoding="utf-8")

    def setup_source(self, skill_dir: Path, work_dir: Path) -> tuple[str, str]:
        if not self.source_dir:
            return "", ""
        src = skill_dir / self.source_dir if not Path(self.source_dir).is_absolute() else Path(self.source_dir)
        if not src.exists():
            return "", ""
        dst_name = self.source_dir_as or src.name
        dst = work_dir / dst_name
        if not dst.exists():
            if src.is_dir():
                shutil.copytree(src, dst)
            else:
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
        return str(dst), src.name


class TriggerProbe(BaseModel):
    """trigger-accuracy 探题:测 cc 会不会按 description 自然触发本 skill(不评输出对错)。"""

    id: int
    prompt: str
    expect_trigger: bool  # True=该触发(贡献 recall)/ False=不该触发(贡献 precision)
    rationale: str = ""  # 为什么该/不该触发(人审抓手)
    source: str = "generated"  # generated(LLM 生成)/ trace-mined(真实会话挖的负例)/ manual(手写)


class EvalSet(BaseModel):
    skill_name: str
    evals: list[EvalCase]
    trigger_probes: list[TriggerProbe] = Field(default_factory=list)  # 向后兼容:旧 JSON 无 → []
