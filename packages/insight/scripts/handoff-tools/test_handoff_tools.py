#!/usr/bin/env python3
# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.
"""handoff-tools 脚本的回归测试。

用例以命令行方式运行同目录下的脚本并解析其 JSON 输出，不依赖脚本内部实现。

运行：python3 -m unittest discover -s packages/insight/scripts/handoff-tools -p "test_*.py"
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

_HERE = Path(__file__).resolve().parent


def _run_cli(script, *argv):
    """运行同目录下的脚本，返回其标准输出中的 JSON。"""
    proc = subprocess.run(
        [sys.executable, str(_HERE / f"{script}.py"), *argv],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout)


class CheckDeliverablesTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.op_dir = Path(self._tmp.name) / "myop"
        (self.op_dir / "docs").mkdir(parents=True)
        (self.op_dir / "op_kernel" / "arch22").mkdir(parents=True)
        (self.op_dir / "docs" / "REQUIREMENTS.md").write_text("# req\n")
        (self.op_dir / "op_kernel" / "arch22" / "foo.cpp").write_text("// real\n")

    def test_docs_dir_forms_match_operator_dir(self):
        expected = self._existing(str(self.op_dir))
        self.assertIn("docs/REQUIREMENTS.md", expected)
        docs_dir = self.op_dir / "docs"
        for form in (str(docs_dir), str(docs_dir) + "/"):
            with self.subTest(form=form):
                self.assertEqual(self._existing(form), expected)

    def test_relative_docs_dir_matches_operator_dir(self):
        expected = self._existing(str(self.op_dir))
        cwd = os.getcwd()
        try:
            os.chdir(self.op_dir)
            self.assertEqual(self._existing("docs"), expected)
        finally:
            os.chdir(cwd)

    def test_same_name_directory_is_not_a_file_deliverable(self):
        (self.op_dir / "docs" / "LOG.md").mkdir()
        by_template = self._by_template()
        self.assertFalse(by_template["docs/LOG.md"]["exists"])
        self.assertTrue(by_template["docs/REQUIREMENTS.md"]["exists"])

    def test_directory_deliverable_accepts_directory(self):
        (self.op_dir / "tests" / "ut").mkdir(parents=True)
        by_template = self._by_template()
        self.assertTrue(by_template["tests/ut/"]["exists"])

    def test_same_name_directory_does_not_block_arch_lookup(self):
        (self.op_dir / "op_kernel" / "foo.cpp").mkdir()
        entry = self._by_template()["op_kernel/{op}.cpp"]
        self.assertTrue(entry["exists"])
        self.assertTrue(
            entry["actual_path"].endswith(os.path.join("arch22", "foo.cpp"))
        )

    def _existing(self, docs_dir_or_operator_dir):
        """经命令入口运行，返回判定为已存在的交付件模板。"""
        result = _run_cli("check_deliverables", docs_dir_or_operator_dir, "foo")
        return {r["template"] for r in result["deliverables"] if r["exists"]}

    def _by_template(self):
        result = _run_cli("check_deliverables", str(self.op_dir), "foo")
        return {r["template"]: r for r in result["deliverables"]}


class ParseLogTest(unittest.TestCase):
    LOG = "\n".join(
        [
            "# LOG",
            "",
            "## 四阶段进度",
            "",
            "| 步骤 | 状态 | 备注 |",
            "| --- | --- | --- |",
            "| 1 需求 | ✅ 完成 | 正常 |",
            "| 2 设计 |  | ❌ 评审未通过，待补充接口说明 |",
            "| 3 实现 |  | 进行中 |",
        ]
    )

    def test_empty_status_cell_keeps_remark_out_of_status(self):
        result = self._parse()
        status_by_step = {r["step"]: r["status"] for r in result["status_rows"]}
        self.assertEqual(status_by_step["2 设计"], "")
        self.assertEqual(status_by_step["1 需求"], "✅ 完成")

    def test_remark_starting_with_cross_mark_is_not_a_blocking_item(self):
        result = self._parse()
        self.assertEqual(result["blocking_items"], [])

    def _parse(self):
        """把示例 LOG 写入临时文件后经命令入口解析。"""
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "myop" / "docs" / "LOG.md"
            log_path.parent.mkdir(parents=True)
            log_path.write_text(self.LOG, encoding="utf-8")
            return _run_cli("parse_log", str(log_path))


if __name__ == "__main__":
    unittest.main()
