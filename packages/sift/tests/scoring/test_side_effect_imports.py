# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software, you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.

import pytest
from sift.models import Assertion, AssertionType, AssertionVerdict, EvalCase
from sift.scoring.programmatic import ExecutionEvidence, ProgrammaticChecker


def run_assertion(checker, atype, params, output_dir, context):
    eval_case = EvalCase(
        id=1,
        prompt="Regression for deterministic file assertions",
        assertions=[Assertion(name="file assertion", type=atype, params=params)],
    )
    result = checker.check(eval_case, output_dir, ExecutionEvidence(**context))[0]
    return result.verdict, result.evidence


@pytest.mark.parametrize(
    "statement",
    [
        "import './missing.js';",
        "import { value } from './missing.js';",
        "import {\n  value\n} from './missing.js';",
    ],
)
def test_unresolved_relative_imports_fail(tmp_path, statement):
    (tmp_path / "entry.ts").write_text(statement, encoding="utf-8")
    verdict, evidence = run_assertion(
        ProgrammaticChecker(),
        AssertionType.CROSS_FILE_CONSISTENCY,
        {"include": "*.ts"},
        tmp_path,
        {},
    )
    assert verdict == AssertionVerdict.FAIL
    assert "missing.js" in evidence


def test_existing_side_effect_import_passes(tmp_path):
    (tmp_path / "setup.js").write_text("export const ready = true;", encoding="utf-8")
    (tmp_path / "entry.ts").write_text("import './setup.js';", encoding="utf-8")
    verdict, _ = run_assertion(
        ProgrammaticChecker(),
        AssertionType.CROSS_FILE_CONSISTENCY,
        {"include": "*.ts"},
        tmp_path,
        {},
    )
    assert verdict == AssertionVerdict.PASS


def test_package_imports_and_commented_imports_are_ignored(tmp_path):
    (tmp_path / "entry.ts").write_text(
        "import 'package-name';\n// import './missing.js';\n", encoding="utf-8"
    )
    verdict, _ = run_assertion(
        ProgrammaticChecker(),
        AssertionType.CROSS_FILE_CONSISTENCY,
        {"include": "*.ts"},
        tmp_path,
        {},
    )
    assert verdict == AssertionVerdict.PASS


@pytest.mark.parametrize(
    "noise",
    [
        "/*\nimport './noise-missing.js';\n*/\n",
        "/* quote ' and template `\nimport './noise-missing.js';\n*/\n",
        "const text = `\nimport './noise-missing.js';\n`;\n",
        "const text = `escaped \\` marker\nimport './noise-missing.js';\n`;\n",
        "const text = `${String.raw`\nimport './noise-missing.js';\n`}`;\n",
        "const text = `${{ value: `\nimport './noise-missing.js';\n` }}`;\n",
        "const text = \"\\\nimport './noise-missing.js';\\\n\";\n",
        "const text = '\\\nimport \"./noise-missing.js\";\\\n';\n",
    ],
)
@pytest.mark.parametrize("real_missing_import", [False, True])
def test_import_text_in_comments_and_literals_is_not_a_dependency(
    tmp_path, noise, real_missing_import
):
    trailing = (
        "import './actual-missing.js';\n"
        if real_missing_import
        else "import './setup.js';\n"
    )
    (tmp_path / "setup.js").write_text("export const ready = true;\n", encoding="utf-8")
    (tmp_path / "entry.ts").write_text(noise + trailing, encoding="utf-8")
    verdict, evidence = run_assertion(
        ProgrammaticChecker(),
        AssertionType.CROSS_FILE_CONSISTENCY,
        {"include": "*.ts"},
        tmp_path,
        {},
    )
    assert verdict == (
        AssertionVerdict.FAIL if real_missing_import else AssertionVerdict.PASS
    )
    assert "noise-missing.js" not in evidence
    if real_missing_import:
        assert "actual-missing.js" in evidence


@pytest.mark.parametrize(
    "prefix",
    [
        "const pattern = /[/*]/;\n",
        "const pattern = /['\"`]/;\n",
        "const ratio = count / 2;\n",
        "const url = 'https://example.invalid';\n",
    ],
)
def test_lexical_noise_does_not_hide_a_following_real_import(tmp_path, prefix):
    (tmp_path / "entry.ts").write_text(
        prefix + "import './actual-missing.js';\n", encoding="utf-8"
    )
    verdict, evidence = run_assertion(
        ProgrammaticChecker(),
        AssertionType.CROSS_FILE_CONSISTENCY,
        {"include": "*.ts"},
        tmp_path,
        {},
    )
    assert verdict == AssertionVerdict.FAIL
    assert "actual-missing.js" in evidence
