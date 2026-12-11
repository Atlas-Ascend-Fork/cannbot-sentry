# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.

import typer
from rich.console import Console

from sift import __version__, stdio
from sift.guide import sync as sync_guide

app = typer.Typer(
    name="sift",
    help="评测 skill / agent 的能力 + 审计 skill / agent / 编排者的执行遵循性。",
    no_args_is_help=True,
)
console = Console()


def main() -> None:
    """进程入口:pip 的 console script 调它,再交给 typer。

    每次启动先同步 sift-guide 技能(让 agent 的技能目录里始终是随包发布的版本),再做别的:
    放在这里而不是下面的 callback,是因为 ``sift --version`` 和 ``sift --help`` 不经过 callback,
    而它们正是装完之后最先被运行的命令。同步只写标准错误。

    输出流编码必须在这里设好,同样不能放进 callback——那条路径只在 typer 开始调用回调时才走到,
    而顶层 ``sift --help`` 也是中文,且不经过回调。
    """
    stdio.ensure_utf8_streams()
    sync_guide()
    app()


def _version(value: bool):
    if value:
        console.print(f"sift {__version__}")
        raise typer.Exit()


@app.callback()
def _group_callback(
    version: bool = typer.Option(None, "--version", callback=_version, is_eager=True, help="Show version."),
):
    pass
