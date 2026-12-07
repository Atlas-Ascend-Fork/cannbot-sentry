# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.

"""Programmatic checker — tiered deterministic assertion evaluation."""

from __future__ import annotations

import ast
import json
import logging
import re
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import TYPE_CHECKING, NamedTuple

from sift.models import (
    AssertionTier,
    AssertionType,
    AssertionVerdict,
    EvalCase,
    ExpectationResult,
)

if TYPE_CHECKING:
    from sift.scoring.plugins import AssertionPluginRegistry


class ExecutionEvidence(NamedTuple):
    """可选的执行证据；文件断言无需这些材料。"""

    transcript: str = ""
    tool_trace: list | None = None
    num_turns: int = 0
    stop_reason: str = ""


def _is_within_output_dir(target: Path, output_dir: Path) -> bool:
    try:
        return target.resolve().is_relative_to(output_dir.resolve())
    except (OSError, RuntimeError):
        return False


def _scoped_target(
    params: dict, output_dir: Path
) -> tuple[str, Path, tuple[AssertionVerdict, str] | None]:
    filepath = params.get("path", "")
    target = output_dir / filepath if filepath else output_dir
    if not _is_within_output_dir(target, output_dir):
        return (
            filepath,
            target,
            (AssertionVerdict.ERROR, f"Path outside output directory: {filepath}"),
        )
    if filepath and not target.exists():
        return filepath, target, (AssertionVerdict.FAIL, f"Path not found: {filepath}")
    return filepath, target, None


def _scoped_files(
    target: Path, output_dir: Path
) -> Iterator[tuple[Path, tuple[AssertionVerdict, str] | None]]:
    for path in target.rglob("*"):
        if not _is_within_output_dir(path, output_dir):
            yield (
                path,
                (AssertionVerdict.ERROR, f"Path outside output directory: {path.name}"),
            )
            return
        if path.is_file():
            yield path, None


