# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.

"""sift-guide 技能的自动同步:让 agent 的技能目录里始终是随包发布的 ``SKILL.md``。

sift-guide 是一个文件(``sift/guide/SKILL.md``,随 pip 的 wheel 和 npm 包一起分发)。agent
(Claude Code / opencode)要从各自的 skills 目录读它才认识 sift,所以 sift 每次启动时顺手核对一次:
目录里的文件与包里带的不一致就更新。安装和升级因此都只有「装包 / 升级包」一个动作,
pip 与 npm 两种安装方式走的是同一份实现(npm 启动器不再单独处理)。

sift 只管理自己写过的文件,判断依据是状态文件(``~/.cache/sift/guide.json``)里记下的「上次写入
的内容摘要」:

- 文件与包里的一致:不用动。
- 文件是 sift 上次写入的、内容过期:更新。
- 文件与 sift 上次写入的不同:用户改过,不覆盖。
- sift 写过、文件已经不在了:用户删掉了,不再装回。
- 没有记录、文件抬头写着 ``name: sift-guide``:更早的版本装的(那时没有记录),当作 sift 的文件接手。
- 没有记录、也不是 sift-guide 技能:不是 sift 的文件,不动。

设置 ``SIFT_GUIDE=off`` 时不读不写。同步失败(目录没有写权限等)只在标准错误上说明,
不影响命令本身:标准输出可能被调用方(insight)逐行解析,不能放提示。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import sys
from dataclasses import dataclass, field
from pathlib import Path

SKILL_NAME = "sift-guide"
SKILL_SOURCE = Path(__file__).parent / "SKILL.md"

# 关闭开关的取值:环境变量 SIFT_GUIDE 设为这个值时不做同步
ENV_SWITCH = "SIFT_GUIDE"
ENV_OFF = "off"

# 目标 → (覆盖目录用的环境变量, 默认目录相对 home 的各段)
TARGETS: dict[str, tuple[str, tuple[str, ...]]] = {
    "claude": ("CLAUDE_CODE_SKILLS_DIR", (".claude", "skills")),
    "opencode": ("OPENCODE_SKILLS_DIR", (".config", "opencode", "skills")),
}

TARGET_LABELS = {"claude": "Claude Code", "opencode": "opencode"}


def _home() -> Path:
    """home 解析单独成函数:测试可替换,不碰真实的 ``~/.claude`` / ``~/.config`` / ``~/.cache``。"""
    return Path.home()


def _state_file() -> Path:
    """状态文件。返函数而非常量:测试可替换,不碰真实的 ``~/.cache``。"""
    return _home() / ".cache" / "sift" / "guide.json"


def _legacy_stamp() -> Path:
    """更早的 npm 启动器留下的「已装」标记(只记时间,不记内容)。现在的同步不再用它,顺手清掉。"""
    return _home() / ".cache" / "sift" / "guide-installed"


def target_dir(target: str) -> Path:
    """``target`` 的 skills 目录:环境变量优先,否则 home 下的默认路径。"""
    env_var, default_parts = TARGETS[target]
    override = os.environ.get(env_var)
    if override:
        return Path(override).expanduser()
    return _home().joinpath(*default_parts)


def skill_file(target: str) -> Path:
    return target_dir(target) / SKILL_NAME / "SKILL.md"


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _is_sift_guide(text: str) -> bool:
    """文件抬头(front matter)里声明的名字是不是 sift-guide。"""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return False
    for line in lines[1:]:
        if line.strip() == "---":
            return False
        name, _, value = line.partition(":")
        if name.strip() == "name" and value.strip() == SKILL_NAME:
            return True
    return False


def _read_text(file: Path) -> str | None:
    """文件不存在或读不了都返回 None。"""
    try:
        return file.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None


def _read_state(file: Path) -> dict[str, str]:
    """状态文件里「文件路径 → 上次写入的内容摘要」。文件缺失或损坏都按没有记录处理。"""
    try:
        state = json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(state, dict):
        return {}
    return {str(path): str(digest) for path, digest in state.items() if isinstance(digest, str)}


def _write_state(file: Path, state: dict[str, str]) -> None:
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8")


@dataclass
class SyncResult:
    """一次同步做了什么。``notices`` 是写给使用者看的说明(失败的原因、怎么关闭)。"""

    disabled: bool = False
    installed: list[str] = field(default_factory=list)
    updated: list[str] = field(default_factory=list)
    notices: list[str] = field(default_factory=list)

    @property
    def changed(self) -> bool:
        return bool(self.installed or self.updated)


# 一个目标的处理结果: 安装 / 更新 / 不动
_INSTALL, _UPDATE, _SKIP = "install", "update", "skip"


class _NoticeHandler(logging.StreamHandler):
    """把提示写到当时的标准错误,只带消息本身。

    标准输出可能被调用方(insight)逐行解析,所以提示不能走标准输出;写成属性是为了每次输出时
    再取 ``sys.stderr``(测试会替换它)。不给这个记录器向上传递,避免别处的日志配置再输出一遍。
    """

    def emit(self, record: logging.LogRecord) -> None:
        self.stream = sys.stderr
        super().emit(record)


_LOGGER = logging.getLogger(__name__)
_NOTICE_HANDLER = _NoticeHandler()
_NOTICE_HANDLER.setFormatter(logging.Formatter("%(message)s"))
_LOGGER.addHandler(_NOTICE_HANDLER)
_LOGGER.setLevel(logging.INFO)
_LOGGER.propagate = False


def _decide(written: str | None, current: str | None, want: str) -> str:
    """文件不是最新时判断要做什么:``_INSTALL``、``_UPDATE``,或``_SKIP``(不是 sift 的文件,不动)。"""
    if current is None:
        # sift 写过、文件已经不在:用户删掉了,不装回
        return _INSTALL if written is None else _SKIP
    if written is None:
        # 没有记录:文件抬头写着 sift-guide 的是更早的版本装的,当作 sift 的文件接手;其它不是 sift 的文件
        return _UPDATE if _is_sift_guide(current) else _SKIP
    if written != _digest(current):
        return _SKIP  # 与 sift 上次写入的不同:用户改过,不覆盖
    return _UPDATE  # 文件是 sift 上次写入的、内容过期


def _failure_notice(action: str, file: Path, error: OSError) -> str:
    verb = "安装到" if action == _INSTALL else "更新到"
    reason = error.strerror or str(error)
    return f"sift: 没能把 sift-guide {verb} {file}({reason});不想要这个提示可设置 SIFT_GUIDE=off"


def _sync_target(target: str, shipped: str, want: str, state: dict[str, str]) -> tuple[str, list[str]]:
    """核对并更新一个目标,记录直接写进 ``state``。返回(做了什么, 要给使用者看的说明)。"""
    file = skill_file(target)
    key = str(file)
    written = state.get(key)
    try:
        current = file.read_text(encoding="utf-8")
    except FileNotFoundError:
        current = None
    except UnicodeDecodeError:
        # Preserve a local file that is not UTF-8, even without a sync record.
        return _SKIP, []
    except OSError as error:
        action = _UPDATE if written is not None else _INSTALL
        return _SKIP, [_failure_notice(action, file, error)]

    if current is not None and _digest(current) == want:
        # 已经是最新。没有记录的(更早的版本装的)在这里记下来,之后按 sift 写过的文件对待
        if written != want:
            state[key] = want
        return _SKIP, []

    action = _decide(written, current, want)
    if action == _SKIP:
        return _SKIP, []

    try:
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(shipped, encoding="utf-8")
    except OSError as error:
        return _SKIP, [_failure_notice(action, file, error)]
    state[key] = want
    return action, []


def _done_notice(result: SyncResult) -> str:
    done = []
    for target in TARGETS:
        if target in result.installed:
            done.append(f"{TARGET_LABELS[target]}(安装)")
        elif target in result.updated:
            done.append(f"{TARGET_LABELS[target]}(更新)")
    return f"sift: sift-guide 技能已同步:{'、'.join(done)};不想要可设置 SIFT_GUIDE=off"


def _remove_legacy_stamp() -> None:
    """更早版本留下的标记文件不再需要;删不掉也不影响任何行为。"""
    try:
        _legacy_stamp().unlink()
    except OSError:
        pass


def sync() -> SyncResult:
    """把各目标的 sift-guide 同步成包里带的版本。任何失败都不抛出。"""
    if os.environ.get(ENV_SWITCH) == ENV_OFF:
        return SyncResult(disabled=True)

    shipped = _read_text(SKILL_SOURCE)
    if shipped is None:
        return SyncResult(notices=[f"sift: 包里没有找到 sift-guide 的技能文件({SKILL_SOURCE}),请重新安装 sift"])

    result = SyncResult()
    want = _digest(shipped)
    state_file = _state_file()
    state = _read_state(state_file)
    state_before = dict(state)

    for target in TARGETS:
        action, notices = _sync_target(target, shipped, want, state)
        result.notices.extend(notices)
        if action == _INSTALL:
            result.installed.append(target)
        elif action == _UPDATE:
            result.updated.append(target)

    if state != state_before:
        try:
            _write_state(state_file, state)
        except OSError:
            # 记录写不进去(缓存目录没有写权限):文件已经写好,下次启动会重新核对并再试一次记录
            pass

    if result.changed:
        result.notices.insert(0, _done_notice(result))

    _remove_legacy_stamp()
    for notice in result.notices:
        _LOGGER.info(notice)
    return result
