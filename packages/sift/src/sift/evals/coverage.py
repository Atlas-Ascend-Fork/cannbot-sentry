# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.

"""coverage grid:LLM 判 evals.json 对 SKILL.md 内容点的覆盖。

一次 call_claude 喂 SKILL.md 正文 + 各 eval(id/prompt/rationale),输出内容点清单 +
每点被哪几道 eval 覆盖;covered_by 空 = 漏测。rationale 是自由文本,靠 LLM 语义映射,
不建硬结构化 instruction_ref(理由见 handbook §4.2,记忆 sift-no-structured-skillmd-same-root)。
"""

import json
import logging
import math
import re
import time
from pathlib import Path

from sift.llm_transport import LLMCallConfig
from sift.models import EvalSet
from sift.models.coverage_report import CoveragePoint, CoverageReport
from sift.parser import parse_skill_md
from sift.utils import call_claude


def _build_coverage_prompt(
    name: str, description: str, content: str, eval_set: EvalSet, kind: str | None = None
) -> str:
    is_agent = kind == "agent"
    role_word = "AI agent" if is_agent else "Claude Code Skill"
    def_head = "## Agent system prompt" if is_agent else "## Skill definition (SKILL.md)"
    body_word = "agent 定义正文" if is_agent else "SKILL.md"
    eval_lines = []
    for e in eval_set.evals:
        rat = (e.rationale or "").strip() or "(无 rationale)"
        eval_lines.append(f'{e.id}. prompt: "{e.prompt}" | rationale: "{rat}"')
    evals_block = "\n".join(eval_lines) if eval_lines else "(无 eval)"
    return f"""You are auditing eval coverage for a {role_word}.

Name: {name}
Description: {description}

{def_head}
{content}

## Existing evals (id / prompt / rationale)
{evals_block}

## Task
List the TESTABLE instruction points in the {body_word} — each concrete rule / step /
capability / conditional branch an eval could verify (NOT prose or examples). For each:
- label: short name
- source_quote: the verbatim {body_word} phrase it comes from
- covered_by: eval ids (from the list above) that VERIFY this point; [] if none

Be strict: a point is "covered" only if an eval actually exercises it, not merely mentions it.
Output JSON ONLY, no other text:
{{"points": [{{"label": "...", "source_quote": "...", "covered_by": [1]}}]}}"""


def _coerce_str_eval_id(raw_id: str, log: logging.Logger) -> int | float | None:
    stripped = raw_id.strip()
    try:
        return int(stripped)
    except ValueError:
        try:
            return float(stripped)
        except ValueError:
            log.debug("Ignoring non-numeric string eval ID in coverage response: %r", raw_id)
            return None


def _parse_eval_id(raw_id: object, log: logging.Logger) -> int | None:
    if isinstance(raw_id, bool):
        log.debug("Ignoring boolean eval ID in coverage response: %r", raw_id)
        return None
    val: object = _coerce_str_eval_id(raw_id, log) if isinstance(raw_id, str) else raw_id
    if val is None:
        return None
    if isinstance(val, float) and (not math.isfinite(val) or not val.is_integer()):
        log.debug("Ignoring non-integer float eval ID in coverage response: %r", raw_id)
        return None
    try:
        return int(val)
    except (TypeError, ValueError):
        log.debug("Optional operation failed; continuing with fallback", exc_info=True)
        return None


def _load_coverage_json(response: str) -> dict | None:
    obj = None
    try:
        obj = json.loads(response)
    except ValueError:
        m = re.search(r"\{.*\}", response, re.S)
        if m:
            try:
                obj = json.loads(m.group(0))
            except ValueError:
                obj = None
    return obj if isinstance(obj, dict) else None


def _parse_coverage_response(response: str, skill_name: str, valid_eval_ids: set[int] | None = None) -> CoverageReport:
    """解析 LLM 覆盖映射响应。畸形/空 → 空 report(不炸,漏测诊断宁少报不乱报)。
    正则抠最大 {...}(fence 在大括号外被自然略过)对齐 generator._parse_llm_response。
    传入 valid_eval_ids 时仅保留属于当前 EvalSet 的 ID,丢弃的无效 ID 记入诊断字段与日志。
    """
    obj = _load_coverage_json(response)
    if obj is None or not isinstance(obj.get("points"), list):
        return CoverageReport(skill_name=skill_name)
    log = logging.getLogger(__name__)
    points = []
    discarded_ids: set[int] = set()
    for rp in obj["points"]:
        if not isinstance(rp, dict):
            continue
        covered = rp.get("covered_by", [])
        if not isinstance(covered, list):
            covered = []
        ids = []
        for raw_id in covered:
            eid = _parse_eval_id(raw_id, log)
            if eid is None:
                continue
            if valid_eval_ids is not None and eid not in valid_eval_ids:
                discarded_ids.add(eid)
                continue
            ids.append(eid)
        points.append(
            CoveragePoint(
                label=str(rp.get("label", ""))[:200],
                source_quote=str(rp.get("source_quote", "")),
                covered_by=ids,
            )
        )
    invalid_eval_ids = sorted(discarded_ids)
    if invalid_eval_ids:
        log.warning("Ignored unknown eval IDs in coverage response for %s: %s", skill_name, invalid_eval_ids)
    return CoverageReport(skill_name=skill_name, points=points, invalid_eval_ids=invalid_eval_ids)


def analyze_coverage(
    skill_path: Path, eval_set: EvalSet, *, model: str | None = None, timeout: int = 120, kind: str | None = None
) -> CoverageReport:
    """一次 LLM:声明正文 + evals → 覆盖映射 report。call_claude 失败 → 空 report(诊断不炸)。

    kind='agent' 时 prompt 用 agent 措辞(内容点提取吃 parse 后 body,skill/agent 通用)。
    """
    name, description, content, _fm, _body = parse_skill_md(skill_path)
    prompt = _build_coverage_prompt(name, description, content, eval_set, kind=kind)
    usage: dict = {}
    start = time.perf_counter()
    try:
        response = call_claude(prompt=prompt, on_usage=usage.update, config=LLMCallConfig(model=model, timeout=timeout))
    except RuntimeError:
        return CoverageReport(skill_name=name, duration_seconds=time.perf_counter() - start)
    rep = _parse_coverage_response(response, name, valid_eval_ids={e.id for e in eval_set.evals})
    rep.token_usage = usage
    rep.duration_seconds = time.perf_counter() - start
    return rep