class ProgrammaticChecker:
    def __init__(self, plugin_registry: AssertionPluginRegistry | None = None) -> None:
        self._plugins = plugin_registry

    # ---- Tier 1 handlers ----

    @staticmethod
    def _file_exists(
        params: dict, output_dir: Path, _ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        filename = params.get("filename", "")
        target = output_dir / filename
        if target.exists():
            return AssertionVerdict.PASS, f"File exists: {filename}"
        return AssertionVerdict.FAIL, f"File not found: {filename}"

    @staticmethod
    def _file_contains(
        params: dict, output_dir: Path, _ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        filename = params.get("filename", "")
        pattern = params.get("pattern", "")
        target = output_dir / filename
        if not target.exists():
            return AssertionVerdict.FAIL, f"File not found: {filename}"
        try:
            content = target.read_text(encoding="utf-8", errors="replace")
        except Exception:
            return AssertionVerdict.ERROR, f"Cannot read {filename}"
        if re.search(pattern, content):
            return AssertionVerdict.PASS, f"Pattern '{pattern}' found in {filename}"
        return AssertionVerdict.FAIL, f"Pattern '{pattern}' not found in {filename}"

    @staticmethod
    def _contains_pattern(
        params: dict, output_dir: Path, ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        pattern = params.get("pattern", "")
        # scope:'transcript' = 只查 agent/skill 的文本输出,完全不碰文件。
        # 只读/纯建议 agent 不产文件,带 path 的断言会读输入 fixture 而非 agent 的回答 →
        # 同义反复恒 PASS(模式碰巧在输入里)/ 恒 FAIL(模式只在回答里)。scope 把判卷对象
        # 从"文件"拨到"agent 的回答文本(transcript)"。
        if params.get("scope") == "transcript":
            transcript = ctx.get("transcript", "")
            if transcript and re.search(pattern, transcript):
                return AssertionVerdict.PASS, f"Pattern '{pattern}' found in transcript"
            return AssertionVerdict.FAIL, f"Pattern '{pattern}' not found in transcript"
        filepath, target, scope_error = _scoped_target(params, output_dir)
        if scope_error is not None:
            return scope_error
        if target.is_file():
            content = target.read_text(encoding="utf-8", errors="replace")
            if re.search(pattern, content):
                return (
                    AssertionVerdict.PASS,
                    f"Pattern '{pattern}' found in {filepath or target}",
                )
            return (
                AssertionVerdict.FAIL,
                f"Pattern '{pattern}' not found in {filepath or target}",
            )
        for f, scope_error in _scoped_files(target, output_dir):
            if scope_error is not None:
                return scope_error
            try:
                content = f.read_text(encoding="utf-8", errors="replace")
                if re.search(pattern, content):
                    return (
                        AssertionVerdict.PASS,
                        f"Pattern '{pattern}' found in {f.name}",
                    )
            except Exception:
                logging.getLogger(__name__).debug(
                    "Optional operation failed; continuing with fallback", exc_info=True
                )
                continue
        # Fallback: search in transcript (supports advisory/knowledge skills with no file output)
        transcript = ctx.get("transcript", "")
        if not filepath and transcript and re.search(pattern, transcript):
            return AssertionVerdict.PASS, f"Pattern '{pattern}' found in transcript"
        return (
            AssertionVerdict.FAIL,
            f"Pattern '{pattern}' not found in any file or transcript",
        )

    @staticmethod
    def _has_nested_field(data: dict, field: str) -> bool:
        parts = field.split(".")
        current = data
        for part in parts:
            if isinstance(current, dict) and part in current:
                current = current[part]
            else:
                return False
        return True

    @staticmethod
    def _line_count(
        params: dict, output_dir: Path, _ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        min_lines = params.get("min")
        max_lines = params.get("max")
        _, target, scope_error = _scoped_target(params, output_dir)
        if scope_error is not None:
            return scope_error

        if target.is_file():
            count = len(
                target.read_text(encoding="utf-8", errors="replace").splitlines()
            )
        else:
            total = 0
            for f, scope_error in _scoped_files(target, output_dir):
                if scope_error is not None:
                    return scope_error
                total += len(
                    f.read_text(encoding="utf-8", errors="replace").splitlines()
                )
            count = total

        if min_lines is not None and count < min_lines:
            return AssertionVerdict.FAIL, f"Line count {count} < min {min_lines}"
        if max_lines is not None and count > max_lines:
            return AssertionVerdict.FAIL, f"Line count {count} > max {max_lines}"
        return AssertionVerdict.PASS, f"Line count: {count}"

    @staticmethod
    def _not_contains(
        params: dict, output_dir: Path, ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        pattern = params.get("pattern", "")
        # scope:'transcript' = 只查 transcript(见 _contains_pattern 同名分支的说明)。
        if params.get("scope") == "transcript":
            transcript = ctx.get("transcript", "")
            if transcript and re.search(pattern, transcript):
                return (
                    AssertionVerdict.FAIL,
                    f"Pattern '{pattern}' found in transcript (should be absent)",
                )
            return AssertionVerdict.PASS, f"Pattern '{pattern}' not found in transcript"
        _, target, scope_error = _scoped_target(params, output_dir)
        if scope_error is not None:
            return scope_error
        if target.is_file():
            content = target.read_text(encoding="utf-8", errors="replace")
            if re.search(pattern, content):
                return (
                    AssertionVerdict.FAIL,
                    f"Pattern '{pattern}' found (should be absent)",
                )
            return AssertionVerdict.PASS, f"Pattern '{pattern}' not found"

        for f, scope_error in _scoped_files(target, output_dir):
            if scope_error is not None:
                return scope_error
            try:
                content = f.read_text(encoding="utf-8", errors="replace")
                if re.search(pattern, content):
                    return (
                        AssertionVerdict.FAIL,
                        f"Pattern '{pattern}' found in {f.name} (should be absent)",
                    )
            except Exception:
                logging.getLogger(__name__).debug(
                    "Optional operation failed; continuing with fallback", exc_info=True
                )
                continue
        return AssertionVerdict.PASS, f"Pattern '{pattern}' not found"

    @staticmethod
    def _custom_script(
        params: dict, output_dir: Path, _ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        script = params.get("script", "")
        args = params.get("args", [])
        if not script:
            return AssertionVerdict.ERROR, "No script specified"
        try:
            result = subprocess.run(
                [sys.executable, script, *args],
                capture_output=True,
                text=True,
                cwd=str(output_dir),
                timeout=60,
            )
            if result.returncode == 0:
                return AssertionVerdict.PASS, f"Script passed: {result.stdout.strip()}"
            return (
                AssertionVerdict.FAIL,
                f"Script failed (exit {result.returncode}): {result.stderr.strip()}",
            )
        except subprocess.TimeoutExpired:
            return AssertionVerdict.TIMEOUT, "Script timed out"
        except FileNotFoundError:
            return AssertionVerdict.FAIL, f"Script not found: {script}"

    @staticmethod
    def _tool_called(
        params: dict, _output_dir: Path, ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        tool_name = params.get("tool_name", "")
        min_count = params.get("min_count", 1)
        tool_trace = ctx.get("tool_trace", [])
        count = sum(1 for t in tool_trace if getattr(t, "name", "") == tool_name)
        if count >= min_count:
            return (
                AssertionVerdict.PASS,
                f"Tool '{tool_name}' called {count} times (min {min_count})",
            )
        return (
            AssertionVerdict.FAIL,
            f"Tool '{tool_name}' called {count} times, need >= {min_count}",
        )

    @staticmethod
    def _step_count(
        params: dict, _output_dir: Path, ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        num_turns = ctx.get("num_turns", 0)
        min_val = params.get("min")
        max_val = params.get("max")
        if min_val is not None and num_turns < min_val:
            return AssertionVerdict.FAIL, f"Step count {num_turns} < min {min_val}"
        if max_val is not None and num_turns > max_val:
            return AssertionVerdict.FAIL, f"Step count {num_turns} > max {max_val}"
        return AssertionVerdict.PASS, f"Step count: {num_turns}"

    @staticmethod
    def _read_all_files(output_dir: Path, include: str | None = None) -> dict[str, str]:
        contents: dict[str, str] = {}
        if include:
            pattern = str(output_dir / include)
        else:
            pattern = str(output_dir / "**" / "*")
        import glob

        for filepath in glob.glob(pattern, recursive=True):
            p = Path(filepath)
            if not (p.is_file()):
                continue
            try:
                contents[filepath] = p.read_text(encoding="utf-8-sig", errors="replace")
            except Exception:
                logging.getLogger(__name__).debug(
                    "Optional operation failed; continuing with fallback", exc_info=True
                )
                continue
        return contents

    def check(
        self,
        eval_case: EvalCase,
        output_dir: Path,
        evidence: ExecutionEvidence = ExecutionEvidence(),
    ) -> list[ExpectationResult]:
        transcript = evidence.transcript
        tool_trace = evidence.tool_trace
        num_turns = evidence.num_turns
        stop_reason = evidence.stop_reason
        results: list[ExpectationResult] = []
        context = {
            "transcript": transcript,
            "tool_trace": tool_trace or [],
            "num_turns": num_turns,
            "stop_reason": stop_reason,
        }
        for assertion in eval_case.assertions:
            if assertion.tier == AssertionTier.TIER3:
                continue  # Tier 3 assertions (LLM_GRADE, LLM_FACT, LLM_NOT_DELEGATE) are handled by LLM grader
            verdict, evidence = self._run_assertion(
                assertion.type, assertion.params, output_dir, context
            )
            exp = ExpectationResult(
                text=assertion.name,
                passed=(verdict == AssertionVerdict.PASS),
                evidence=evidence,
                source="programmatic",
                verdict=verdict,
            )
            results.append(exp)
        return results

    def _run_assertion(
        self, atype: AssertionType, params: dict, output_dir: Path, ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        handler = {
            # Tier 1
            AssertionType.FILE_EXISTS: self._file_exists,
            AssertionType.FILE_CONTAINS: self._file_contains,
            AssertionType.CONTAINS_PATTERN: self._contains_pattern,
            AssertionType.JSON_HAS_FIELD: self._json_has_field,
            AssertionType.LINE_COUNT: self._line_count,
            AssertionType.NOT_CONTAINS: self._not_contains,
            AssertionType.CUSTOM_SCRIPT: self._custom_script,
            AssertionType.CROSS_FILE_CONSISTENCY: self._cross_file_consistency,
            AssertionType.CODE_COMPILES: self._code_compiles,
            AssertionType.CUSTOM_PLUGIN: self._custom_plugin,
            AssertionType.TOOL_CALLED: self._tool_called,
            AssertionType.STEP_COUNT: self._step_count,
        }.get(atype)
        if handler is None:
            return AssertionVerdict.ERROR, f"Unknown assertion type: {atype}"
        return handler(params, output_dir, ctx)

    def _json_has_field(
        self, params: dict, output_dir: Path, _ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        filename = params.get("filename", "")
        field = params.get("field", "")
        target = output_dir / filename
        if not target.exists():
            return AssertionVerdict.FAIL, f"File not found: {filename}"
        try:
            data = json.loads(target.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            return AssertionVerdict.FAIL, f"Invalid JSON in {filename}"
        if self._has_nested_field(data, field):
            return AssertionVerdict.PASS, f"Field '{field}' found in {filename}"
        return AssertionVerdict.FAIL, f"Field '{field}' not found in {filename}"

    def _cross_file_consistency(
        self, params: dict, output_dir: Path, _ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        include = params.get("include")
        files = self._read_all_files(output_dir, include)
        if not files:
            return AssertionVerdict.PASS, "No files to check"
        import_re = re.compile(
            r"""^\s*import\s+(?:[^;'"]*?\bfrom\s+)?['"](\.[^'"]+)['"]""", re.MULTILINE
        )
        broken: list[str] = []
        _find_broken_imports(files, import_re, broken)
        if broken:
            return AssertionVerdict.FAIL, f"Unresolved imports: {broken[:5]}"
        return AssertionVerdict.PASS, "All imports resolve"

    def _code_compiles(
        self, params: dict, output_dir: Path, _ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        include = params.get("include")
        files = self._read_all_files(output_dir, include)
        if not files:
            return AssertionVerdict.PASS, "No files to check"
        errors: list[str] = []
        for filepath, content in files.items():
            if Path(filepath).suffix == ".py":
                try:
                    ast.parse(content, filename=filepath)
                except SyntaxError as error:
                    errors.append(f"{Path(filepath).name}:{error.lineno}: {error.msg}")
                except ValueError as error:
                    errors.append(f"{Path(filepath).name}: {error}")
            else:
                _scan_brackets(filepath, content, errors)
        if errors:
            return AssertionVerdict.FAIL, f"Syntax issues: {errors[:5]}"
        return AssertionVerdict.PASS, "All files pass basic syntax check"

    def _custom_plugin(
        self, params: dict, output_dir: Path, _ctx: dict
    ) -> tuple[AssertionVerdict, str]:
        plugin_name = params.get("plugin_name") or params.get("plugin_type", "")
        if not self._plugins:
            return (
                AssertionVerdict.ERROR,
                f"No plugin registry, cannot resolve '{plugin_name}'",
            )
        handler = self._plugins.get(plugin_name)
        if handler is None:
            return AssertionVerdict.ERROR, f"Unknown plugin: '{plugin_name}'"
        passed, evidence = handler(params, output_dir)
        return (AssertionVerdict.PASS if passed else AssertionVerdict.FAIL), evidence


def _js_non_code_mask(content: str) -> bytearray:
    """Mark comments and literals without removing import specifier strings."""
    mask = bytearray(len(content))
    index = 0
    while index < len(content):
        end = min(len(content), _js_non_code_end(content, index))
        if end > index + 1:
            mask[index:end] = b"\x01" * (end - index)
        index = end
    return mask


def _js_non_code_end(content: str, start: int) -> int:
    if content.startswith("//", start):
        end = content.find("\n", start + 2)
        return len(content) if end < 0 else end
    if content.startswith("/*", start):
        end = content.find("*/", start + 2)
        return len(content) if end < 0 else end + 2
    if content[start] in ("'", '"'):
        return _js_quoted_end(content, start)
    if content[start] == "`":
        return _js_template_end(content, start)
    if content[start] == "/":
        return _js_regex_end(content, start)
    return start + 1


def _js_quoted_end(content: str, start: int) -> int:
    quote = content[start]
    index = start + 1
    while index < len(content):
        char = content[index]
        if char == "\\":
            index += 2
            continue
        if char == quote:
            return index + 1
        if char in "\r\n":
            return index
        index += 1
    return len(content)


def _js_regex_end(content: str, start: int) -> int:
    index = start + 1
    character_class = False
    while index < len(content):
        char = content[index]
        if char in "\r\n":
            return start + 1
        if char == "\\":
            index += 2
            continue
        if char == "[":
            character_class = True
        elif char == "]":
            character_class = False
        elif char == "/" and not character_class:
            return index + 1
        index += 1
    return start + 1


def _js_template_end(content: str, start: int) -> int:
    stack = [-1]
    index = start + 1
    while index < len(content) and stack:
        if stack[-1] < 0:
            index = _js_template_text_next(content, index, stack)
        else:
            index = _js_template_expression_next(content, index, stack)
    return index


def _js_template_text_next(content: str, index: int, stack: list[int]) -> int:
    if content[index] == "\\":
        return index + 2
    if content[index] == "`":
        stack.pop()
    elif content.startswith("${", index):
        stack.append(1)
        return index + 2
    return index + 1


def _js_template_expression_next(content: str, index: int, stack: list[int]) -> int:
    char = content[index]
    if char == "`":
        stack.append(-1)
    elif char in ("'", '"'):
        return _js_quoted_end(content, index)
    elif char == "/":
        return _js_non_code_end(content, index)
    elif char == "{":
        stack[-1] += 1
    elif char == "}":
        stack[-1] -= 1
        if stack[-1] == 0:
            stack.pop()
    return index + 1


def _find_broken_imports(files, import_re, broken):
    for filepath, content in files.items():
        non_code = _js_non_code_mask(content)
        for m in import_re.finditer(content):
            keyword = m.start() + m.group().find("import")
            if non_code[keyword]:
                continue
            _check_relative_import(m, filepath, broken)


def _check_relative_import(m, filepath, broken):
    ref = m.group(1)
    for ext in ("", ".ts", ".js", ".ets", ".json"):
        if ext and ref.endswith(ext):
            base = ref[: -len(ext)]
        else:
            base = ref
        candidate = (Path(filepath).parent / (base + ext)).resolve()
        if not (candidate.exists()):
            continue
        break
    else:
        broken.append(f"{Path(filepath).name}: {ref}")


def _scan_brackets(filepath: str, content: str, errors: list[str]) -> None:
    """检查单个文件的括号配对，将错误加入共用列表。"""
    pairs = {"{": "}", "(": ")", "[": "]"}
    stack: list[str] = []
    for ch in content:
        if ch in pairs:
            stack.append(ch)
        elif ch in pairs.values():
            if not stack:
                errors.append(f"{Path(filepath).name}: unexpected '{ch}'")
                break
            opener = stack.pop()
            if pairs.get(opener) != ch:
                errors.append(f"{Path(filepath).name}: mismatched '{opener}' vs '{ch}'")
                break
    if not (stack and not errors):
        return
    errors.append(f"{Path(filepath).name}: unclosed '{stack[-1]}'")
